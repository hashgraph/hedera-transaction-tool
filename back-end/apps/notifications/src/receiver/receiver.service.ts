import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectEntityManager } from '@nestjs/typeorm';
import { EntityManager, In, IsNull } from 'typeorm';

import {
  filterActiveUserKeys,
  keysRequiredToSign,
  TransactionSignatureService,
  NatsPublisherService,
  NotificationEventDto,
  DismissedNotificationReceiverDto,
  TRANSACTION_EVENT_TYPE,
} from '@app/common';
import {
  Notification,
  NOTIFICATION_CHANNELS,
  NotificationAdditionalData,
  NotificationReceiver,
  NotificationType,
  Transaction,
  TransactionObserver,
  TransactionReviewerList,
  TransactionReviewerListMember,
  TransactionStatus,
  User,
  UserKey,
} from '@entities';

import { EmailNotificationDto } from '../dtos';
import {
  emitDeleteNotifications,
  emitEmailNotifications,
  emitNewNotifications,
  emitNotifyClients,
} from './emit-notifications';

@Injectable()
export class ReceiverService {
  // Mapping from transaction status to the in-app indicator notification type
  private static readonly IN_APP_NOTIFICATION_TYPES: Partial<
    Record<TransactionStatus, NotificationType>
  > = {
    [TransactionStatus.READY_FOR_REVIEW]: NotificationType.TRANSACTION_INDICATOR_REVIEW,
    [TransactionStatus.WAITING_FOR_SIGNATURES]: NotificationType.TRANSACTION_INDICATOR_SIGN,
    [TransactionStatus.WAITING_FOR_EXECUTION]: NotificationType.TRANSACTION_INDICATOR_EXECUTABLE,
    [TransactionStatus.EXECUTED]: NotificationType.TRANSACTION_INDICATOR_EXECUTED,
    [TransactionStatus.FAILED]: NotificationType.TRANSACTION_INDICATOR_FAILED,
    [TransactionStatus.EXPIRED]: NotificationType.TRANSACTION_INDICATOR_EXPIRED,
    [TransactionStatus.CANCELED]: NotificationType.TRANSACTION_INDICATOR_CANCELLED,
    [TransactionStatus.ARCHIVED]: NotificationType.TRANSACTION_INDICATOR_ARCHIVED,
  };

  // Mapping from transaction status to the email notification type
  private static readonly EMAIL_NOTIFICATION_TYPES: Partial<
    Record<TransactionStatus, NotificationType>
  > = {
    [TransactionStatus.READY_FOR_REVIEW]: NotificationType.TRANSACTION_READY_FOR_REVIEW,
    [TransactionStatus.WAITING_FOR_SIGNATURES]: NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES,
    [TransactionStatus.WAITING_FOR_EXECUTION]: NotificationType.TRANSACTION_READY_FOR_EXECUTION,
    [TransactionStatus.EXECUTED]: NotificationType.TRANSACTION_EXECUTED,
    [TransactionStatus.FAILED]: NotificationType.TRANSACTION_FAILED,
    [TransactionStatus.EXPIRED]: NotificationType.TRANSACTION_EXPIRED,
    [TransactionStatus.CANCELED]: NotificationType.TRANSACTION_CANCELLED,
  };

  // Statuses in which required signers still receive notifications and may still change
  private static readonly SIGNER_SYNC_STATUSES = new Set<TransactionStatus>([
    TransactionStatus.WAITING_FOR_SIGNATURES,
    TransactionStatus.WAITING_FOR_EXECUTION,
  ]);

  // Three lifecycle tiers used to determine when a group email should fire.
  // Tier 1 = signing, Tier 2 = executing, Tier 3 = terminal (all else).
  // A group email fires once all non-CANCELLED members share the same tier.
  private static readonly EMAIL_TYPE_TIER: Partial<Record<NotificationType, number>> = {
    [NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES]: 1,
    [NotificationType.TRANSACTION_READY_FOR_EXECUTION]: 2,
  };

  private getEmailTier(emailType: NotificationType | null): number {
    if (!emailType) return 3;
    return ReceiverService.EMAIL_TYPE_TIER[emailType] ?? 3;
  }

  constructor(
    @InjectEntityManager() private entityManager: EntityManager,
    private readonly transactionSignatureService: TransactionSignatureService,
    private readonly notificationsPublisher: NatsPublisherService,
    private readonly configService: ConfigService,
  ) {}

  // --- Small lookups -----------------------------------------------------

  private getInAppNotificationType(status: TransactionStatus): NotificationType | null {
    return ReceiverService.IN_APP_NOTIFICATION_TYPES[status] ?? null;
  }

  private getEmailNotificationType(status: TransactionStatus): NotificationType | null {
    return ReceiverService.EMAIL_NOTIFICATION_TYPES[status] ?? null;
  }

  // --- Transaction fetch / approver helpers ------------------------------

  private async fetchTransactionsWithRelations(
    transactionIds: number[],
    withDeleted = false,
  ): Promise<Map<number, Transaction>> {
    // creatorKeyId is NOT NULL and its key is only ever soft-deleted, so creatorKey
    // must always resolve. Force withDeleted() on the whole query so that join isn't
    // filtered, then reapply the deletedAt filter to the transaction row only when
    // the caller wants soft-deleted transactions excluded.
    const qb = this.entityManager
      .createQueryBuilder(Transaction, 'transaction')
      .leftJoinAndSelect('transaction.creatorKey', 'creatorKey')
      .leftJoinAndSelect('transaction.groupItem', 'groupItem')
      .where('transaction.id IN (:...transactionIds)', { transactionIds })
      .withDeleted();

    if (!withDeleted) {
      qb.andWhere('transaction.deletedAt IS NULL');
    }

    const transactions = await qb.getMany();
    await this.attachObserversAndReviewers(transactions);

    return new Map(transactions.map(t => [t.id, t]));
  }

  /**
   * Loads observers and reviewers with their own queries and attaches them to the
   * given transactions. Joining several to-many relations in the transaction query
   * returns the product of their sizes as rows per transaction, each repeating the
   * bytea columns, which can exhaust the pod's memory for large groups.
   */
  private async attachObserversAndReviewers(transactions: Transaction[]) {
    if (transactions.length === 0) return;

    const transactionId = In(transactions.map(t => t.id));
    const [observers, reviewers] = await Promise.all([
      this.entityManager.find(TransactionObserver, {
        select: { id: true, transactionId: true, userId: true },
        where: { transactionId },
      }),
      this.entityManager.find(TransactionReviewerListMember, {
        select: { id: true, userId: true, actionedAt: true, list: { id: true, transactionId: true } },
        relations: { list: true },
        where: { list: { transactionId } },
      }),
    ]);

    const observersByTx = new Map<number, TransactionObserver[]>();
    for (const observer of observers ?? []) {
      const list = observersByTx.get(observer.transactionId);
      if (list) list.push(observer);
      else observersByTx.set(observer.transactionId, [observer]);
    }

    const reviewerListsByTx = new Map<number, Map<number, TransactionReviewerList>>();
    for (const member of reviewers ?? []) {
      const { id: listId, transactionId: txId } = member.list;
      let lists = reviewerListsByTx.get(txId);
      if (!lists) reviewerListsByTx.set(txId, (lists = new Map()));
      let list = lists.get(listId);
      if (!list) {
        list = Object.assign(new TransactionReviewerList(), {
          id: listId,
          transactionId: txId,
          members: [],
        });
        lists.set(listId, list);
      }
      list.members.push(member);
    }

    for (const transaction of transactions) {
      transaction.observers = observersByTx.get(transaction.id) ?? [];
      transaction.reviewerLists = [...(reviewerListsByTx.get(transaction.id)?.values() ?? [])];
    }
  }

