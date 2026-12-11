import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import * as nodemailer from 'nodemailer';
import { SendMailOptions } from 'nodemailer';

import {
  EmailDto,
  findEmailSubject,
  generateApiKeyRevokedMessage,
  generateEmailContent,
  generateResetPasswordMessage,
  generateUserRegisteredMessage,
} from '@app/common';
import { DebouncedNotificationBatcher } from '../utils';
import { Notification, NotificationType } from '@entities';
import { EmailNotificationDto } from '../dtos';

@Injectable()
export class EmailService implements OnModuleDestroy {
  private readonly sender: string;
  private readonly appUrl: string | undefined;
  private readonly transporter = nodemailer.createTransport({
    host: this.configService.getOrThrow<string>('EMAIL_API_HOST'),
    port: this.configService.getOrThrow<number>('EMAIL_API_PORT'),
    secure: this.configService.getOrThrow<boolean>('EMAIL_API_SECURE'),
    ...this.getAuthConfig()
  });
  private batcher: DebouncedNotificationBatcher<Notification>;

  constructor(private readonly configService: ConfigService) {
    this.sender = configService.getOrThrow('SENDER_EMAIL');
    this.appUrl = configService.get<string>('APP_URL')?.trim() || undefined;

    this.batcher = new DebouncedNotificationBatcher(
      this.processMessages.bind(this),
      this.configService.get<number>('EMAIL_DEBOUNCE_DELAY_MS')!,
      200,
      this.configService.get<number>('EMAIL_DEBOUNCE_MAX_FLUSH_MS')!,
      this.configService.get('REDIS_URL')!,
      'emails',
    );
  }

  /* Templates read the deployment URL from each notification's additionalData. */
  private withAppUrl(notifications: Notification[]): Notification[] {
    // Always overwrite: the heading must come from our own config, never from a payload.
    return notifications.map(n => {
      if (!this.appUrl && !(n.additionalData && 'appUrl' in n.additionalData)) return n;
      const { appUrl: _ignored, ...rest } = (n.additionalData ?? {}) as Record<string, unknown>;
      return {
        ...n,
        additionalData: this.appUrl ? { ...rest, appUrl: this.appUrl } : rest,
      } as Notification;
    });
  }

  private getAuthConfig() {
    const user = this.configService.get<string>('EMAIL_API_USERNAME');
    const pass = this.configService.get<string>('EMAIL_API_PASSWORD');
    return user && pass ? { auth: { user, pass } } : {};
  }

  async onModuleDestroy() {
    await this.batcher.flushAll();
  }

  async processUserInviteNotifications(events: EmailDto[]) {
    await this.sendTransactionalEmails(
      events,
      'Hedera Transaction Tool Registration',
      generateUserRegisteredMessage,
      'user invite',
    );
  }

  async processUserPasswordResetNotifications(events: EmailDto[]) {
    await this.sendTransactionalEmails(
      events,
      'Password Reset Token',
      generateResetPasswordMessage,
      'password reset',
    );
  }

  async processApiKeyRevokedNotifications(events: EmailDto[]) {
    await this.sendTransactionalEmails(
      events,
      'Report API Key Revoked',
      generateApiKeyRevokedMessage,
      'api key revoked',
    );
  }

  private async sendTransactionalEmails(
    events: EmailDto[],
    subject: string,
    generateMessage: (payload: Record<string, unknown>) => string,
    emailType: string, // For logging
  ) {
    if (events.length === 0) return;

    for (const event of events) {
      if (!event.email) {
        console.error(`No email provided in event for ${emailType} notification`);
        continue;
      }

      if (!event.additionalData) {
        console.error(`No payload provided in event for ${emailType} notification`);
        continue;
      }

      try {
        const html = generateMessage(event.additionalData);

        await this.transporter.sendMail({
          from: `"Transaction Tool" <${this.sender}>`,
          to: event.email,
          subject: subject,
          text: html.replace(/<\/?[^>]+(>|$)/g, ''), // Plain text fallback
          html: html,
        });

        console.log(`Sent ${emailType} email to ${event.email}`);
      } catch (error) {
        console.error(`Failed to send ${emailType} email to ${event.email}:`, error);
      }
    }

    console.log(`Completed sending ${events.length} ${emailType} emails`);
  }

  async processEmails(emails: EmailNotificationDto[]) {
    for (const { email, notifications } of emails) {
      for (const notification of notifications) {
        await this.batcher.add(notification, email);
      }
    }
  }

  private async sendWithRetry(
    mailOptions: SendMailOptions,
    attempts = 5,
    baseDelayMs = 1000,
    maxDelayMs = 60000,
    useJitter = true,
  ) {
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const info = await this.transporter.sendMail(mailOptions);
        console.log(`Message sent: ${info.messageId}`);
        return info;
      } catch (err: unknown) {
        const last = attempt === attempts;
        const arg = hasCode(err) ? err.code : String(err)
        console.error(`sendMail attempt ${attempt} failed${last ? ' (final)' : ''}:`, arg);

        if (last) {
          lastErr = err;
          continue;
        }

        // exponential backoff: baseDelayMs * 2^(attempt-1), capped by maxDelayMs
        let delay = Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs);

        // optional jitter (0.5x - 1.5x)
        if (useJitter) {
          const jitterFactor = 0.5 + Math.random(); // range [0.5, 1.5)
          delay = Math.floor(delay * jitterFactor);
        }

        console.log(`Retrying sendMail in ${delay}ms (attempt ${attempt + 1}/${attempts})`);
        await new Promise((res) => setTimeout(res, delay));
      }
    }

    throw lastErr;
  }

  private async processMessages(groupKey: string | number | null, notifications: Notification[]) {
    const groupedNotifications = notifications.reduce((map, msg) => {
      if (!map.has(msg.type)) map.set(msg.type, []);
      map.get(msg.type)!.push(msg);
      return map;
    }, new Map<NotificationType, Notification[]>());

    console.log(`Processing email batch for ${groupKey} with ${notifications.length} notifications in ${groupedNotifications.size} groups.`);

    for (const [type, notifs] of groupedNotifications.entries()) {
      const htmlContent = generateEmailContent(type, ...this.withAppUrl(notifs));

      const mailOptions: SendMailOptions = {
        from: `"Transaction Tool" <${this.sender}>`,
        to: groupKey?.toString(),
        subject: findEmailSubject(type),
        text: htmlContent!.replace(/<\/?[^>]+(>|$)/g, ''),
        html: htmlContent!,
      };

      try {
        await this.sendWithRetry(mailOptions);
      } catch (err) {
        console.error(`Failed to send email for type=${type} to ${groupKey}:`, err);
        // continue to next group; consider re-queueing or alerting for persistent failures
      }
    }
  }
}

function hasCode(value: unknown): value is { code: unknown } {
  return (
    typeof value === 'object' && value !== null && 'code' in value
  );
}
