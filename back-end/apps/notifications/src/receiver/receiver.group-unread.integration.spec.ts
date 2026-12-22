import { DataSource } from 'typeorm';

import { Notification, NotificationReceiver, NotificationType, User, UserStatus } from '@entities';

import { createTestPostgresDataSource } from '../../../../test-utils/postgres-test-db';
import { ReceiverService } from './receiver.service';

/* Runs the unread-group-indicator lookup against a real database: the unit tests mock the
 * query builder, which cannot show that the SQL itself is valid and selective. */
describe('ReceiverService.getUsersWithUnreadGroupIndicator - Integration', () => {
  let dataSource: DataSource;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    const testDb = await createTestPostgresDataSource();
    dataSource = testDb.dataSource;
    cleanup = testDb.cleanup;
  }, 120000);

  afterAll(async () => {
    await cleanup();
  });

  afterEach(async () => {
    for (const entity of [NotificationReceiver, Notification, User]) {
      await dataSource.getRepository(entity).createQueryBuilder().delete().execute();
    }
  });

  const lookup = (groupId: number, type: NotificationType) =>
    (ReceiverService.prototype as any).getUsersWithUnreadGroupIndicator.call(
      null,
      dataSource.manager,
      groupId,
      type,
    ) as Promise<Set<number>>;

  const createUser = async () =>
    dataSource.getRepository(User).save(
      dataSource.getRepository(User).create({
        email: `u-${Date.now()}-${Math.random()}@example.com`,
        password: 'pw',
        admin: false,
        status: UserStatus.NONE,
      }),
    );

  const notify = async (
    user: User,
    type: NotificationType,
    additionalData: Record<string, unknown>,
    isRead = false,
  ) => {
    const notification = await dataSource.getRepository(Notification).save({
      type,
      entityId: 1,
      additionalData,
    } as any);
    await dataSource.getRepository(NotificationReceiver).save({
      notificationId: notification.id,
      userId: user.id,
      isRead,
      isInAppNotified: false,
      isEmailSent: null,
    } as any);
  };

  const SIGN = NotificationType.TRANSACTION_INDICATOR_SIGN;

  it('finds users with an unread indicator of that type in the group', async () => {
    const [a, b, c] = [await createUser(), await createUser(), await createUser()];
    await notify(a, SIGN, { groupId: 7 });
    await notify(b, SIGN, { groupId: 7 }, true); // already read
    await notify(c, SIGN, { groupId: 8 }); // other group

    const result = await lookup(7, SIGN);

    expect([...result]).toEqual([a.id]);
  });

  it('ignores other notification types', async () => {
    const [a, b] = [await createUser(), await createUser()];
    await notify(a, NotificationType.TRANSACTION_INDICATOR_REJECTED, { groupId: 7 });
    await notify(b, SIGN, { groupId: 7 });

    expect([...(await lookup(7, SIGN))]).toEqual([b.id]);
  });

  it('does not match notifications that carry no group', async () => {
    const a = await createUser();
    await notify(a, SIGN, {});

    expect((await lookup(7, SIGN)).size).toBe(0);
  });
});