  // --- Participant / recipient resolution -------------------------------

  private async getTransactionParticipants(
    entityManager: EntityManager,
    transaction: Transaction,
    keyCache?: Map<string, UserKey>,
  ) {
    const creatorId = transaction.creatorKey.userId;
    const observerUserIds = transaction.observers?.map(o => o.userId) ?? [];
    const reviewerUserIds = [
      ...new Set(
        transaction.reviewerLists?.flatMap(l => l.members?.map(m => m.userId) ?? []) ?? [],
      ),
    ];
    const requiredUserIds = await this.getUsersIdsRequiredToSign(
      entityManager,
      transaction,
      keyCache,
    );

    const participants = [
      ...new Set(
        [
          creatorId,
          ...observerUserIds,
          ...reviewerUserIds,
          ...requiredUserIds,
        ].filter(Boolean),
      ),
    ];

    return {
      creatorId,
      observerUserIds,
      reviewerUserIds,
      requiredUserIds,
      participants,
    };
  }

  private async getUsersIdsRequiredToSign(
    entityManager: EntityManager,
    transaction: Transaction,
    keyCache?: Map<string, UserKey>,
  ) {
    const allKeys = await keysRequiredToSign(
      transaction,
      this.transactionSignatureService,
      entityManager,
      { cache: keyCache },
    );

    // Filter out keys/users that have been soft-deleted to prevent notification failures
    const activeKeys = filterActiveUserKeys(allKeys);

    return [...new Set(activeKeys.map(k => k.userId).filter(Boolean))];
  }

  private async getPendingReviewerUserIds(
    entityManager: EntityManager,
    transactionId: number,
  ): Promise<number[]> {
    const members = await entityManager.find(TransactionReviewerListMember, {
      where: { list: { transactionId }, actionedAt: IsNull() },
      select: { userId: true },
    });
    return [...new Set(members.map(m => m.userId))];
  }

  private async getNotificationReceiverIds(
    entityManager: EntityManager,
    transaction: Transaction,
    newIndicatorType: NotificationType,
    keyCache?: Map<string, UserKey>,
    participants?: Awaited<ReturnType<ReceiverService['getTransactionParticipants']>>,
  ): Promise<number[]> {
    /* Get transaction participants */
    const {
      observerUserIds,
      reviewerUserIds,
      requiredUserIds,
      creatorId,
    } = participants ?? (await this.getTransactionParticipants(entityManager, transaction, keyCache));

    switch (newIndicatorType) {
      case NotificationType.TRANSACTION_INDICATOR_REVIEW:
      case NotificationType.TRANSACTION_READY_FOR_REVIEW:
        return this.getPendingReviewerUserIds(entityManager, transaction.id);

      case NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES:
      case NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES_REMINDER:
      case NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES_REMINDER_MANUAL:
      case NotificationType.TRANSACTION_INDICATOR_SIGN:
        return requiredUserIds;

      case NotificationType.TRANSACTION_READY_FOR_EXECUTION:
      case NotificationType.TRANSACTION_INDICATOR_EXECUTABLE:
      case NotificationType.TRANSACTION_EXECUTED:
      case NotificationType.TRANSACTION_INDICATOR_EXECUTED:
      case NotificationType.TRANSACTION_INDICATOR_FAILED:
      case NotificationType.TRANSACTION_EXPIRED:
      case NotificationType.TRANSACTION_INDICATOR_EXPIRED:
      case NotificationType.TRANSACTION_INDICATOR_ARCHIVED:
        return [creatorId, ...observerUserIds, ...reviewerUserIds, ...requiredUserIds];

      case NotificationType.TRANSACTION_CANCELLED:
      case NotificationType.TRANSACTION_INDICATOR_CANCELLED:
        return [...observerUserIds, ...reviewerUserIds, ...requiredUserIds];

      default:
        console.warn(`No recipient logic for ${newIndicatorType}`);
        return [];
    }
  }

  // --- Preferences & receiver creation helpers --------------------------

  private async loadUsersWithPreferences(
    entityManager: EntityManager,
    userIds: number[],
    cache: Map<number, User>,
  ): Promise<void> {
    const uncachedIds = userIds.filter(id => !cache.has(id));

    if (uncachedIds.length === 0) return;

    const users = await entityManager.find(User, {
      where: { id: In(uncachedIds) },
      relations: { notificationPreferences: true },
    });

    users.forEach(user => cache.set(user.id, user));
  }

  private async filterReceiversByPreferenceForType(
    entityManager: EntityManager,
    notificationType: NotificationType,
    userIds: Set<number>,
    cache: Map<number, User>, // User with preferences relation
    channel: 'email' | 'inApp' | 'any' = 'any',
  ): Promise<number[]> {
    // Load uncached users
    await this.loadUsersWithPreferences(entityManager, Array.from(userIds), cache);

    // Filter based on preferences
    const result: number[] = [];
    for (const id of userIds) {
      const user = cache.get(id);
      if (!user) continue; // Safety check

      const preference = user.notificationPreferences?.find(p => p.type === notificationType);

      const ch = NOTIFICATION_CHANNELS[notificationType];
      // Email requires an explicit opt-in preference row — no row means no email.
      const emailAllowed = !ch.email || preference?.email === true;
      const inAppAllowed = !ch.inApp || !preference || preference.inApp;

      const passes =
        channel === 'email'
          ? emailAllowed
          : channel === 'inApp'
            ? inAppAllowed
            : emailAllowed && inAppAllowed;

      if (passes) result.push(id);
    }

    return result;
  }

  private async createNotificationReceivers(
    entityManager: EntityManager,
    notification: Notification,
    newReceiverIds: number[],
  ): Promise<NotificationReceiver[]> {
    if (newReceiverIds.length === 0) return [];

    const type = NOTIFICATION_CHANNELS[notification.type];

    return entityManager.save(
      NotificationReceiver,
      newReceiverIds.map(
        userId =>
          ({
            notificationId: notification.id,
            userId,
            isRead: false,
            isInAppNotified: type.inApp ? false : null,
            isEmailSent: type.email ? false : null,
            notification,
          }) as NotificationReceiver,
      ),
    );
  }

  /**
   * Users who have an unread indicator of the given type for any transaction in the group.
   * Matches on additionalData.groupId, the same field the client uses to clear a group's
   * indicators when the group is opened, so anything counted here can be cleared there.
   */
  private async getUsersWithUnreadGroupIndicator(
    entityManager: EntityManager,
    groupId: number,
    indicatorType: NotificationType,
  ): Promise<Set<number>> {
    const rows = await entityManager
      .createQueryBuilder(NotificationReceiver, 'nr')
      .innerJoin('nr.notification', 'n')
      .select('DISTINCT nr.userId', 'userId')
      .where('nr.isRead = false')
      .andWhere('n.type = :indicatorType', { indicatorType })
      .andWhere("(n.additionalData ->> 'groupId') = :groupId", { groupId: String(groupId) })
      .getRawMany<{ userId: number }>();

    return new Set(rows.map(r => Number(r.userId)));
  }

  private async createNotificationWithReceivers(
    entityManager: EntityManager,
    transaction: Transaction,
    notificationType: NotificationType,
    additionalData: NotificationAdditionalData | undefined,
    cache: Map<number, User>,
    keyCache: Map<string, UserKey>,
    suppressedUserIds?: Set<number>,
  ): Promise<NotificationReceiver[]> {
    // Get all potential receiver IDs
    const allReceiverUserIds = (
      await this.getNotificationReceiverIds(entityManager, transaction, notificationType, keyCache)
    ).filter(id => !suppressedUserIds?.has(id));

    // Filter by preferences BEFORE creating notification
    const receiverUserIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      notificationType,
      new Set(allReceiverUserIds),
      cache,
    );

    // Create new notification
    const notification = await entityManager.save(Notification, {
      type: notificationType,
      entityId: transaction.id,
      notificationReceivers: [],
      additionalData: additionalData,
    });

    return await this.createNotificationReceivers(entityManager, notification, receiverUserIds);
  }

  // --- Indicator deletion helpers --------------------------------------

  /* Get all indicator notifications for a transaction */
  private async getIndicatorNotifications(entityManager: EntityManager, transactionId: number) {
    const indicatorTypes = Object.values(NotificationType).filter(t => t.includes('INDICATOR'));

    return entityManager.find(Notification, {
      where: {
        entityId: transactionId,
        type: In(indicatorTypes),
      },
      relations: { notificationReceivers: true },
    });
  }

  /**
   * Deletes existing indicator notifications and their receivers for a transaction
   * Returns list of deleted receiver ids for websocket delete message.
   */
  private async deleteExistingIndicators(
    entityManager: EntityManager,
    transaction: Transaction,
  ): Promise<Array<{ userId: number; receiverId: number }>> {
    const indicatorNotifications = await this.getIndicatorNotifications(
      entityManager,
      transaction.id,
    );

    if (indicatorNotifications.length === 0) {
      return [];
    }

    const notificationReceiversToDelete = indicatorNotifications.flatMap(
      n => n.notificationReceivers,
    );

    const deletedReceiverIds = notificationReceiversToDelete.map(nr => ({
      userId: nr.userId,
      receiverId: nr.id,
    }));

    // Delete receivers first, then notifications (FK constraint order)
    if (notificationReceiversToDelete.length > 0) {
      await entityManager.delete(NotificationReceiver, {
        id: In(notificationReceiversToDelete.map(nr => nr.id)),
      });
    }

    await entityManager.delete(Notification, {
      id: In(indicatorNotifications.map(n => n.id)),
    });

    return deletedReceiverIds;
  }

  // --- Processing a specific notification type --------------------------

  /**
   * Consolidated logic for processing a notification type.
   * Returns newly created receivers and updated receivers ready for collection.
   */
  private async processNotificationType(
    entityManager: EntityManager,
    transactionId: number,
    notificationType: NotificationType,
    userIds: Set<number>,
    cache: Map<number, User>,
  ): Promise<{
    newReceivers: NotificationReceiver[];
    updatedReceivers: NotificationReceiver[];
  }> {
    // Get notification
    const notification = await entityManager.findOne(Notification, {
      where: {
        entityId: transactionId,
        type: notificationType,
      },
      relations: { notificationReceivers: true },
    });

    if (!notification) {
      console.warn(
        `Notification row not found for entityId=${transactionId}, type=${notificationType}; skipping receiver updates/creates`,
      );
      return { newReceivers: [], updatedReceivers: [] };
    }

    // Get users who should receive this notification (filtered by preferences)
    const receiverIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      notificationType,
      userIds,
      cache,
    );

    // Update existing receivers
    let updatedReceivers: NotificationReceiver[] = [];

    const receiversToUpdate = notification.notificationReceivers.filter(nr =>
      receiverIds.includes(nr.userId),
    );

    if (receiversToUpdate.length > 0) {
      const updateFields = NOTIFICATION_CHANNELS[notificationType].email
        ? { isEmailSent: false }
        : { isRead: false, isInAppNotified: false };

      const idsToUpdate = receiversToUpdate.map(nr => nr.id);
      await entityManager.update(NotificationReceiver, { id: In(idsToUpdate) }, updateFields);

      // Reload updated receivers with notification relation
      // The notification relation is needed for sending
      updatedReceivers = await entityManager.find(NotificationReceiver, {
        where: { id: In(idsToUpdate) },
        relations: { notification: true },
      });
    }

    const existingUserIds = new Set(notification.notificationReceivers.map(nr => nr.userId));

    // Separate new receivers from existing ones
    const newReceiverIds = receiverIds.filter(id => !existingUserIds.has(id));

    const newReceivers = await this.createNotificationReceivers(
      entityManager,
      notification,
      newReceiverIds,
    );

    return { newReceivers, updatedReceivers };
  }

  /**
   * Process reminder email notification - creates a new reminder notification
   * instead of updating existing ones.
   */
  private async processReminderEmail(
    entityManager: EntityManager,
    transaction: Transaction,
    userIds: Set<number>,
    cache: Map<number, User>,
  ): Promise<NotificationReceiver[]> {
    // Always use TRANSACTION_WAITING_FOR_SIGNATURES_REMINDER type
    const notificationType = NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES_REMINDER;

    // Create a NEW notification (not get existing)
    const notification = await entityManager.save(Notification, {
      entityId: transaction.id,
      type: notificationType,
      additionalData: {
        validStart: transaction.validStart,
        transactionId: transaction.transactionId,
        network: transaction.mirrorNetwork,
      },
    });

    // Get users who should receive this notification (filtered by preferences)
    const receiverIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      notificationType,
      userIds,
      cache,
    );

    return await this.createNotificationReceivers(entityManager, notification, receiverIds);
  }

  // --- Collectors -------------------------------------------------------

  // Generic collector for batching notifications for sending
  private collectNotifications<TValue extends NotificationReceiver | Notification>(
    newReceivers: NotificationReceiver[],
    updatedReceivers: NotificationReceiver[],
    notificationMap: { [key: string | number]: TValue[] },
    receiverIds: number[],
    options: {
      keyExtractor: (
        receiver: NotificationReceiver,
        cache?: Map<number, User>,
      ) => string | number | null;
      valueExtractor: (receiver: NotificationReceiver) => TValue;
      cache?: Map<number, User>;
    },
  ) {
    const allReceivers = [...newReceivers, ...updatedReceivers];

    allReceivers.forEach(nr => {
      const key = options.keyExtractor(nr, options.cache);

      if (key === null) return;

      if (!notificationMap[key]) {
        notificationMap[key] = [];
      }

      notificationMap[key].push(options.valueExtractor(nr));
      receiverIds.push(nr.id);
    });
  }

  private collectInAppNotifications(
    newReceivers: NotificationReceiver[],
    updatedReceivers: NotificationReceiver[],
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    receiverIds: number[],
  ) {
    this.collectNotifications(newReceivers, updatedReceivers, inAppNotifications, receiverIds, {
      keyExtractor: (nr) => nr.userId,
      valueExtractor: (nr) => nr,
    });
  }

  private collectEmailNotifications(
    newReceivers: NotificationReceiver[],
    updatedReceivers: NotificationReceiver[],
    emailNotifications: { [email: string]: Notification[] },
    receiverIds: number[],
    cache: Map<number, User>,
  ) {
    this.collectNotifications(newReceivers, updatedReceivers, emailNotifications, receiverIds, {
      keyExtractor: (nr, cache) => {
        const user = cache?.get(nr.userId);
        if (!user?.email) {
          console.error(`User ${nr.userId} not found in cache or missing email`);
          return null;
        }
        return user.email;
      },
      valueExtractor: nr => nr.notification,
      cache,
    });
  }

  // --- Emitters / senders ----------------------------------------------

  /**
   * Send deletion notifications via WebSocket
   */
  private async sendDeletionNotifications(deletionNotifications: { [userId: number]: number[] }) {
    if (Object.keys(deletionNotifications).length === 0) return;

    const deleteNotificationDtos = Object.entries(deletionNotifications).map(
      ([userId, notificationReceiverIds]) => ({
        userId: Number(userId),
        notificationReceiverIds,
      }),
    );

    await emitDeleteNotifications(this.notificationsPublisher, deleteNotificationDtos);
  }

  /**
   * Send in-app notifications via WebSocket and mark receivers as notified
   */
  private async sendInAppNotifications(
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    receiverIds: number[],
  ) {
    if (Object.keys(inAppNotifications).length === 0) return;

    const notificationDtos = Object.entries(inAppNotifications).map(
      ([userId, notificationReceivers]) => ({
        userId: Number(userId),
        notificationReceivers,
      }),
    );

    await emitNewNotifications(this.notificationsPublisher, notificationDtos);

    await this.entityManager.update(
      NotificationReceiver,
      { id: In(receiverIds) },
      { isInAppNotified: true },
    );
  }

  /**
   * Send email notifications and mark receivers as emailed on success
   */
  private async sendEmailNotifications(
    emailNotifications: { [email: string]: Notification[] },
    receiverIds: number[],
  ) {
    if (Object.keys(emailNotifications).length === 0) return;

    const emailNotificationDtos: EmailNotificationDto[] = Object.entries(emailNotifications).map(
      ([email, notifications]) => ({
        email,
        notifications,
      }),
    );

    const onSuccess = async () => {
      await this.entityManager.update(
        NotificationReceiver,
        { id: In(receiverIds) },
        { isEmailSent: true },
      );
    };

    const onError = async (err: unknown) => {
      console.error('Failed to send email notifications:', err);
    };

    await emitEmailNotifications(
      this.notificationsPublisher,
      emailNotificationDtos,
      onSuccess,
      onError,
    );
  }

  /**
   * Notify connected clients about affected users with transaction/group context
   */
  private async sendNotifyClients(
    affectedUsers: Map<number, { transactionIds: Set<number>; groupIds: Set<number> }>,
    eventType: string,
  ) {
    if (affectedUsers.size === 0) return;

    const dtos = Array.from(affectedUsers, ([userId, context]) => ({
      userId,
      transactionIds: [...context.transactionIds],
      groupIds: [...context.groupIds],
      eventType,
    }));
    await emitNotifyClients(this.notificationsPublisher, dtos);
  }

  // --- Affected user tracking ----------------------------------------

  private addAffectedUser(
    affectedUsers: Map<number, { transactionIds: Set<number>; groupIds: Set<number> }>,
    userId: number,
    transactionId: number,
    groupId?: number,
  ) {
    if (!affectedUsers.has(userId)) {
      affectedUsers.set(userId, { transactionIds: new Set(), groupIds: new Set() });
    }
    const ctx = affectedUsers.get(userId)!;
    ctx.transactionIds.add(transactionId);
    if (groupId) ctx.groupIds.add(groupId);
  }

  // --- Entity Transaction Handlers ------------------------------------

  private buildAdditionalData(transaction: Transaction): {
    transactionId: string;
    network: string;
    groupId?: number;
    isManual?: boolean;
    validStart?: Date;
    statusCode?: number;
  } {
    const groupId = transaction.groupItem?.groupId;
    const statusCode = transaction.statusCode;

    return {
      transactionId: transaction.transactionId,
      network: transaction.mirrorNetwork,

      ...(groupId ? { groupId } : {}),

      ...(transaction.isManual ? { isManual: true, validStart: transaction.validStart } : {}),

      ...(statusCode != null ? { statusCode } : {}),
    };
  }

  private async handleTransactionStatusUpdateNotifications(
    entityManager: EntityManager,
    transaction: Transaction,
    syncType: NotificationType | null,
    emailType: NotificationType | null,
    cache: Map<number, User>,
    keyCache: Map<string, UserKey>,
    deletionNotifications: { [userId: number]: number[] },
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    inAppReceiverIds: number[],
    emailNotifications: { [email: string]: Notification[] },
    emailReceiverIds: number[],
    affectedUsers: Map<number, { transactionIds: Set<number>; groupIds: Set<number> }>,
    transactionId: number,
  ) {
    const groupId = transaction.groupItem?.groupId;

    try {
      const additionalData = this.buildAdditionalData(transaction);

      // Signers who already have an unread sign indicator for this group were emailed about it and
      // have not looked yet, so they are not emailed again. Indicators are still created per item
      // so the tab counts stay accurate. Computed after this transaction's own indicators are
      // deleted and before the new one is created.
      let suppressedUserIds: Set<number> | undefined;

      if (syncType) {
        const deletedReceiverIds = await this.deleteExistingIndicators(entityManager, transaction);

        deletedReceiverIds.forEach(({ userId, receiverId }) => {
          if (!deletionNotifications[userId]) {
            deletionNotifications[userId] = [];
          }
          deletionNotifications[userId].push(receiverId);
          this.addAffectedUser(affectedUsers, userId, transactionId, groupId);
        });

        if (groupId && syncType === NotificationType.TRANSACTION_INDICATOR_SIGN) {
          suppressedUserIds = await this.getUsersWithUnreadGroupIndicator(
            entityManager,
            groupId,
            NotificationType.TRANSACTION_INDICATOR_SIGN,
          );
        }

        const newReceivers = await this.createNotificationWithReceivers(
          entityManager,
          transaction,
          syncType,
          additionalData,
          cache,
          keyCache,
        );

        newReceivers.forEach(nr => {
          if (!inAppNotifications[nr.userId]) inAppNotifications[nr.userId] = [];
          inAppNotifications[nr.userId].push(nr);
          inAppReceiverIds.push(nr.id);
          this.addAffectedUser(affectedUsers, nr.userId, transactionId, groupId);
        });
      }

      if (emailType) {
        const newReceivers = await this.createNotificationWithReceivers(
          entityManager,
          transaction,
          emailType,
          additionalData,
          cache,
          keyCache,
          suppressedUserIds,
        );

        this.collectEmailNotifications(
          newReceivers,
          [],
          emailNotifications,
          emailReceiverIds,
          cache,
        );
      }
    } catch (error) {
      console.error(`Error processing notifications for transaction ${transactionId}:`, error);
    }
  }

  private async handleSignerReminderNotifications(
    entityManager: EntityManager,
    transaction: Transaction,
    transactionId: number,
    userIds: Set<number>,
    cache: Map<number, User>,
    isManual: boolean,
    deletionNotifications: { [userId: number]: number[] },
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    inAppReceiverIds: number[],
    emailNotifications: { [email: string]: Notification[] },
    emailReceiverIds: number[],
  ): Promise<void> {
    const syncType = this.getInAppNotificationType(transaction.status);

    if (syncType) {
      const { newReceivers, updatedReceivers } = await this.processNotificationType(
        entityManager,
        transactionId,
        syncType,
        userIds,
        cache,
      );

      updatedReceivers.forEach(nr => {
        if (!deletionNotifications[nr.userId]) {
          deletionNotifications[nr.userId] = [];
        }
        deletionNotifications[nr.userId].push(nr.id);
      });

      this.collectInAppNotifications(
        newReceivers,
        updatedReceivers,
        inAppNotifications,
        inAppReceiverIds,
      );
    }

    const emailsDisabled = this.configService.get<boolean>('DISABLE_NOTIFICATION_EMAILS');
    if (isManual) {
      const emailType = emailsDisabled ? null : this.getEmailNotificationType(transaction.status);
      if (emailType) {
        const { newReceivers, updatedReceivers } = await this.processNotificationType(
          entityManager,
          transactionId,
          emailType,
          userIds,
          cache,
        );

        this.collectEmailNotifications(
          newReceivers,
          updatedReceivers,
          emailNotifications,
          emailReceiverIds,
          cache,
        );
      }
    } else if (!emailsDisabled) {
      const newReceivers = await this.processReminderEmail(
        entityManager,
        transaction,
        userIds,
        cache,
      );

      this.collectEmailNotifications(newReceivers, [], emailNotifications, emailReceiverIds, cache);
    }
  }

  private async handleUserRegisteredNotifications(
    entityManager: EntityManager,
    userId: number,
    adminUserIds: Set<number>,
    additionalData: NotificationAdditionalData | undefined,
    cache: Map<number, User>,
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    emailNotifications: { [email: string]: Notification[] },
    inAppReceiverIds: number[],
    emailReceiverIds: number[],
  ): Promise<void> {
    // Get admin users who want in-app notifications (filtered by preferences)
    const inAppReceiverUserIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      NotificationType.USER_REGISTERED,
      adminUserIds,
      cache,
      'inApp',
    );

    // Get admin users who want email notifications (filtered by preferences)
    const emailReceiverUserIds = this.configService.get<boolean>('DISABLE_NOTIFICATION_EMAILS')
      ? []
      : await this.filterReceiversByPreferenceForType(
          entityManager,
          NotificationType.USER_REGISTERED,
          adminUserIds,
          cache,
          'email',
        );

    // Combine all receivers (union of in-app and email preferences)
    const allReceiverIds = new Set([...inAppReceiverUserIds, ...emailReceiverUserIds]);

    if (allReceiverIds.size === 0) {
      // Nothing to do
      return;
    }

    // Create single notification for both in-app and email
    const notification = await entityManager.save(Notification, {
      type: NotificationType.USER_REGISTERED,
      entityId: userId,
      notificationReceivers: [],
      additionalData,
    });

    // Create receivers for all admins who want either notification type
    const receivers = await entityManager.save(
      NotificationReceiver,
      Array.from(allReceiverIds).map(adminUserId => ({
        notificationId: notification.id,
        userId: adminUserId,
        isRead: false,
        isInAppNotified: inAppReceiverUserIds.includes(adminUserId) ? false : undefined,
        isEmailSent: emailReceiverUserIds.includes(adminUserId) ? false : undefined,
        notification,
      })),
    );

    // Separate receivers for in-app vs email delivery
    const inAppReceiverIdSet = new Set(inAppReceiverUserIds);
    const emailReceiverIdSet = new Set(emailReceiverUserIds);

    const inAppReceivers = receivers.filter(r => inAppReceiverIdSet.has(r.userId));
    const emailReceivers = receivers.filter(r => emailReceiverIdSet.has(r.userId));

    // Collect in-app notifications
    this.collectInAppNotifications(inAppReceivers, [], inAppNotifications, inAppReceiverIds);

    // Collect email notifications
    this.collectEmailNotifications(emailReceivers, [], emailNotifications, emailReceiverIds, cache);
  }

  /**
   * A reviewer rejected the transaction. Everyone on the reviewer lists (except whoever rejected)
   * plus the creator get the in-app indicator; only the creator is emailed. Required signers
   * were never notified about the transaction while it was in review, so they are not included.
   */
  private async handleReviewerRejectionNotifications(
    entityManager: EntityManager,
    transaction: Transaction,
    rejectedByUserId: number | undefined,
    emailsDisabled: boolean,
    cache: Map<number, User>,
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    inAppReceiverIds: number[],
    emailNotifications: { [email: string]: Notification[] },
    emailReceiverIds: number[],
  ): Promise<void> {
    const creatorId = transaction.creatorKey.userId;
    const members = transaction.reviewerLists?.flatMap(l => l.members ?? []) ?? [];
    const reviewerUserIds = members.map(m => m.userId);
    // Reviewers who still have a review to do see the transaction under Ready for Review; for
    // everyone else it is under In Progress, so the client needs to know which tab to badge
    // Once the transaction has left review (a queued rejection can be consumed after another
    // reviewer's accept moved it on), leftover unactioned members have nothing left to review
    const pendingReviewerIds = new Set(
      transaction.status === TransactionStatus.READY_FOR_REVIEW
        ? members.filter(m => !m.actionedAt).map(m => m.userId)
        : [],
    );
    const additionalData = this.buildAdditionalData(transaction);

    // The creator is emailed once per group until they open it. Read before this transaction's own
    // indicator is created below, so it only reflects earlier rejections.
    const groupId = transaction.groupItem?.groupId;
    const creatorAlreadyNotified = groupId
      ? (
          await this.getUsersWithUnreadGroupIndicator(
            entityManager,
            groupId,
            NotificationType.TRANSACTION_INDICATOR_REJECTED,
          )
        ).has(creatorId)
      : false;

    const inAppCandidates = new Set(
      [creatorId, ...reviewerUserIds].filter(id => id && id !== rejectedByUserId),
    );
    const inAppUserIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      NotificationType.TRANSACTION_INDICATOR_REJECTED,
      inAppCandidates,
      cache,
      'inApp',
    );

    for (const reviewPending of [true, false]) {
      const userIds = inAppUserIds.filter(id => pendingReviewerIds.has(id) === reviewPending);
      if (userIds.length === 0) continue;

      const notification = await entityManager.save(Notification, {
        type: NotificationType.TRANSACTION_INDICATOR_REJECTED,
        entityId: transaction.id,
        notificationReceivers: [],
        additionalData: reviewPending ? { ...additionalData, reviewPending } : additionalData,
      });
      const receivers = await this.createNotificationReceivers(entityManager, notification, userIds);
      this.collectInAppNotifications(receivers, [], inAppNotifications, inAppReceiverIds);
    }

    // Email goes to the creator only, unless they rejected it themselves
    if (emailsDisabled || !creatorId || creatorId === rejectedByUserId) return;
    if (creatorAlreadyNotified) return;

    const emailUserIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      NotificationType.TRANSACTION_REVIEWER_REJECTION,
      new Set([creatorId]),
      cache,
      'email',
    );
    if (emailUserIds.length === 0) return;

    const emailNotification = await entityManager.save(Notification, {
      type: NotificationType.TRANSACTION_REVIEWER_REJECTION,
      entityId: transaction.id,
      notificationReceivers: [],
      additionalData,
    });
    const emailReceivers = await this.createNotificationReceivers(
      entityManager,
      emailNotification,
      emailUserIds,
    );
    this.collectEmailNotifications(emailReceivers, [], emailNotifications, emailReceiverIds, cache);
  }

  // --- Event Preparation ----------------------------------------------

  private async prepareEventContext(events: NotificationEventDto[], withDeleted = false) {
    if (events.length === 0) return null;

    const cache = new Map<number, User>();
    const keyCache = new Map<string, UserKey>();

    const transactionIds = events.map(e => e.entityId);
    const transactionMap = await this.fetchTransactionsWithRelations(transactionIds, withDeleted);

    const deletionNotifications: { [userId: number]: number[] } = {};
    const inAppNotifications: { [userId: number]: NotificationReceiver[] } = {};
    const emailNotifications: { [email: string]: Notification[] } = {};
    const inAppReceiverIds: number[] = [];
    const emailReceiverIds: number[] = [];
    const affectedUsers = new Map<number, { transactionIds: Set<number>; groupIds: Set<number> }>();

    return {
      cache,
      keyCache,
      transactionIds,
      transactionMap,
      deletionNotifications,
      inAppNotifications,
      emailNotifications,
      inAppReceiverIds,
      emailReceiverIds,
      affectedUsers,
    };
  }

  // --- Group notification helpers --------------------------------------

  /**
   * Returns true if this transaction should trigger the group-level email for
   * the given emailType. Fires when no non-CANCELLED peer is still at an
   * earlier email tier — i.e., every other group member has already reached
   * this lifecycle stage or moved past it. CANCELLED peers are always skipped;
   * they fire individual emails regardless.
   */
  private isLastInGroupToReachStage(
    transaction: Transaction,
    emailType: NotificationType | null,
    allGroupTransactions: Transaction[],
  ): boolean {
    const tier = this.getEmailTier(emailType);

    for (const other of allGroupTransactions) {
      if (other.id === transaction.id) continue;
      const otherEmailType = this.getEmailNotificationType(other.status);
      if (otherEmailType === NotificationType.TRANSACTION_CANCELLED) continue;
      if (this.getEmailTier(otherEmailType) < tier) return false;
    }

    return true;
  }

  /**
   * Called when the last-ordered transaction in a group fires a status-update
   * email. Creates email notification receivers for every non-CANCELLED member
   * of the group that has a mapped email type. The debounce batcher groups
   * them per email type so each recipient receives one message per type.
   */
  private async handleGroupEmailForLastTransaction(
    entityManager: EntityManager,
    cache: Map<number, User>,
    keyCache: Map<string, UserKey>,
    emailNotifications: { [email: string]: Notification[] },
    emailReceiverIds: number[],
    groupTransactions: Transaction[],
  ): Promise<void> {
    if (groupTransactions.length === 0) return;
    if (this.configService.get<boolean>('DISABLE_NOTIFICATION_EMAILS')) return;

    for (const tx of groupTransactions) {
      const emailType = this.getEmailNotificationType(tx.status);
      if (!emailType || emailType === NotificationType.TRANSACTION_CANCELLED) continue;
      if (!NOTIFICATION_CHANNELS[emailType].email) continue;

      try {
        const additionalData = this.buildAdditionalData(tx);

        const newReceivers = await this.createNotificationWithReceivers(
          entityManager,
          tx,
          emailType,
          additionalData,
          cache,
          keyCache,
        );

        this.collectEmailNotifications(
          newReceivers,
          [],
          emailNotifications,
          emailReceiverIds,
          cache,
        );
      } catch (error) {
        console.error(`Error processing group email notification for transaction ${tx.id}:`, error);
      }
    }
  }

  // --- Public processors (entry points) --------------------------------

  async processTransactionStatusUpdateNotifications(events: NotificationEventDto[]) {
    const ctx = await this.prepareEventContext(events, true);
    if (!ctx) return;

    const {
      cache,
      keyCache,
      transactionMap,
      deletionNotifications,
      inAppNotifications,
      emailNotifications,
      inAppReceiverIds,
      emailReceiverIds,
      affectedUsers,
    } = ctx;

    // Pre-fetch all group transactions for every group present in this batch in
    // a single query, then group them in memory.  This avoids N sequential round
    // trips when the batch contains transactions from multiple groups.
    const groupTransactionCache = new Map<number, Transaction[]>();
    const uniqueGroupIds = [
      ...new Set(
        [...transactionMap.values()]
          .map(tx => tx.groupItem?.groupId)
          .filter((id): id is number => id != null),
      ),
    ];

    if (uniqueGroupIds.length > 0) {
      const allGroupTxs = await this.entityManager.find(Transaction, {
        where: { groupItem: { groupId: In(uniqueGroupIds) } },
        relations: { creatorKey: true, groupItem: true },
      });
      await this.attachObserversAndReviewers(allGroupTxs);
      for (const tx of allGroupTxs) {
        const gId = tx.groupItem?.groupId;
        if (gId == null) continue;
        if (!groupTransactionCache.has(gId)) groupTransactionCache.set(gId, []);
        groupTransactionCache.get(gId)!.push(tx);
      }
    }

    // Groups that need a group email after the loop. The tiebreaker in
    // isLastInGroupToReachStage guarantees at most one add per group per batch.
    const groupsNeedingEmail = new Set<number>();
    const emailsDisabled = this.configService.get<boolean>('DISABLE_NOTIFICATION_EMAILS');

    // Process each event
    for (const { entityId: transactionId } of events) {
      const transaction = transactionMap.get(transactionId);
      if (!transaction) {
        console.warn(
          `Transaction ${transactionId} not found, skipping status-update notifications`,
        );
        continue;
      }

      if (transaction.deletedAt && transaction.status !== TransactionStatus.CANCELED) {
        console.error(
          `Soft-deleted transaction ${transactionId} has unexpected status: ${transaction.status} (expected CANCELED)`,
        );
        transaction.status = TransactionStatus.CANCELED;
      }

      const groupId = transaction.groupItem?.groupId;
      const emailType = emailsDisabled ? null : this.getEmailNotificationType(transaction.status);

      // CANCELLED and WAITING_FOR_SIGNATURES always fire individual emails even inside a group.
      // Null (unmapped) emailTypes are excluded from group email logic entirely.
      // All other non-CANCELLED group members suppress their individual email and
      // let the group email fire once every member of the same tier is settled.
      let txEmailType: NotificationType | null;
      if (emailType === null) {
        txEmailType = null;
      } else if (emailType === NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES) {
        // Review can finish for only some of a group's items, so signers cannot wait for the whole
        // group. The first reviewed item emails; later ones are suppressed per signer until the
        // signer opens the group (see handleTransactionStatusUpdateNotifications).
        txEmailType = emailType;
      } else if (groupId && emailType !== NotificationType.TRANSACTION_CANCELLED) {
        const groupTxs = groupTransactionCache.get(groupId) ?? [];
        const isLast = this.isLastInGroupToReachStage(transaction, emailType, groupTxs);
        if (isLast) groupsNeedingEmail.add(groupId);
        txEmailType = null;
      } else {
        // Gate by channel config: email-disabled types (e.g. TRANSACTION_FAILED/REJECTED)
        // must not reach the mailer — they have no template yet.
        txEmailType = NOTIFICATION_CHANNELS[emailType].email ? emailType : null;
      }

      const syncType = this.getInAppNotificationType(transaction.status);

      await this.entityManager.transaction(async entityManager => {
        await this.handleTransactionStatusUpdateNotifications(
          entityManager,
          transaction,
          syncType,
          txEmailType,
          cache,
          keyCache,
          deletionNotifications,
          inAppNotifications,
          inAppReceiverIds,
          emailNotifications,
          emailReceiverIds,
          affectedUsers,
          transactionId,
        );
      });
    }

    // For each settled group, emit one group email covering all non-CANCELLED members.
    for (const groupId of groupsNeedingEmail) {
      const groupTxs = groupTransactionCache.get(groupId) ?? [];

      await this.entityManager.transaction(async entityManager => {
        await this.handleGroupEmailForLastTransaction(
          entityManager,
          cache,
          keyCache,
          emailNotifications,
          emailReceiverIds,
          groupTxs,
        );
      });
    }

    // Send all notifications in batch
    await this.sendDeletionNotifications(deletionNotifications);
    await this.sendInAppNotifications(inAppNotifications, inAppReceiverIds);
    await this.sendEmailNotifications(emailNotifications, emailReceiverIds);
    await this.sendNotifyClients(affectedUsers, TRANSACTION_EVENT_TYPE.STATUS_UPDATE);
  }

  /**
   * Reconciles signer notifications for a signable transaction whose required signers may have
   * changed. Triggered when a cached account or node changed (a `signersChanged` update event).
   * - Required signers with no existing notification get the in-app indicator and, if opted in, the email.
   * - Users who should no longer have the indicator have it removed (in-app only; sent emails stay).
   * Users who were already notified, including those who have since read or signed, are left alone.
   */
  private async syncSignerNotifications(
    entityManager: EntityManager,
    transaction: Transaction,
    syncType: NotificationType,
    emailType: NotificationType | null,
    participants: Awaited<ReturnType<ReceiverService['getTransactionParticipants']>>,
    cache: Map<number, User>,
    keyCache: Map<string, UserKey>,
    deletionNotifications: { [userId: number]: number[] },
    inAppNotifications: { [userId: number]: NotificationReceiver[] },
    inAppReceiverIds: number[],
    emailNotifications: { [email: string]: Notification[] },
    emailReceiverIds: number[],
    affectedUsers: Map<number, { transactionIds: Set<number>; groupIds: Set<number> }>,
  ) {
    const transactionId = transaction.id;
    const groupId = transaction.groupItem?.groupId;

    // This reads who is already notified and then creates what is missing. The shared consumer can
    // hand two events for the same transaction to different replicas, so serialize them on the
    // transaction row: the second one waits, then sees what the first created and has nothing to
    // add. Everything below must be read after the lock. It does not block other transactions or
    // writers that only reference the row.
    await entityManager.findOne(Transaction, {
      where: { id: transactionId },
      select: { id: true },
      lock: { mode: 'for_no_key_update' },
    });

    const targetIds = new Set(
      await this.getNotificationReceiverIds(
        entityManager,
        transaction,
        syncType,
        keyCache,
        participants,
      ),
    );

    // Everyone already notified for this status, over any channel
    const existing = await entityManager.find(Notification, {
      where: { entityId: transactionId, type: In(emailType ? [syncType, emailType] : [syncType]) },
      relations: { notificationReceivers: true },
    });
    const indicator = existing.find(n => n.type === syncType);
    const notifiedIds = new Set(
      existing.flatMap(n => n.notificationReceivers.map(nr => nr.userId)),
    );

    // Users who no longer receive the indicator
    const removed = (indicator?.notificationReceivers ?? []).filter(
      nr => !targetIds.has(nr.userId),
    );
    if (removed.length > 0) {
      await entityManager.delete(NotificationReceiver, { id: In(removed.map(nr => nr.id)) });
      removed.forEach(nr => {
        if (!deletionNotifications[nr.userId]) deletionNotifications[nr.userId] = [];
        deletionNotifications[nr.userId].push(nr.id);
        this.addAffectedUser(affectedUsers, nr.userId, transactionId, groupId);
      });
    }

    // Required signers that have not been notified yet
    const addedIds = new Set(participants.requiredUserIds.filter(id => !notifiedIds.has(id)));
    if (addedIds.size === 0) return;

    const additionalData = this.buildAdditionalData(transaction);

    const inAppIds = await this.filterReceiversByPreferenceForType(
      entityManager,
      syncType,
      addedIds,
      cache,
      'inApp',
    );
    if (inAppIds.length > 0) {
      const notification =
        indicator ??
        (await entityManager.save(Notification, {
          type: syncType,
          entityId: transactionId,
          notificationReceivers: [],
          additionalData,
        }));
      const newReceivers = await this.createNotificationReceivers(
        entityManager,
        notification,
        inAppIds,
      );
      newReceivers.forEach(nr => {
        if (!inAppNotifications[nr.userId]) inAppNotifications[nr.userId] = [];
        inAppNotifications[nr.userId].push(nr);
        inAppReceiverIds.push(nr.id);
        this.addAffectedUser(affectedUsers, nr.userId, transactionId, groupId);
      });
    }

    if (emailType) {
      const emailIds = await this.filterReceiversByPreferenceForType(
        entityManager,
        emailType,
        addedIds,
        cache,
        'email',
      );
      if (emailIds.length > 0) {
        const notification = await entityManager.save(Notification, {
          type: emailType,
          entityId: transactionId,
          notificationReceivers: [],
          additionalData,
        });
        const newReceivers = await this.createNotificationReceivers(
          entityManager,
          notification,
          emailIds,
        );
        this.collectEmailNotifications(newReceivers, [], emailNotifications, emailReceiverIds, cache);
        newReceivers.forEach(nr =>
          this.addAffectedUser(affectedUsers, nr.userId, transactionId, groupId),
        );
      }
    }
  }

  async processTransactionUpdateNotifications(events: NotificationEventDto[]) {
    const ctx = await this.prepareEventContext(events);
    if (!ctx) return;

    const {
      cache,
      keyCache,
      transactionMap,
      deletionNotifications,
      inAppNotifications,
      emailNotifications,
      inAppReceiverIds,
      emailReceiverIds,
      affectedUsers,
    } = ctx;

    const emailsDisabled = this.configService.get<boolean>('DISABLE_NOTIFICATION_EMAILS');

    // Process each event
    for (const { entityId: transactionId, additionalData } of events) {
      const transaction = transactionMap.get(transactionId);
      if (!transaction) continue;

      const syncType = this.getInAppNotificationType(transaction.status);

      if (!syncType) continue;

      // Computed once and shared by the ping and the signer sync below
      const participants = await this.getTransactionParticipants(
        this.entityManager,
        transaction,
        keyCache,
      );
      const receiverIds = await this.getNotificationReceiverIds(
        this.entityManager,
        transaction,
        syncType,
        keyCache,
        participants,
      );
      const groupId = transaction.groupItem?.groupId;
      // While in review, everyone involved needs the refresh (signers can open a transaction that
      // is still up for review), not only the reviewers who still have something to do
      const pingIds =
        transaction.status === TransactionStatus.READY_FOR_REVIEW
          ? participants.participants
          : receiverIds;
      pingIds.forEach(id => this.addAffectedUser(affectedUsers, id, transactionId, groupId));

      // A cached account or node changed, so the required signers may have too:
      // notify added signers and clear removed ones
      if (
        additionalData?.signersChanged === true &&
        ReceiverService.SIGNER_SYNC_STATUSES.has(transaction.status)
      ) {
        try {
          await this.entityManager.transaction(async entityManager => {
            await this.syncSignerNotifications(
              entityManager,
              transaction,
              syncType,
              emailsDisabled ? null : this.getEmailNotificationType(transaction.status),
              participants,
              cache,
              keyCache,
              deletionNotifications,
              inAppNotifications,
              inAppReceiverIds,
              emailNotifications,
              emailReceiverIds,
              affectedUsers,
            );
          });
        } catch (error) {
          console.error(`Error syncing signer notifications for transaction ${transactionId}:`, error);
        }
      }

      // A reviewer rejected the transaction, which leaves its status unchanged. Notify the creator
      // and the other reviewers; the ping above already refreshes everyone involved.
      if (typeof additionalData?.rejectedByUserId === 'number') {
        const rejectedByUserId = additionalData.rejectedByUserId;
        // One failing transaction must not take down the rest of the batch. Its own rows roll back
        // with the transaction, so nothing partial is left behind.
        // Receivers are collected into local buffers and only merged into the batch once the
        // transaction has committed, so a rollback never publishes ids of rows that don't exist.
        const rejectionInApp: { [userId: number]: NotificationReceiver[] } = {};
        const rejectionInAppIds: number[] = [];
        const rejectionEmails: { [email: string]: Notification[] } = {};
        const rejectionEmailIds: number[] = [];
        try {
          await this.entityManager.transaction(async entityManager => {
            await this.handleReviewerRejectionNotifications(
              entityManager,
              transaction,
              rejectedByUserId,
              !!emailsDisabled,
              cache,
              rejectionInApp,
              rejectionInAppIds,
              rejectionEmails,
              rejectionEmailIds,
            );
          });
          for (const [userId, receivers] of Object.entries(rejectionInApp)) {
            (inAppNotifications[Number(userId)] ??= []).push(...receivers);
          }
          inAppReceiverIds.push(...rejectionInAppIds);
          for (const [email, notifications] of Object.entries(rejectionEmails)) {
            (emailNotifications[email] ??= []).push(...notifications);
          }
          emailReceiverIds.push(...rejectionEmailIds);
        } catch (error) {
          console.error(`Error processing reviewer rejection for transaction ${transactionId}:`, error);
        }
      }
    }

    await this.sendDeletionNotifications(deletionNotifications);
    await this.sendInAppNotifications(inAppNotifications, inAppReceiverIds);
    await this.sendEmailNotifications(emailNotifications, emailReceiverIds);
    await this.sendNotifyClients(affectedUsers, TRANSACTION_EVENT_TYPE.UPDATE);
  }

  private async processSignerReminders(events: NotificationEventDto[], isManual: boolean) {
    const ctx = await this.prepareEventContext(events);
    if (!ctx) return;

    const {
      cache,
      keyCache,
      transactionMap,
      deletionNotifications,
      inAppNotifications,
      emailNotifications,
      inAppReceiverIds,
      emailReceiverIds,
    } = ctx;

    for (const { entityId: transactionId } of events) {
      const transaction = transactionMap.get(transactionId);
      if (!transaction) {
        console.warn(`Transaction ${transactionId} not found, skipping signer reminder`);
        continue;
      }

      const allKeys = await keysRequiredToSign(
        transaction,
        this.transactionSignatureService,
        this.entityManager,
        { cache: keyCache, excludeAlreadySigned: true },
      );

      // Filter out keys/users that have been soft-deleted to prevent notification failures
      const activeKeys = filterActiveUserKeys(allKeys);

      const userIds = new Set(activeKeys.map(k => k.userId).filter(Boolean));

      if (userIds.size === 0) continue;

      await this.entityManager.transaction(async entityManager => {
        await this.handleSignerReminderNotifications(
          entityManager,
          transaction,
          transactionId,
          userIds,
          cache,
          isManual,
          deletionNotifications,
          inAppNotifications,
          inAppReceiverIds,
          emailNotifications,
          emailReceiverIds,
        );
      });
    }

    await this.sendDeletionNotifications(deletionNotifications);
    await this.sendInAppNotifications(inAppNotifications, inAppReceiverIds);
    await this.sendEmailNotifications(emailNotifications, emailReceiverIds);
  }

  async remindSigners(events: NotificationEventDto[]) {
    return this.processSignerReminders(events, false);
  }

  async remindSignersManual(events: NotificationEventDto[]) {
    return this.processSignerReminders(events, true);
  }

  async processUserRegisteredNotifications(event: NotificationEventDto) {
    const cache = new Map<number, User>();

    const { entityId: userId, additionalData } = event;

    // Fetch the newly registered user
    const registeredUser = await this.entityManager.findOne(User, {
      where: { id: userId },
    });

    if (!registeredUser) {
      console.error(`User ${userId} not found`);
      return;
    }

    // Get all admin users (recipients of the notification)
    const adminUsers = await this.entityManager.find(User, {
      where: { admin: true },
      relations: { notificationPreferences: true },
    });

    if (adminUsers.length === 0) {
      console.log('No admin users found to notify');
      return;
    }

    // Populate cache with admin users
    adminUsers.forEach(user => cache.set(user.id, user));

    const adminUserIds = new Set(adminUsers.map(u => u.id));

    // Collect notifications
    const inAppNotifications: { [userId: number]: NotificationReceiver[] } = {};
    const emailNotifications: { [email: string]: Notification[] } = {};
    const inAppReceiverIds: number[] = [];
    const emailReceiverIds: number[] = [];

    await this.entityManager.transaction(async entityManager => {
      await this.handleUserRegisteredNotifications(
        entityManager,
        userId,
        adminUserIds,
        additionalData,
        cache,
        inAppNotifications,
        emailNotifications,
        inAppReceiverIds,
        emailReceiverIds,
      );
    });

    // Send all notifications
    await this.sendInAppNotifications(inAppNotifications, inAppReceiverIds);
    await this.sendEmailNotifications(emailNotifications, emailReceiverIds);
  }

  async processDismissedNotifications(event: DismissedNotificationReceiverDto[]) {
    const dismissedNotifications: { [userId: number]: number[] } = {};

    for (const { id, userId } of event) {
      if (!dismissedNotifications[userId]) {
        dismissedNotifications[userId] = [];
      }
      dismissedNotifications[userId].push(id);
    }

    await this.sendDeletionNotifications(dismissedNotifications);
  }
}
