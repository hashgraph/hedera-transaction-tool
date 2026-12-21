/* eslint-disable */

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ReceiverService } from './receiver.service';
import { EntityManager, In } from 'typeorm';

import { DismissedNotificationReceiverDto, TransactionSignatureService } from '@app/common';
import { NatsPublisherService } from '@app/common/nats/nats.publisher';

import {
  Notification,
  NotificationReceiver,
  NotificationType,
  Transaction,
  TransactionObserver,
  TransactionReviewerListMember,
  TransactionStatus,
  User,
  NOTIFICATION_CHANNELS,
} from '@entities';

import {
  emitDeleteNotifications,
  emitEmailNotifications,
  emitNewNotifications,
  emitNotifyClients,
} from './emit-notifications';

import { keysRequiredToSign } from '@app/common';

jest.mock('./emit-notifications', () => ({
  emitDeleteNotifications: jest.fn(),
  emitEmailNotifications: jest.fn(),
  emitNewNotifications: jest.fn(),
  emitNotifyClients: jest.fn(),
}));

jest.mock('@app/common', () => ({
  ...jest.requireActual('@app/common'),
  keysRequiredToSign: jest.fn(),
}));

const mockQueryBuilder = () => {
  const qb: any = {};
  qb.leftJoinAndSelect = jest.fn().mockReturnValue(qb);
  qb.where = jest.fn().mockReturnValue(qb);
  qb.andWhere = jest.fn().mockReturnValue(qb);
  qb.withDeleted = jest.fn().mockReturnValue(qb);
  qb.getMany = jest.fn().mockResolvedValue([]);
  qb.innerJoin = jest.fn().mockReturnValue(qb);
  qb.select = jest.fn().mockReturnValue(qb);
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  return qb;
};

const mockEntityManager = () => {
  const qb = mockQueryBuilder();
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    query: jest.fn(),
    transaction: jest.fn(),
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    qb,
  };
};

const mockTransactionSignatureService = () => ({
  someMethod: jest.fn(),
});

const mockPublisher = () => ({
  publish: jest.fn(),
});

describe('ReceiverService', () => {
  let service: ReceiverService;
  let em: ReturnType<typeof mockEntityManager>;
  let tss: ReturnType<typeof mockTransactionSignatureService>;
  let publisher: ReturnType<typeof mockPublisher>;
  let configService: { get: jest.Mock };

  beforeEach(async () => {
    em = mockEntityManager();
    tss = mockTransactionSignatureService();
    publisher = mockPublisher();
    configService = { get: jest.fn().mockReturnValue(false) };

    // Make transaction execute the callback with our mock em
    em.transaction.mockImplementation(async (cb: any) => cb(em));

    const module = await Test.createTestingModule({
      providers: [
        ReceiverService,
        { provide: EntityManager, useValue: em },
        { provide: TransactionSignatureService, useValue: tss },
        { provide: NatsPublisherService, useValue: publisher },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get(ReceiverService);
    jest.clearAllMocks();
  });

  it('getInAppNotificationType and getEmailNotificationType cover all mapped statuses', () => {
    const inAppMap = (ReceiverService as any).IN_APP_NOTIFICATION_TYPES as Record<string, any>;
    for (const key of Object.keys(inAppMap)) {
      expect((service as any).getInAppNotificationType(key)).toBe(inAppMap[key]);
    }

    const emailMap = (ReceiverService as any).EMAIL_NOTIFICATION_TYPES as Record<string, any>;
    for (const key of Object.keys(emailMap)) {
      expect((service as any).getEmailNotificationType(key)).toBe(emailMap[key]);
    }
  });

  it('returns null when status is not mapped', () => {
    // use a value that is not present in the maps and cast to TransactionStatus
    const unknownStatus = (9999 as unknown) as TransactionStatus;

    expect((service as any).getInAppNotificationType(unknownStatus)).toBeNull();
    expect((service as any).getEmailNotificationType(unknownStatus)).toBeNull();


    expect((service as any).getInAppNotificationType(null)).toBeNull();
    expect((service as any).getEmailNotificationType(null)).toBeNull();
  });

  it('fetchTransactionsWithRelations returns map', async () => {
    const tx = { id: 1 } as any;
    em.qb.getMany.mockResolvedValueOnce([tx]);

    const result = await (service as any).fetchTransactionsWithRelations([1], false);
    expect(em.createQueryBuilder).toHaveBeenCalledWith(Transaction, 'transaction');
    expect(result.get(1)).toBe(tx);
  });

  it('fetchTransactionsWithRelations loads observers and reviewers separately, not via joins', async () => {
    const tx1 = { id: 1 } as any;
    const tx2 = { id: 2 } as any;
    em.qb.getMany.mockResolvedValueOnce([tx1, tx2]);
    em.find
      .mockResolvedValueOnce([
        { id: 10, transactionId: 1, userId: 100 },
        { id: 11, transactionId: 1, userId: 101 },
      ])
      .mockResolvedValueOnce([
        { id: 30, userId: 300, list: { id: 5, transactionId: 2 } },
        { id: 31, userId: 301, list: { id: 5, transactionId: 2 } },
        { id: 32, userId: 302, list: { id: 6, transactionId: 2 } },
      ]);

    const result = await (service as any).fetchTransactionsWithRelations([1, 2]);

    const joined = em.qb.leftJoinAndSelect.mock.calls.map((c: any[]) => c[0]);
    expect(joined).not.toContain('transaction.signers');
    expect(joined).not.toContain('transaction.observers');
    expect(em.find).toHaveBeenCalledWith(TransactionObserver, expect.objectContaining({ where: { transactionId: In([1, 2]) } }));
    expect(em.find).toHaveBeenCalledWith(TransactionReviewerListMember, expect.objectContaining({ where: { list: { transactionId: In([1, 2]) } } }));
    // The rejection notification splits recipients on actionedAt; if it were not loaded every
    // reviewer would look pending
    expect(em.find).toHaveBeenCalledWith(
      TransactionReviewerListMember,
      expect.objectContaining({ select: expect.objectContaining({ actionedAt: true }) }),
    );
    expect(result.get(1).observers.map((o: any) => o.userId)).toEqual([100, 101]);
    expect(result.get(1).reviewerLists).toEqual([]);
    expect(result.get(2).observers).toEqual([]);
    expect(result.get(2).reviewerLists.map((l: any) => l.members.map((m: any) => m.userId))).toEqual([[300, 301], [302]]);
  });

  it('fetchTransactionsWithRelations skips observer/reviewer queries when no transactions are found', async () => {
    em.qb.getMany.mockResolvedValueOnce([]);

    const result = await (service as any).fetchTransactionsWithRelations([1]);

    expect(result.size).toBe(0);
    expect(em.find).not.toHaveBeenCalled();
  });

  it('fetchTransactionsWithRelations uses default withDeleted = false when omitted', async () => {
    const tx = { id: 2 } as any;
    em.qb.getMany.mockResolvedValueOnce([tx]);

    const result = await (service as any).fetchTransactionsWithRelations([2]); // omit second arg

    // withDeleted param false → still reapply the deletedAt filter on the transaction row
    expect(em.qb.andWhere).toHaveBeenCalledWith('transaction.deletedAt IS NULL');
    expect(result.get(2)).toBe(tx);
  });

  it('fetchTransactionsWithRelations forwards withDeleted = true when provided', async () => {
    const tx = { id: 3 } as any;
    em.qb.getMany.mockResolvedValueOnce([tx]);

    const result = await (service as any).fetchTransactionsWithRelations([3], true);

    // withDeleted param true → no extra filter reapplied, creatorKey (and the transaction) can be soft-deleted
    expect(em.qb.andWhere).not.toHaveBeenCalled();
    expect(result.get(3)).toBe(tx);
  });

  it('getUsersIdsRequiredToSign calls keysRequiredToSign and dedups', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([
      { userId: 10, user: { id: 10 } },
      { userId: 10, user: { id: 10 } },
      { userId: 11, user: { id: 11 } },
    ]);
    const tx = {} as any;

    const res = await (service as any).getUsersIdsRequiredToSign(em as any, tx, new Map());
    expect(keysRequiredToSign).toHaveBeenCalled();
    expect(res).toEqual([10, 11]);
  });

  it('getUsersIdsRequiredToSign filters out soft-deleted users', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([
      { userId: 10, user: { id: 10, deletedAt: null } },
      { userId: 11, user: { id: 11, deletedAt: new Date() } }, // deleted user
      { userId: 12, user: { id: 12, deletedAt: null } },
    ]);
    const tx = {} as any;

    const res = await (service as any).getUsersIdsRequiredToSign(em as any, tx, new Map());
    expect(res).toEqual([10, 12]);
    expect(res).not.toContain(11);
  });

  it('getUsersIdsRequiredToSign filters out soft-deleted keys', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([
      { userId: 10, deletedAt: null, user: { id: 10, deletedAt: null } },
      { userId: 11, deletedAt: new Date(), user: { id: 11, deletedAt: null } }, // deleted key
      { userId: 12, deletedAt: null, user: { id: 12, deletedAt: null } },
    ]);
    const tx = {} as any;

    const res = await (service as any).getUsersIdsRequiredToSign(em as any, tx, new Map());
    expect(res).toEqual([10, 12]);
    expect(res).not.toContain(11);
  });

  it('getUsersIdsRequiredToSign filters out keys with missing user relation', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([
      { userId: 10, deletedAt: null, user: { id: 10, deletedAt: null } },
      { userId: 11, deletedAt: null, user: null }, // missing user (orphaned key)
      { userId: 12, deletedAt: null, user: { id: 12, deletedAt: null } },
    ]);
    const tx = {} as any;

    const res = await (service as any).getUsersIdsRequiredToSign(em as any, tx, new Map());
    expect(res).toEqual([10, 12]);
    expect(res).not.toContain(11);
  });

  it('getUsersIdsRequiredToSign filters out all inactive keys leaving empty result', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([
      { userId: 10, deletedAt: new Date(), user: { id: 10, deletedAt: null } }, // deleted key
      { userId: 11, deletedAt: null, user: { id: 11, deletedAt: new Date() } }, // deleted user
      { userId: 12, deletedAt: null, user: null }, // missing user
    ]);
    const tx = {} as any;

    const res = await (service as any).getUsersIdsRequiredToSign(em as any, tx, new Map());
    expect(res).toEqual([]);
  });

  it('getTransactionParticipants computes participants correctly', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([{ userId: 100, user: { id: 100 } }]);

    const tx: any = {
      creatorKey: { userId: 1 },
      observers: [{ userId: 3 }],
      reviewerLists: [{ members: [{ userId: 2 }, { userId: 3 }] }, { members: [{ userId: 4 }] }],
      status: TransactionStatus.WAITING_FOR_SIGNATURES,
    };

    const result = await (service as any).getTransactionParticipants(em as any, tx, new Map());
    expect(result.participants).toEqual(expect.arrayContaining([1, 2, 3, 4, 100]));
    expect(result.reviewerUserIds).toEqual([2, 3, 4]);
    expect(result.requiredUserIds).toEqual([100]);
  });

  it('getTransactionParticipants includes creatorId even when the creator key is soft-deleted', async () => {
    (keysRequiredToSign as jest.Mock).mockResolvedValue([{ userId: 100, user: { id: 100 } }]);

    const tx: any = {
      // fetchTransactionsWithRelations always fetches creatorKey, even soft-deleted
      creatorKey: { userId: 1, deletedAt: new Date() },
      observers: [{ userId: 3 }],
      reviewerLists: [{ members: [{ userId: 2 }] }],
      status: TransactionStatus.WAITING_FOR_SIGNATURES,
    };

    const result = await (service as any).getTransactionParticipants(em as any, tx, new Map());

    expect(result.creatorId).toBe(1);
    expect(result.participants).toEqual(expect.arrayContaining([1, 2, 3, 100]));
    expect(result.participants).not.toContain(null);
    expect(result.participants).not.toContain(undefined);
  });

  describe('getNotificationReceiverIds', () => {
    const participantsMock = {
      observerUserIds: [5],
      reviewerUserIds: [8],
      requiredUserIds: [6, 7],
      creatorId: 1,
      // other fields are ignored by the function under test
    };

    beforeEach(() => {
      jest
        .spyOn(service as any, 'getTransactionParticipants')
        .mockResolvedValue(participantsMock);
    });

    it('returns requiredUserIds for WAITING_FOR_SIGNATURES and reminder variants / INDICATOR_SIGN', async () => {
      const types = [
        NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES,
        NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES_REMINDER,
        NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES_REMINDER_MANUAL,
        NotificationType.TRANSACTION_INDICATOR_SIGN,
      ];
      for (const t of types) {
        const res = await (service as any).getNotificationReceiverIds(
          em as any,
          {} as any,
          t,
        );
        expect(res).toEqual([6, 7]);
      }
    });

    it('returns creator + observers + reviewers + required for execution/expired/archived etc.', async () => {
      const types = [
        NotificationType.TRANSACTION_READY_FOR_EXECUTION,
        NotificationType.TRANSACTION_INDICATOR_EXECUTABLE,
        NotificationType.TRANSACTION_EXECUTED,
        NotificationType.TRANSACTION_INDICATOR_EXECUTED,
        NotificationType.TRANSACTION_INDICATOR_FAILED,
        NotificationType.TRANSACTION_EXPIRED,
        NotificationType.TRANSACTION_INDICATOR_EXPIRED,
        NotificationType.TRANSACTION_INDICATOR_ARCHIVED,
      ];
      const expected = [1, 5, 8, 6, 7];
      for (const t of types) {
        const res = await (service as any).getNotificationReceiverIds(
          em as any,
          {} as any,
          t,
        );
        expect(res).toEqual(expected);
      }
    });

    it('returns observers + reviewers + required for CANCELLED / INDICATOR_CANCELLED', async () => {
      const res = await (service as any).getNotificationReceiverIds(
        em as any,
        {} as any,
        NotificationType.TRANSACTION_CANCELLED,
      );
      expect(res).toEqual([5, 8, 6, 7]);

      const res2 = await (service as any).getNotificationReceiverIds(
        em as any,
        {} as any,
        NotificationType.TRANSACTION_INDICATOR_CANCELLED,
      );
      expect(res2).toEqual([5, 8, 6, 7]);
    });

    it('returns deduplicated pending reviewer user IDs for TRANSACTION_INDICATOR_REVIEW and TRANSACTION_READY_FOR_REVIEW', async () => {
      em.find.mockResolvedValue([{ userId: 42 }, { userId: 99 }, { userId: 42 }]);

      const res1 = await (service as any).getNotificationReceiverIds(
        em as any,
        { id: 7 } as any,
        NotificationType.TRANSACTION_INDICATOR_REVIEW,
      );
      expect(res1).toEqual([42, 99]);

      const res2 = await (service as any).getNotificationReceiverIds(
        em as any,
        { id: 7 } as any,
        NotificationType.TRANSACTION_READY_FOR_REVIEW,
      );
      expect(res2).toEqual([42, 99]);
    });

    it('logs a warning and returns empty array for unknown types', async () => {
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const res = await (service as any).getNotificationReceiverIds(
        em as any,
        {} as any,
        999 as any,
      );
      expect(res).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('No recipient logic for'));
      warnSpy.mockRestore();
    });
  });

  describe('filterReceiversByPreferenceForType', () => {
    beforeEach(() => { jest.clearAllMocks(); });

    it('excludes user with email:false for an email-only notification type and uses cache on second call', async () => {
      // TRANSACTION_EXECUTED is email-only (email:true, inApp:false)
      em.find.mockResolvedValue([
        { id: 1, notificationPreferences: [{ type: NotificationType.TRANSACTION_EXECUTED, email: false, inApp: true }] },
        { id: 2, notificationPreferences: [{ type: NotificationType.TRANSACTION_EXECUTED, email: true, inApp: false }] },
      ]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([1, 2]),
        cache,
      );

      expect(res).toEqual([2]);

      // second call uses cache (no DB call)
      em.find.mockClear();
      const res2 = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([1, 2]),
        cache,
      );
      expect(em.find).not.toHaveBeenCalled();
      expect(res2).toEqual([2]);
    });

    it('excludes user with email:false for TRANSACTION_READY_FOR_EXECUTION', async () => {
      // Regression test for the original bug: email:false was ignored because code checked inApp
      em.find.mockResolvedValueOnce([
        { id: 1, notificationPreferences: [{ type: NotificationType.TRANSACTION_READY_FOR_EXECUTION, email: false, inApp: true }] },
        { id: 2, notificationPreferences: [{ type: NotificationType.TRANSACTION_READY_FOR_EXECUTION, email: true, inApp: false }] },
      ]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_READY_FOR_EXECUTION,
        new Set([1, 2]),
        cache,
      );

      expect(res).toEqual([2]);
    });

    it('excludes user with inApp:false for an inApp-only notification type', async () => {
      // TRANSACTION_INDICATOR_SIGN is inApp-only (email:false, inApp:true)
      em.find.mockResolvedValueOnce([
        { id: 1, notificationPreferences: [{ type: NotificationType.TRANSACTION_INDICATOR_SIGN, email: true, inApp: false }] },
        { id: 2, notificationPreferences: [{ type: NotificationType.TRANSACTION_INDICATOR_SIGN, email: false, inApp: true }] },
      ]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_INDICATOR_SIGN,
        new Set([1, 2]),
        cache,
      );

      expect(res).toEqual([2]);
    });

    it('channel=inApp includes only users with inApp enabled, ignoring email preference', async () => {
      // USER_REGISTERED is now dual-channel; channel='inApp' should check only inApp preference
      em.find.mockResolvedValueOnce([
        { id: 1, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, email: false, inApp: true }] },  // inApp on, email off
        { id: 2, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, email: true, inApp: false }] }, // inApp off, email on
        { id: 3, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, email: true, inApp: true }] },  // both on
      ]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.USER_REGISTERED,
        new Set([1, 2, 3]),
        cache,
        'inApp',
      );

      expect(res).toEqual([1, 3]); // included regardless of email preference
    });

    it('channel=email includes only users with email enabled, ignoring inApp preference', async () => {
      em.find.mockResolvedValueOnce([
        { id: 1, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, email: false, inApp: true }] },  // email off
        { id: 2, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, email: true, inApp: false }] }, // email on
        { id: 3, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, email: true, inApp: true }] },  // both on
      ]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.USER_REGISTERED,
        new Set([1, 2, 3]),
        cache,
        'email',
      );

      expect(res).toEqual([2, 3]); // included regardless of inApp preference
    });

    it('includes user with inApp:false when notification type is email-only', async () => {
      // inApp preference is irrelevant for email-only notifications
      em.find.mockResolvedValueOnce([
        { id: 1, notificationPreferences: [{ type: NotificationType.TRANSACTION_EXECUTED, email: true, inApp: false }] },
      ]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([1]),
        cache,
      );

      expect(res).toEqual([1]);
    });

    it('continues when user not found after load', async () => {
      em.find.mockResolvedValueOnce([]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([3]),
        cache,
      );

      expect(res).toEqual([]);
    });

    it('excludes user with no preference row for an email-type notification (opt-in required)', async () => {
      // user has no preference for this type -> email NOT sent (opt-in required)
      em.find.mockResolvedValueOnce([{ id: 4, notificationPreferences: [] }]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([4]),
        cache,
      );

      expect(res).toEqual([]);
    });

    it('excludes user when notificationPreferences relation is absent (opt-in required)', async () => {
      // user returned without notificationPreferences relation -> email NOT sent
      em.find.mockResolvedValueOnce([{ id: 5 }]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([5]),
        cache,
      );

      expect(res).toEqual([]);
    });

    it('includes user when they have an explicit email=true preference', async () => {
      em.find.mockResolvedValueOnce([{
        id: 6,
        notificationPreferences: [{ type: NotificationType.TRANSACTION_EXECUTED, email: true, inApp: true }],
      }]);

      const cache = new Map<number, User>();
      const res = await (service as any).filterReceiversByPreferenceForType(
        em as any,
        NotificationType.TRANSACTION_EXECUTED,
        new Set([6]),
        cache,
      );

      expect(res).toEqual([6]);
    });
  });

  it('createNotificationReceivers returns saved receivers or empty when none', async () => {
    const notification = { id: 5, type: NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES } as any;
    em.save.mockResolvedValueOnce([{ id: 500 }]);
    const empty = await (service as any).createNotificationReceivers(em as any, notification, []);
    expect(empty).toEqual([]);

    const res = await (service as any).createNotificationReceivers(em as any, notification, [1, 2]);
    expect(em.save).toHaveBeenCalled();
    expect(res[0].id).toBe(500);
  });

  it('deleteExistingIndicators deletes and returns mapping', async () => {
    const nr = [{ id: 10, userId: 1 }];
    em.find.mockResolvedValueOnce([
      { id: 100, notificationReceivers: nr },
    ]);

    em.delete.mockResolvedValue({ raw: [], affected: 1 });

    const result = await (service as any).deleteExistingIndicators(em as any, { id: 5 } as any);
    expect(em.delete).toHaveBeenCalledTimes(2);
    expect(result).toEqual([{ userId: 1, receiverId: 10 }]);
  });

  it('deleteExistingIndicators skips receiver-delete when notification has no receivers', async () => {
    em.find.mockResolvedValueOnce([{ id: 100, notificationReceivers: [] }]);
    em.delete.mockResolvedValue({ raw: [], affected: 1 });

    const result = await (service as any).deleteExistingIndicators(em as any, { id: 5 } as any);

    // Only the notification delete runs; receiver delete is skipped (false branch of length>0)
    expect(em.delete).toHaveBeenCalledTimes(1);
    expect(result).toEqual([]);
  });

  it('processNotificationType creates new and updates existing receivers', async () => {
    const notification = {
      id: 200,
      notificationReceivers: [{ id: 700, userId: 1 }],
      type: NotificationType.TRANSACTION_EXECUTED,
    } as any;

    em.findOne.mockResolvedValueOnce(notification);
    em.save.mockResolvedValueOnce([{ id: 800, userId: 2 }]); // new created
    em.update.mockResolvedValueOnce({ raw: [], affected: 1 });
    em.find.mockResolvedValueOnce([{ id: 700, userId: 1, notification } as any]); // reloaded updated receivers

    const cache = new Map<number, User>();
    cache.set(1 as any, { id: 1 } as any);
    cache.set(2 as any, { id: 2 } as any);

    jest
      .spyOn(service as any, 'filterReceiversByPreferenceForType')
      .mockResolvedValue([1, 2]);

    const { newReceivers, updatedReceivers } = await (service as any).processNotificationType(
      em as any,
      55,
      NotificationType.TRANSACTION_EXECUTED,
      new Set([1, 2]),
      cache,
    );

    expect(newReceivers.length).toBe(1);
    expect(updatedReceivers.length).toBe(1);
    expect(em.update).toHaveBeenCalled();
  });

  it('processNotificationType skips update when no existing receivers match receiverIds', async () => {
    const notification = {
      id: 200,
      notificationReceivers: [{ id: 700, userId: 99 }], // userId 99 not in receiverIds
      type: NotificationType.TRANSACTION_EXECUTED,
    } as any;

    em.findOne.mockResolvedValueOnce(notification);
    jest.spyOn(service as any, 'filterReceiversByPreferenceForType').mockResolvedValue([1, 2]);
    em.save.mockResolvedValueOnce([{ id: 801, userId: 1 }, { id: 802, userId: 2 }]);

    const { newReceivers, updatedReceivers } = await (service as any).processNotificationType(
      em as any,
      55,
      NotificationType.TRANSACTION_EXECUTED,
      new Set([1, 2]),
      new Map(),
    );

    // false branch of if (receiversToUpdate.length > 0) — no update, only creates
    expect(updatedReceivers.length).toBe(0);
    expect(newReceivers.length).toBe(2);
    expect(em.update).not.toHaveBeenCalled();
  });

  it('processNotificationType returns empty result when findOne returns null (no prior notification row)', async () => {
    em.findOne.mockResolvedValueOnce(null);

    const { newReceivers, updatedReceivers } = await (service as any).processNotificationType(
      em as any,
      55,
      NotificationType.TRANSACTION_EXECUTED,
      new Set([1, 2]),
      new Map(),
    );

    expect(newReceivers).toEqual([]);
    expect(updatedReceivers).toEqual([]);
    expect(em.save).not.toHaveBeenCalled();
    expect(em.update).not.toHaveBeenCalled();
  });

  it('processNotificationType uses in-app update fields when channel.email is falsey', async () => {
    const notificationType = NotificationType.TRANSACTION_INDICATOR_SIGN;

    // Stub existing notification with two receivers
    const notification = { id: 123, notificationReceivers: [{ id: 10, userId: 1 }, { id: 11, userId: 2 }] } as any;
    em.findOne.mockResolvedValueOnce(notification);

    // Ensure all users pass preference filter
    jest.spyOn(service as any, 'filterReceiversByPreferenceForType').mockResolvedValue([1, 2]);

    // Temporarily override NOTIFICATION_CHANNELS for this type to have email = false
    const originalChannel = NOTIFICATION_CHANNELS[notificationType];
    NOTIFICATION_CHANNELS[notificationType] = { email: false, inApp: true };

    // Mock DB update/find/save flows used by the method
    em.update.mockResolvedValueOnce({});
    em.find.mockResolvedValueOnce([{ id: 10, userId: 1, notification } as any, { id: 11, userId: 2, notification } as any]);
    em.save.mockResolvedValueOnce([]); // createNotificationReceivers -> none

    const cache = new Map<number, User>();
    cache.set(1, { id: 1 } as any);
    cache.set(2, { id: 2 } as any);

    await (service as any).processNotificationType(
      em as any,
      /* transactionId */ 999,
      notificationType,
      new Set([1, 2]),
      cache,
    );

    // verify update used in-app fields (email false => in-app update)
    expect(em.update).toHaveBeenCalled();
    const updateArgs = em.update.mock.calls[0];
    expect(updateArgs[2]).toEqual({ isRead: false, isInAppNotified: false });

    // cleanup: restore original channels mapping
    NOTIFICATION_CHANNELS[notificationType] = originalChannel;
  });

  it('processReminderEmail creates a new notification and receivers', async () => {
    const tx: any = { id: 1, validStart: 1, transactionId: 'tx1', mirrorNetwork: 'net' };
    em.save.mockResolvedValueOnce({ id: 900 }); // notification
    (service as any).filterReceiversByPreferenceForType = jest.fn().mockResolvedValue([10]);
    (service as any).createNotificationReceivers = jest.fn().mockResolvedValue([{ id: 901 }]);

    const res = await (service as any).processReminderEmail(em as any, tx, new Set([10]), new Map());
    expect(em.save).toHaveBeenCalled();
    expect(res[0].id).toBe(901);
  });

  describe('collectEmailNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('collects notifications when user has an email', () => {
      const cache = new Map<number, any>();
      cache.set(2, { id: 2, email: 'ok@example.com' });

      const newReceivers = [
        { id: 12, userId: 2, notification: { id: 102 } },
      ] as any[];
      const updatedReceivers: any[] = [];

      const emailNotifications: { [email: string]: any[] } = {};
      const receiverIds: number[] = [];

      (service as any).collectEmailNotifications(newReceivers, updatedReceivers, emailNotifications, receiverIds, cache);

      expect(Object.keys(emailNotifications)).toEqual(['ok@example.com']);
      expect(emailNotifications['ok@example.com'][0].id).toBe(102);
      expect(receiverIds).toContain(12);
    });

    it('accumulates notifications under the same email key (false branch of key-exists check)', () => {
      const cache = new Map<number, any>();
      cache.set(2, { id: 2, email: 'shared@example.com' });
      cache.set(3, { id: 3, email: 'shared@example.com' }); // same email as user 2

      const receivers = [
        { id: 10, userId: 2, notification: { id: 100 } },
        { id: 11, userId: 3, notification: { id: 101 } },
      ] as any[];

      const emailNotifications: { [email: string]: any[] } = {};
      const receiverIds: number[] = [];

      (service as any).collectEmailNotifications(receivers, [], emailNotifications, receiverIds, cache);

      // Second receiver hits the false branch of if(!notificationMap[keyString])
      expect(emailNotifications['shared@example.com'].length).toBe(2);
      expect(receiverIds).toEqual([10, 11]);
    });

    it('logs and skips receivers when user missing or has no email', () => {
      const cache = new Map<number, any>();
      cache.set(1, { id: 1, email: null }); // present but no email
      // user 3 is not set in cache -> should also be logged/skipped

      const newReceivers = [
        { id: 11, userId: 1, notification: { id: 101 } },
      ] as any[];
      const updatedReceivers = [
        { id: 13, userId: 3, notification: { id: 103 } },
      ] as any[];

      const emailNotifications: { [email: string]: any[] } = {};
      const receiverIds: number[] = [];

      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      (service as any).collectEmailNotifications(newReceivers, updatedReceivers, emailNotifications, receiverIds, cache);

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('User 1 not found in cache or missing email'));
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('User 3 not found in cache or missing email'));
      expect(Object.keys(emailNotifications)).toEqual([]);
      expect(receiverIds).toEqual([]);

      consoleSpy.mockRestore();
    });
  });


  it('sendDeletionNotifications emits delete events', async () => {
    await (service as any).sendDeletionNotifications({ 1: [100, 101] });
    expect(emitDeleteNotifications).toHaveBeenCalled();
  });

  it('sendInAppNotifications emits and marks notified', async () => {
    em.update.mockResolvedValue({});
    await (service as any).sendInAppNotifications({ 1: [{ id: 10 }, { id: 11 }] }, [10, 11]);
    expect(emitNewNotifications).toHaveBeenCalled();
    expect(em.update).toHaveBeenCalledWith(
      NotificationReceiver,
      { id: In([10, 11]) },
      { isInAppNotified: true },
    );
  });

  describe('sendEmailNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('calls onSuccess and updates receivers when emit succeeds', async () => {
      em.update.mockResolvedValue({});
      (emitEmailNotifications as jest.Mock).mockImplementation(async (_pub, _dtos, onSuccess, _onError) => {
        await onSuccess();
      });

      await (service as any).sendEmailNotifications(
        { 'test@example.com': [{ id: 1 } as any] },
        [99],
      );

      expect(em.update).toHaveBeenCalledWith(
        NotificationReceiver,
        { id: In([99]) },
        { isEmailSent: true },
      );
    });

    it('calls onError and logs when emit fails (no DB update)', async () => {
      em.update.mockResolvedValue({});
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      (emitEmailNotifications as jest.Mock).mockImplementation(async (_pub, _dtos, _onSuccess, onError) => {
        await onError(new Error('send-failed'));
      });

      await (service as any).sendEmailNotifications(
        { 'no-reply@example.com': [{ id: 10 } as any] },
        [10],
      );

      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to send email notifications:'), expect.any(Error));
      expect(em.update).not.toHaveBeenCalled();

      consoleSpy.mockRestore();
    });
  });

  describe('buildAdditionData', () => {
    it('buildAdditionalData includes groupId when present', () => {
      const transaction: any = {
        transactionId: 'tx-1',
        mirrorNetwork: 'net-1',
        groupItem: { groupId: 'group-123' },
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-1',
        network: 'net-1',
        groupId: 'group-123',
      });
    });

    it('buildAdditionalData omits groupId when missing', () => {
      const transaction: any = {
        transactionId: 'tx-2',
        mirrorNetwork: 'net-2',
        groupItem: {}, // or `groupItem: undefined`
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-2',
        network: 'net-2',
      });
      expect(res).not.toHaveProperty('groupId');
    });

    it('buildAdditionalData includes isManual and validStart when isManual is true', () => {
      const validStart = new Date('2025-01-01T00:00:00.000Z');
      const transaction: any = {
        transactionId: 'tx-3',
        mirrorNetwork: 'net-3',
        isManual: true,
        validStart,
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-3',
        network: 'net-3',
        isManual: true,
        validStart,
      });
    });

    it('buildAdditionalData omits isManual and validStart when isManual is falsey', () => {
      const transaction: any = {
        transactionId: 'tx-4',
        mirrorNetwork: 'net-4',
        isManual: false,
        validStart: new Date('2025-01-01T00:00:00.000Z'),
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-4',
        network: 'net-4',
      });
      expect(res).not.toHaveProperty('isManual');
      expect(res).not.toHaveProperty('validStart');
    });

    it('buildAdditionalData includes statusCode when it is a number', () => {
      const transaction: any = {
        transactionId: 'tx-5',
        mirrorNetwork: 'net-5',
        statusCode: 22,
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-5',
        network: 'net-5',
        statusCode: 22,
      });
    });

    it('buildAdditionalData includes statusCode when it is 0', () => {
      const transaction: any = {
        transactionId: 'tx-6',
        mirrorNetwork: 'net-6',
        statusCode: 0,
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-6',
        network: 'net-6',
        statusCode: 0,
      });
    });

    it('buildAdditionalData omits statusCode when it is null', () => {
      const transaction: any = {
        transactionId: 'tx-7',
        mirrorNetwork: 'net-7',
        statusCode: null,
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-7',
        network: 'net-7',
      });
      expect(res).not.toHaveProperty('statusCode');
    });

    it('buildAdditionalData omits statusCode when it is undefined', () => {
      const transaction: any = {
        transactionId: 'tx-8',
        mirrorNetwork: 'net-8',
        statusCode: undefined,
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-8',
        network: 'net-8',
      });
      expect(res).not.toHaveProperty('statusCode');
    });

    it('buildAdditionalData composes groupId + isManual + statusCode together', () => {
      const validStart = new Date('2025-02-02T00:00:00.000Z');
      const transaction: any = {
        transactionId: 'tx-9',
        mirrorNetwork: 'net-9',
        groupItem: { groupId: 999 },
        isManual: true,
        validStart,
        statusCode: 104,
      };

      const res = (service as any).buildAdditionalData(transaction);

      expect(res).toEqual({
        transactionId: 'tx-9',
        network: 'net-9',
        groupId: 999,
        isManual: true,
        validStart,
        statusCode: 104,
      });
    });
  });

  describe('addAffectedUser', () => {
    it('creates a new entry when userId is not yet in map', () => {
      const affectedUsers = new Map<number, any>();
      (service as any).addAffectedUser(affectedUsers, 1, 100);
      expect(affectedUsers.get(1)!.transactionIds.has(100)).toBe(true);
      expect(affectedUsers.get(1)!.groupIds.size).toBe(0);
    });

    it('reuses existing entry when userId already in map (false branch of !has)', () => {
      const affectedUsers = new Map<number, any>();
      (service as any).addAffectedUser(affectedUsers, 1, 100);
      (service as any).addAffectedUser(affectedUsers, 1, 200); // second call — false branch
      expect(affectedUsers.size).toBe(1);
      expect(affectedUsers.get(1)!.transactionIds.has(100)).toBe(true);
      expect(affectedUsers.get(1)!.transactionIds.has(200)).toBe(true);
    });

    it('adds groupId to groupIds set when groupId is provided (true branch of if(groupId))', () => {
      const affectedUsers = new Map<number, any>();
      (service as any).addAffectedUser(affectedUsers, 1, 100, 42);
      expect(affectedUsers.get(1)!.groupIds.has(42)).toBe(true);
    });
  });

  describe('handleTransactionStatusUpdateNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('processes deletions, creates in-app receivers and collects email receivers', async () => {
      const deletionNotifications: { [userId: number]: number[] } = {};
      const inAppNotifications: { [userId: number]: any[] } = {};
      const inAppReceiverIds: number[] = [];
      const emailNotifications: { [email: string]: any[] } = {};
      const emailReceiverIds: number[] = [];
      const affectedUsers = new Map<number, { transactionIds: Set<number>; groupIds: Set<number> }>();

      const transaction = { id: 42, transactionId: 'tx-42', mirrorNetwork: 'net' } as any;

      // deleteExistingIndicators returns one deleted receiver
      jest.spyOn(service as any, 'deleteExistingIndicators').mockResolvedValue([
        { userId: 1, receiverId: 10 },
      ]);

      // createNotificationWithReceivers: first call for sync (in-app), second call for email
      const createdInApp = [{ id: 101, userId: 2 } as any];
      const createdEmail = [{ id: 102, userId: 3, notification: { id: 201 } } as any];

      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers')
        .mockImplementationOnce(async () => createdInApp)
        .mockImplementationOnce(async () => createdEmail);

      const collectEmailSpy = jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      await (service as any).handleTransactionStatusUpdateNotifications(
        em as any,
        transaction,
        NotificationType.TRANSACTION_INDICATOR_EXECUTED, // syncType present
        NotificationType.TRANSACTION_EXECUTED, // emailType present
        new Map(),
        new Map(),
        deletionNotifications,
        inAppNotifications,
        inAppReceiverIds,
        emailNotifications,
        emailReceiverIds,
        affectedUsers,
        123,
      );

      // deletedReceiverIds.forEach updated deletionNotifications and affectedUsers
      expect((service as any).deleteExistingIndicators).toHaveBeenCalledWith(em as any, transaction);
      expect(deletionNotifications[1]).toEqual([10]);
      expect(affectedUsers.has(1)).toBe(true);
      expect(affectedUsers.get(1)!.transactionIds.has(123)).toBe(true);

      // new in-app receivers were added to inAppNotifications and inAppReceiverIds
      expect(inAppNotifications[2]).toBeDefined();
      expect(inAppNotifications[2].length).toBeGreaterThan(0);
      expect(inAppReceiverIds).toContain(101);

      // createNotificationWithReceivers called twice (sync + email) and collectEmailNotifications invoked for email receivers
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(collectEmailSpy).toHaveBeenCalledWith(createdEmail, [], emailNotifications, emailReceiverIds, expect.any(Map));
    });

    it('skips in-app and deletion steps when syncType is null (false branch)', async () => {
      const deleteIndicatorsSpy = jest.spyOn(service as any, 'deleteExistingIndicators').mockResolvedValue([]);
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers').mockResolvedValue([]);

      await (service as any).handleTransactionStatusUpdateNotifications(
        em as any,
        { transactionId: 'tx', mirrorNetwork: 'net' } as any,
        null,  // syncType=null → false branch at if(syncType)
        null,
        new Map(), new Map(),
        {}, {}, [], {}, [], new Map(), 123,
      );

      expect(deleteIndicatorsSpy).not.toHaveBeenCalled();
      expect(createSpy).not.toHaveBeenCalled();
    });

    it('uses pre-populated deletionNotifications / inAppNotifications entries (false branch of !x[userId])', async () => {
      const deletionNotifications: any = { 1: [5] }; // userId 1 pre-populated
      const inAppNotifications: any = {};
      const inAppReceiverIds: number[] = [];
      const affectedUsers = new Map<number, any>();

      jest.spyOn(service as any, 'deleteExistingIndicators').mockResolvedValue([
        { userId: 1, receiverId: 20 }, // userId 1 already in deletionNotifications → false branch at 771
      ]);
      jest.spyOn(service as any, 'createNotificationWithReceivers')
        .mockResolvedValueOnce([{ id: 101, userId: 2 }, { id: 102, userId: 2 }]); // two receivers for userId 2
      jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      await (service as any).handleTransactionStatusUpdateNotifications(
        em as any,
        { transactionId: 'tx', mirrorNetwork: 'net' } as any,
        NotificationType.TRANSACTION_INDICATOR_EXECUTED,
        null,
        new Map(), new Map(),
        deletionNotifications, inAppNotifications, inAppReceiverIds, {}, [], affectedUsers, 123,
      );

      expect(deletionNotifications[1]).toContain(20);
      // Second receiver for userId 2 hits false branch of if(!inAppNotifications[nr.userId])
      expect(inAppNotifications[2].length).toBe(2);
    });

    it('logs an error when internal call throws', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      jest.spyOn(service as any, 'deleteExistingIndicators').mockRejectedValue(new Error('boom'));

      await (service as any).handleTransactionStatusUpdateNotifications(
        em as any,
        { transactionId: 'tx', mirrorNetwork: 'n' } as any,
        NotificationType.TRANSACTION_INDICATOR_EXECUTED,
        null,
        new Map(),
        new Map(),
        {},
        {},
        [],
        {},
        [],
        new Map(),
        123,
      );

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error processing notifications for transaction 123:'),
        expect.any(Error),
      );

      consoleSpy.mockRestore();
    });
  });

  describe('handleUserRegisteredNotifications', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('returns early when no admin recipients (allReceiverIds.size === 0)', async () => {
      // make both preference calls return empty arrays -> early return
      jest
        .spyOn(service as any, 'filterReceiversByPreferenceForType')
        .mockResolvedValueOnce([]) // in-app
        .mockResolvedValueOnce([]); // email

      // ensure save is not called
      if ((em as any).save) (em as any).save.mockClear?.();

      const inAppNotifications: { [userId: number]: NotificationReceiver[] } = {};
      const emailNotifications: { [email: string]: Notification[] } = {};
      const inAppReceiverIds: number[] = [];
      const emailReceiverIds: number[] = [];

      await (service as any).handleUserRegisteredNotifications(
        em as any,
        77, // userId
        new Set([2, 3]),
        { foo: 'bar' },
        new Map(),
        inAppNotifications,
        emailNotifications,
        inAppReceiverIds,
        emailReceiverIds,
      );

      expect((em as any).save).not.toHaveBeenCalled();
      expect(Object.keys(inAppNotifications).length).toBe(0);
      expect(Object.keys(emailNotifications).length).toBe(0);
      expect(inAppReceiverIds).toEqual([]);
      expect(emailReceiverIds).toEqual([]);
    });

    it('creates notification and receivers and collects in-app + email notifications', async () => {
      // in-app recipients: [2], email recipients: [3]
      jest
        .spyOn(service as any, 'filterReceiversByPreferenceForType')
        .mockResolvedValueOnce([2]) // in-app
        .mockResolvedValueOnce([3]); // email

      // mock saved notification and receivers
      const savedNotification = { id: 200, type: NotificationType.USER_REGISTERED } as any;
      const savedReceivers = [
        { id: 10, userId: 2, notification: savedNotification } as any,
        { id: 11, userId: 3, notification: savedNotification } as any,
      ];

      const saveMock = jest.spyOn(em as any, 'save')
        .mockImplementationOnce(async () => savedNotification) // Notification.save
        .mockImplementationOnce(async () => savedReceivers); // NotificationReceiver.save

      const cache = new Map<number, any>();
      // provide email for user 3 so collectEmailNotifications will include it
      cache.set(3, { id: 3, email: 'user3@example.com' });

      const inAppNotifications: { [userId: number]: NotificationReceiver[] } = {};
      const emailNotifications: { [email: string]: Notification[] } = {};
      const inAppReceiverIds: number[] = [];
      const emailReceiverIds: number[] = [];

      await (service as any).handleUserRegisteredNotifications(
        em as any,
        77,
        new Set([2, 3]),
        { some: 'data' },
        cache,
        inAppNotifications,
        emailNotifications,
        inAppReceiverIds,
        emailReceiverIds,
      );

      // Save called for notification and receivers
      expect(saveMock).toHaveBeenCalledTimes(2);

      // In-app: user 2 should be present
      expect(inAppNotifications[2]).toBeDefined();
      expect(inAppNotifications[2].length).toBeGreaterThan(0);
      expect(inAppReceiverIds).toContain(10);

      // Email: there should be an entry for user3's email and it should contain the notification
      expect(emailNotifications['user3@example.com']).toBeDefined();
      expect(emailNotifications['user3@example.com'][0].id).toBe(savedNotification.id);
      expect(emailReceiverIds).toContain(11);
    });

    it('skips email receiver creation when DISABLE_NOTIFICATION_EMAILS=true', async () => {
      configService.get.mockReturnValue(true);

      const filterSpy = jest.spyOn(service as any, 'filterReceiversByPreferenceForType')
        .mockResolvedValueOnce([2]); // in-app only; email query is skipped

      const savedNotification = { id: 200, type: NotificationType.USER_REGISTERED } as any;
      const savedReceivers = [{ id: 10, userId: 2, notification: savedNotification } as any];
      jest.spyOn(em as any, 'save')
        .mockResolvedValueOnce(savedNotification)
        .mockResolvedValueOnce(savedReceivers);

      const emailNotifications: { [email: string]: Notification[] } = {};
      const emailReceiverIds: number[] = [];

      await (service as any).handleUserRegisteredNotifications(
        em as any,
        77,
        new Set([2, 3]),
        { foo: 'bar' },
        new Map(),
        {},
        emailNotifications,
        [],
        emailReceiverIds,
      );

      // filterReceiversByPreferenceForType only called once (in-app; email query skipped)
      expect(filterSpy).toHaveBeenCalledTimes(1);
      expect(Object.keys(emailNotifications).length).toBe(0);
      expect(emailReceiverIds).toEqual([]);
    });
  });

  describe('prepareEventContext', () => {
    beforeEach(() => jest.clearAllMocks());

    it('returns null for empty events', async () => {
      const res = await (service as any).prepareEventContext([], false);
      expect(res).toBeNull();
    });

    it('returns populated context for non-empty events', async () => {
      const events = [{ entityId: 1 } as any];

      // stub internal helpers to avoid DB work
      const txMap = new Map<number, any>();
      txMap.set(1, { id: 1 } as any);
      jest.spyOn(service as any, 'fetchTransactionsWithRelations').mockResolvedValueOnce(txMap);

      const ctx = await (service as any).prepareEventContext(events, false);

      expect(ctx).not.toBeNull();
      expect(ctx!.transactionIds).toEqual([1]);
      expect(ctx!.transactionMap).toBe(txMap);
      expect(ctx!.cache).toBeInstanceOf(Map);
      expect(ctx!.keyCache).toBeInstanceOf(Map);
      expect(ctx!.inAppReceiverIds).toEqual([]);
      expect(ctx!.emailReceiverIds).toEqual([]);
      expect(ctx!.affectedUsers).toBeInstanceOf(Map);
    });
  });

  describe('processTransactionStatusUpdateNotifications - soft-deleted transaction handling', () => {
    let transaction: any;

    beforeEach(() => {
      jest.clearAllMocks();

      transaction = {
        id: 42,
        transactionId: 'tx-42',
        mirrorNetwork: 'mirror',
        creatorKey: { userId: 11 },
        signers: [],
        observers: [],
        status: TransactionStatus.WAITING_FOR_EXECUTION,
        deletedAt: null,
      };

      // Common: fetchTransactionsWithRelations -> query builder returns the transaction
      em.qb.getMany.mockResolvedValueOnce([transaction]);

      // Common: ensure keysRequiredToSign returns an array
      (keysRequiredToSign as jest.Mock).mockResolvedValue([]);

      // Common default implementation used by createNotificationWithReceivers
      const cb = async (
        _entityManager: any,
        _notificationType: NotificationType,
        userIds: Set<number>,
        cache: Map<number, User>,
      ) => {
        for (const id of Array.from(userIds)) {
          cache.set(id, {
            id,
            email: `user${id}@example.com`,
            notificationPreferences: [
              { type: NotificationType.TRANSACTION_INDICATOR_EXECUTABLE, inApp: true, email: false },
              { type: NotificationType.TRANSACTION_READY_FOR_EXECUTION, inApp: false, email: true },
            ],
          } as any);
        }
        return Array.from(userIds);
      };
      jest.spyOn(service as any, 'filterReceiversByPreferenceForType').mockImplementation(cb as any);

      // Common: make emitEmailNotifications call onSuccess so sendEmailNotifications updates flags
      (emitEmailNotifications as jest.Mock).mockImplementation(async (_pub, _dtos, onSuccess, _onError) => {
        await onSuccess();
      });
    });

    it('processTransactionStatusUpdateNotifications skips missing transaction and still sends batch notifications', async () => {
      const ctx = {
        cache: new Map<number, any>(),
        keyCache: new Map<number, any>(),
        transactionMap: new Map(), // empty — no transaction found
        deletionNotifications: {},
        inAppNotifications: {},
        emailNotifications: {},
        inAppReceiverIds: [],
        emailReceiverIds: [],
        affectedUsers: new Map(),
      };

      const prepSpy = jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();
      const handlerSpy = jest
        .spyOn(service as any, 'handleTransactionStatusUpdateNotifications')
        .mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 999 } as any]);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('999'),
      );
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('not found'),
      );
      expect(handlerSpy).not.toHaveBeenCalled();

      consoleSpy.mockRestore();
      prepSpy.mockRestore();
      handlerSpy.mockRestore();
    });

    it('processTransactionStatusUpdateNotifications returns early when prepareEventContext is null', async () => {
      const prepSpy = jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(null);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 1 } as any]);

      expect(prepSpy).toHaveBeenCalledWith([{ entityId: 1 } as any], true);
      expect(emitNewNotifications).not.toHaveBeenCalled();
      expect(emitEmailNotifications).not.toHaveBeenCalled();
      expect(emitNotifyClients).not.toHaveBeenCalled();

      prepSpy.mockRestore();
    });

    it('processes deletions, creates in-app receivers and collects email receivers', async () => {
      // test-specific: observers and reviewers are loaded with their own finds after the transaction query,
      // then deleteExistingIndicators calls em.find again to look up existing notifications.
      em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);

      // test-specific: For in-app/email notification creation and receivers (saves inside transaction)
      em.save
        .mockResolvedValueOnce({ id: 300, type: NotificationType.TRANSACTION_INDICATOR_EXECUTABLE }) // save Notification for in-app
        .mockResolvedValueOnce([{ id: 301, userId: 11, notification: { id: 300 } }]) // receivers for in-app
        .mockResolvedValueOnce({ id: 400, type: NotificationType.TRANSACTION_READY_FOR_EXECUTION }) // save Notification for email
        .mockResolvedValueOnce([{ id: 401, userId: 11, notification: { id: 400 } }]); // receivers for email

      await service.processTransactionStatusUpdateNotifications([{ entityId: 42 } as any]);

      expect(emitNewNotifications).toHaveBeenCalled();
      expect(emitEmailNotifications).toHaveBeenCalled();
      expect(emitNotifyClients).toHaveBeenCalled();
    });

    it('logs and normalizes soft-deleted transaction status to CANCELED before processing', async () => {
      // make this transaction soft-deleted for this test
      transaction.deletedAt = new Date();

      // spy console.error
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      // stub heavy handler so we only assert normalization and types passed in
      const handlerSpy = jest
        .spyOn(service as any, 'handleTransactionStatusUpdateNotifications')
        .mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 42 } as any]);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Soft-deleted transaction 42 has unexpected status:')
      );
      expect(handlerSpy).toHaveBeenCalled();

      const callArgs = handlerSpy.mock.calls[0] as any[];
      const passedTransaction = callArgs[1] as Transaction;
      const passedSyncType = callArgs[2] as NotificationType | null;
      const passedEmailType = callArgs[3] as NotificationType | null;

      expect(passedTransaction.status).toBe(TransactionStatus.CANCELED);
      expect(passedSyncType).toBe(NotificationType.TRANSACTION_INDICATOR_CANCELLED);
      expect(passedEmailType).toBe(NotificationType.TRANSACTION_CANCELLED);

      consoleSpy.mockRestore();
      handlerSpy.mockRestore();
    });

    it('passes null emailType when DISABLE_NOTIFICATION_EMAILS=true', async () => {
      configService.get.mockReturnValue(true);

      const handlerSpy = jest
        .spyOn(service as any, 'handleTransactionStatusUpdateNotifications')
        .mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 42 } as any]);

      expect(handlerSpy).toHaveBeenCalled();
      const passedEmailType = handlerSpy.mock.calls[0][3] as NotificationType | null;
      expect(passedEmailType).toBeNull();

      handlerSpy.mockRestore();
    });
  });

  describe('handleSignerReminderNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('skips in-app block when syncType is null', async () => {
      jest.spyOn(service as any, 'getInAppNotificationType').mockReturnValue(null);
      jest.spyOn(service as any, 'getEmailNotificationType').mockReturnValue(null);
      const processNotifSpy = jest.spyOn(service as any, 'processNotificationType').mockResolvedValue({ newReceivers: [], updatedReceivers: [] });
      jest.spyOn(service as any, 'processReminderEmail').mockResolvedValue([]);
      jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      await (service as any).handleSignerReminderNotifications(
        em as any, {} as any, 1, new Set([1]), new Map(), false,
        {}, {}, [], {}, [],
      );

      // syncType=null → if(syncType) not entered
      expect(processNotifSpy).not.toHaveBeenCalled();
      expect((service as any).processReminderEmail).toHaveBeenCalled();
    });

    it('calls processNotificationType for emailType when isManual=true and emailType truthy (true branch of if(emailType))', async () => {
      const emailType = NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES;
      jest.spyOn(service as any, 'getInAppNotificationType').mockReturnValue(null);
      jest.spyOn(service as any, 'getEmailNotificationType').mockReturnValue(emailType);
      const processSpy = jest.spyOn(service as any, 'processNotificationType').mockResolvedValue({ newReceivers: [], updatedReceivers: [] });
      jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      await (service as any).handleSignerReminderNotifications(
        em as any, {} as any, 1, new Set([1]), new Map(), true,
        {}, {}, [], {}, [],
      );

      expect(processSpy).toHaveBeenCalledWith(em as any, 1, emailType, expect.any(Set), expect.any(Map));
    });

    it('skips email processNotificationType when isManual=true but emailType is null (false branch of if(emailType))', async () => {
      jest.spyOn(service as any, 'getInAppNotificationType').mockReturnValue(null);
      jest.spyOn(service as any, 'getEmailNotificationType').mockReturnValue(null);
      const processSpy = jest.spyOn(service as any, 'processNotificationType').mockResolvedValue({ newReceivers: [], updatedReceivers: [] });

      await (service as any).handleSignerReminderNotifications(
        em as any, {} as any, 1, new Set([1]), new Map(), true,
        {}, {}, [], {}, [],
      );

      expect(processSpy).not.toHaveBeenCalled();
    });

    it('appends to existing deletionNotifications entry for updated receivers (false branch of !x[userId])', async () => {
      jest.spyOn(service as any, 'getInAppNotificationType').mockReturnValue(NotificationType.TRANSACTION_INDICATOR_SIGN);
      jest.spyOn(service as any, 'getEmailNotificationType').mockReturnValue(null);
      const updatedReceiver = { id: 700, userId: 10 } as any;
      jest.spyOn(service as any, 'processNotificationType').mockResolvedValue({
        newReceivers: [],
        updatedReceivers: [updatedReceiver],
      });
      jest.spyOn(service as any, 'collectInAppNotifications').mockImplementation(() => {});
      jest.spyOn(service as any, 'processReminderEmail').mockResolvedValue([]);
      jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      const deletionNotifications: any = { 10: [5] }; // userId 10 pre-populated

      await (service as any).handleSignerReminderNotifications(
        em as any, {} as any, 1, new Set([10]), new Map(), false,
        deletionNotifications, {}, [], {}, [],
      );

      // false branch: deletionNotifications[10] already exists, so 700 is pushed onto it
      expect(deletionNotifications[10]).toEqual([5, 700]);
    });

    it('skips email type creation when DISABLE_NOTIFICATION_EMAILS=true and isManual=true', async () => {
      configService.get.mockReturnValue(true);
      jest.spyOn(service as any, 'getEmailNotificationType').mockReturnValue(NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES);
      const processSpy = jest.spyOn(service as any, 'processNotificationType').mockResolvedValue({ newReceivers: [], updatedReceivers: [] });

      await (service as any).handleSignerReminderNotifications(
        em as any, {} as any, 1, new Set([1]), new Map(), true,
        {}, {}, [], {}, [],
      );

      expect(processSpy).not.toHaveBeenCalled();
    });

    it('skips processReminderEmail when DISABLE_NOTIFICATION_EMAILS=true and isManual=false', async () => {
      configService.get.mockReturnValue(true);
      jest.spyOn(service as any, 'getInAppNotificationType').mockReturnValue(null);
      const reminderSpy = jest.spyOn(service as any, 'processReminderEmail').mockResolvedValue([]);

      await (service as any).handleSignerReminderNotifications(
        em as any, {} as any, 1, new Set([1]), new Map(), false,
        {}, {}, [], {}, [],
      );

      expect(reminderSpy).not.toHaveBeenCalled();
    });
  });

  describe('processTransactionUpdateNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('processTransactionUpdateNotifications returns early when prepareEventContext is null', async () => {
      const prepSpy = jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(null);

      await service.processTransactionUpdateNotifications([{ entityId: 1 } as any]);

      expect(prepSpy).toHaveBeenCalledWith([{ entityId: 1 } as any]);
      expect(emitNewNotifications).not.toHaveBeenCalled();
      expect(emitEmailNotifications).not.toHaveBeenCalled();
      expect(emitNotifyClients).not.toHaveBeenCalled();

      prepSpy.mockRestore();
    });

    it('processTransactionUpdateNotifications notifies affected users when sync type present', async () => {
      const transaction: any = {
        id: 7,
        creatorKey: { userId: 1 },
        signers: [],
        observers: [],
        status: TransactionStatus.EXECUTED,
      };

      em.qb.getMany.mockResolvedValueOnce([transaction]);
      em.query.mockResolvedValueOnce([]);
      (service as any).getTransactionParticipants = jest.fn().mockResolvedValue({
        creatorId: 1,
        observerUserIds: [],
        reviewerUserIds: [],
        requiredUserIds: [2],
        participants: [1, 2],
      });
      (service as any).getNotificationReceiverIds = jest.fn().mockResolvedValue([2]);

      await service.processTransactionUpdateNotifications([{ entityId: 7 } as any]);

      expect(emitNotifyClients).toHaveBeenCalled();
    });

    it('pings the creator, observers, every reviewer and the signers for a transaction in review', async () => {
      const transaction: any = {
        id: 8,
        creatorKey: { userId: 1 },
        observers: [],
        status: TransactionStatus.READY_FOR_REVIEW,
      };

      em.qb.getMany.mockResolvedValueOnce([transaction]);
      (service as any).getTransactionParticipants = jest.fn().mockResolvedValue({
        creatorId: 1,
        observerUserIds: [5],
        reviewerUserIds: [2, 3],
        requiredUserIds: [9],
        participants: [1, 5, 2, 3, 9],
      });
      // Only the reviewers who still have something to do
      (service as any).getNotificationReceiverIds = jest.fn().mockResolvedValue([3]);

      await service.processTransactionUpdateNotifications([{ entityId: 8 } as any]);

      const pinged = (emitNotifyClients as jest.Mock).mock.calls[0][1].map((d: any) => d.userId);
      expect([...pinged].sort()).toEqual([1, 2, 3, 5, 9]);
    });

    it.each([
      TransactionStatus.WAITING_FOR_SIGNATURES,
      TransactionStatus.WAITING_FOR_EXECUTION,
      TransactionStatus.EXECUTED,
    ])('pings only the receivers for a transaction in %s', async status => {
      const transaction: any = { id: 8, creatorKey: { userId: 1 }, observers: [], status };

      em.qb.getMany.mockResolvedValueOnce([transaction]);
      (service as any).getTransactionParticipants = jest.fn().mockResolvedValue({
        creatorId: 1,
        observerUserIds: [5],
        reviewerUserIds: [2, 3],
        requiredUserIds: [9],
        participants: [1, 5, 2, 3, 9],
      });
      (service as any).getNotificationReceiverIds = jest.fn().mockResolvedValue([9]);

      await service.processTransactionUpdateNotifications([{ entityId: 8 } as any]);

      const pinged = (emitNotifyClients as jest.Mock).mock.calls[0][1].map((d: any) => d.userId);
      expect(pinged).toEqual([9]);
    });

    it('skips processing when transaction not found in map (continue at line 1098)', async () => {
      const ctx = {
        cache: new Map(),
        keyCache: new Map(),
        transactionMap: new Map(), // empty — entityId 999 will not be found,
        deletionNotifications: {},
        inAppNotifications: {},
        emailNotifications: {},
        inAppReceiverIds: [],
        emailReceiverIds: [],
        affectedUsers: new Map(),
      };
      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      const getReceiverSpy = jest.spyOn(service as any, 'getNotificationReceiverIds').mockResolvedValue([]);

      await service.processTransactionUpdateNotifications([{ entityId: 999 } as any]);

      expect(getReceiverSpy).not.toHaveBeenCalled();
    });

    it('skips notify-clients call when syncType is null for transaction (false branch at if(syncType))', async () => {
      const transaction: any = { id: 7, status: 9999 as any }; // unknown status → null syncType
      const ctx = {
        cache: new Map(),
        keyCache: new Map(),
        transactionMap: new Map([[7, transaction]]),
        deletionNotifications: {},
        inAppNotifications: {},
        emailNotifications: {},
        inAppReceiverIds: [],
        emailReceiverIds: [],
        affectedUsers: new Map(),
      };
      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      const getReceiverSpy = jest.spyOn(service as any, 'getNotificationReceiverIds').mockResolvedValue([]);

      await service.processTransactionUpdateNotifications([{ entityId: 7 } as any]);

      // syncType is null for unmapped status → if(syncType) false → no receiver lookup
      expect(getReceiverSpy).not.toHaveBeenCalled();
    });

    describe('signer sync', () => {
      const makeCtx = (transaction: any) => ({
        cache: new Map<number, any>(
          [2, 3, 9].map(id => [id, { id, email: `user${id}@example.com` }]),
        ),
        keyCache: new Map(),
        transactionMap: new Map([[transaction.id, transaction]]),
        deletionNotifications: {} as any,
        inAppNotifications: {} as any,
        emailNotifications: {} as any,
        inAppReceiverIds: [] as number[],
        emailReceiverIds: [] as number[],
        affectedUsers: new Map(),
      });

      const makeTx = (status: TransactionStatus) =>
        ({ id: 7, status, transactionId: '0.0.2@1', mirrorNetwork: 'testnet' }) as any;

      const setup = (opts: {
        status: TransactionStatus;
        required: number[];
        target: number[];
        existing: any[];
      }) => {
        const transaction = makeTx(opts.status);
        const ctx = makeCtx(transaction);
        jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
        jest.spyOn(service as any, 'getTransactionParticipants').mockResolvedValue({
          creatorId: 1,
          observerUserIds: [],
          reviewerUserIds: [],
          requiredUserIds: opts.required,
          participants: [1, ...opts.required],
        });
        jest.spyOn(service as any, 'getNotificationReceiverIds').mockResolvedValue(opts.target);
        em.find.mockResolvedValue(opts.existing);
        jest.spyOn(service as any, 'filterReceiversByPreferenceForType').mockImplementation(
          async (...args: any[]) => [...(args[2] as Set<number>)],
        );
        jest
          .spyOn(service as any, 'createNotificationReceivers')
          .mockImplementation(async (...args: any[]) =>
            (args[2] as number[]).map(userId => ({ id: 100 + userId, userId, notification: args[1] })),
          );
        em.save.mockImplementation(async (_e: any, data: any) => ({ id: 500, ...data }));
        return { ctx, transaction };
      };

      const indicatorOf = (receivers: any[]) => ({
        id: 10,
        type: NotificationType.TRANSACTION_INDICATOR_SIGN,
        notificationReceivers: receivers,
      });
      const emailOf = (receivers: any[]) => ({
        id: 11,
        type: NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES,
        notificationReceivers: receivers,
      });

      it('notifies a newly required signer (in-app and email) and leaves existing signers alone', async () => {
        const { ctx } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2, 3],
          target: [2, 3],
          existing: [
            indicatorOf([{ id: 1, userId: 2, isRead: true }]),
            emailOf([{ id: 2, userId: 2 }]),
          ],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        // user 3 is new: indicator receiver on the existing indicator + a new email notification
        expect((service as any).createNotificationReceivers).toHaveBeenCalledTimes(2);
        expect((service as any).createNotificationReceivers).toHaveBeenCalledWith(
          em,
          expect.objectContaining({ id: 10 }),
          [3],
        );
        expect(em.save).toHaveBeenCalledWith(
          Notification,
          expect.objectContaining({
            type: NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES,
            entityId: 7,
          }),
        );
        expect(Object.keys(ctx.inAppNotifications)).toEqual(['3']);
        expect(em.delete).not.toHaveBeenCalled();
      });

      it('locks the transaction row before reading who is already notified', async () => {
        setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2, 3],
          target: [2, 3],
          existing: [indicatorOf([{ id: 1, userId: 2 }])],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect(em.findOne).toHaveBeenCalledWith(
          Transaction,
          expect.objectContaining({
            where: { id: 7 },
            lock: { mode: 'for_no_key_update' },
          }),
        );
        const lockedAt = em.findOne.mock.invocationCallOrder[0];
        const readAt = em.find.mock.invocationCallOrder[0];
        expect(lockedAt).toBeLessThan(readAt);
      });

      it('still notifies in-app but sends no email when DISABLE_NOTIFICATION_EMAILS is set', async () => {
        configService.get.mockReturnValue(true);
        const { ctx } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2, 3],
          target: [2, 3],
          existing: [indicatorOf([{ id: 1, userId: 2, isRead: true }])],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect((service as any).createNotificationReceivers).toHaveBeenCalledTimes(1);
        expect((service as any).createNotificationReceivers).toHaveBeenCalledWith(
          em,
          expect.objectContaining({ id: 10 }),
          [3],
        );
        expect(em.save).not.toHaveBeenCalledWith(
          Notification,
          expect.objectContaining({ type: NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES }),
        );
        expect(Object.keys(ctx.inAppNotifications)).toEqual(['3']);
        expect(ctx.emailNotifications).toEqual({});
      });

      it('removes the indicator for a signer who is no longer required, without touching others', async () => {
        const { ctx } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2],
          target: [2],
          existing: [
            indicatorOf([
              { id: 1, userId: 2 },
              { id: 5, userId: 9 },
            ]),
          ],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect(em.delete).toHaveBeenCalledWith(NotificationReceiver, { id: In([5]) });
        expect(ctx.deletionNotifications).toEqual({ 9: [5] });
        expect((service as any).createNotificationReceivers).not.toHaveBeenCalled();
        expect(emitDeleteNotifications).toHaveBeenCalled();
      });

      it('appends to existing per-user collections when several transactions affect the same user', async () => {
        const { ctx } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [3],
          target: [3],
          existing: [indicatorOf([{ id: 5, userId: 9 }])],
        });
        ctx.deletionNotifications[9] = [1];
        ctx.inAppNotifications[3] = [{ id: 99 } as any];

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect(ctx.deletionNotifications[9]).toEqual([1, 5]);
        expect(ctx.inAppNotifications[3]).toHaveLength(2);
      });

      it('keeps the indicator of a user who is no longer required but is still a participant', async () => {
        // ready for execution: the target also contains creator/observers/reviewers
        setup({
          status: TransactionStatus.WAITING_FOR_EXECUTION,
          required: [2],
          target: [1, 2],
          existing: [
            {
              id: 10,
              type: NotificationType.TRANSACTION_INDICATOR_EXECUTABLE,
              notificationReceivers: [
                { id: 1, userId: 1 },
                { id: 2, userId: 2 },
              ],
            },
          ],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect(em.delete).not.toHaveBeenCalled();
      });

      it('does nothing extra when the signers are unchanged', async () => {
        setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2],
          target: [2],
          existing: [
            indicatorOf([{ id: 1, userId: 2 }]),
            emailOf([{ id: 2, userId: 2 }]),
          ],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect(em.delete).not.toHaveBeenCalled();
        expect((service as any).createNotificationReceivers).not.toHaveBeenCalled();
        expect(em.save).not.toHaveBeenCalled();
      });

      it('does not re-notify an email-only user who has an email receiver but no indicator', async () => {
        setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2],
          target: [2],
          existing: [indicatorOf([]), emailOf([{ id: 2, userId: 2 }])],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect((service as any).createNotificationReceivers).not.toHaveBeenCalled();
      });

      it('creates no notification rows for a new signer whose preferences exclude every channel', async () => {
        setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [3],
          target: [3],
          existing: [indicatorOf([])],
        });
        (service as any).filterReceiversByPreferenceForType.mockResolvedValue([]);

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        expect(em.save).not.toHaveBeenCalled();
        expect((service as any).createNotificationReceivers).not.toHaveBeenCalled();
      });

      it('creates the indicator notification when none exists yet and skips email when there is no email type', async () => {
        const { ctx, transaction } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [3],
          target: [3],
          existing: [],
        });

        await (service as any).syncSignerNotifications(
          em,
          transaction,
          NotificationType.TRANSACTION_INDICATOR_SIGN,
          null,
          {
            creatorId: 1,
            observerUserIds: [],
            reviewerUserIds: [],
            requiredUserIds: [3],
            participants: [1, 3],
          },
          ctx.cache,
          ctx.keyCache,
          ctx.deletionNotifications,
          ctx.inAppNotifications,
          ctx.inAppReceiverIds,
          ctx.emailNotifications,
          ctx.emailReceiverIds,
          ctx.affectedUsers,
        );

        expect(em.find).toHaveBeenCalledWith(
          Notification,
          expect.objectContaining({
            where: expect.objectContaining({ type: In([NotificationType.TRANSACTION_INDICATOR_SIGN]) }),
          }),
        );
        expect(em.save).toHaveBeenCalledTimes(1);
        expect(em.save).toHaveBeenCalledWith(
          Notification,
          expect.objectContaining({ type: NotificationType.TRANSACTION_INDICATOR_SIGN, entityId: 7 }),
        );
        expect(Object.keys(ctx.inAppNotifications)).toEqual(['3']);
        expect(ctx.emailNotifications).toEqual({});
      });

      it('computes the participants once per transaction and shares them with the ping and the sync', async () => {
        const { transaction } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2],
          target: [2],
          existing: [indicatorOf([{ id: 1, userId: 2 }])],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        const participantsSpy = (service as any).getTransactionParticipants as jest.Mock;
        expect(participantsSpy).toHaveBeenCalledTimes(1);
        const participants = await participantsSpy.mock.results[0].value;

        // the ping lookup and the sync both receive the same participants object
        const receiverIdsSpy = (service as any).getNotificationReceiverIds as jest.Mock;
        expect(receiverIdsSpy).toHaveBeenCalledTimes(2);
        for (const call of receiverIdsSpy.mock.calls) {
          expect(call[0]).toBeDefined();
          expect(call[1]).toBe(transaction);
          expect(call[4]).toBe(participants);
        }
      });

      it('does not sync signers for an update that does not carry the signersChanged flag', async () => {
        const { ctx } = setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [2, 3],
          target: [2, 3],
          existing: [indicatorOf([{ id: 1, userId: 2 }])],
        });

        // e.g. a signature upload that leaves the transaction waiting
        await service.processTransactionUpdateNotifications([{ entityId: 7 } as any]);

        expect(em.transaction).not.toHaveBeenCalled();
        expect(em.find).not.toHaveBeenCalled();
        expect((service as any).createNotificationReceivers).not.toHaveBeenCalled();
        // the websocket ping still goes to the required signers
        expect(emitNotifyClients).toHaveBeenCalled();
        expect(ctx.deletionNotifications).toEqual({});
      });

      it('does not sync signers for statuses that are not signable', async () => {
        setup({
          status: TransactionStatus.EXECUTED,
          required: [3],
          target: [3],
          existing: [],
        });

        await service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]);

        // the ping still computes the participants once, but the signer sync does not run
        expect((service as any).getTransactionParticipants).toHaveBeenCalledTimes(1);
        expect(em.transaction).not.toHaveBeenCalled();
        expect(em.find).not.toHaveBeenCalled();
      });

      it('logs and continues when the sync fails', async () => {
        setup({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          required: [3],
          target: [3],
          existing: [],
        });
        em.find.mockRejectedValue(new Error('db down'));
        const errSpy = jest.spyOn(console, 'error').mockImplementation();

        await expect(
          service.processTransactionUpdateNotifications([{ entityId: 7, additionalData: { signersChanged: true } } as any]),
        ).resolves.toBeUndefined();

        expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('7'), expect.any(Error));
        expect(emitNotifyClients).toHaveBeenCalled();
        errSpy.mockRestore();
      });
    });
  });

  describe('RemindSigners and RemindSignersManual', () => {
    beforeEach(() => jest.clearAllMocks());

    it('remindSigners delegates to processSignerReminders with isManual = false and returns result', async () => {
      const events = [{ entityId: 8 } as any];
      const expected = { result: 'auto' };
      const spy = jest
        .spyOn(service as any, 'processSignerReminders')
        .mockResolvedValue(expected);

      const res = await service.remindSigners(events);

      expect(spy).toHaveBeenCalledWith(events, false);
      expect(res).toBe(expected);

      spy.mockRestore();
    });

    it('remindSignersManual delegates to processSignerReminders with isManual = true and returns result', async () => {
      const events = [{ entityId: 9 } as any];
      const expected = { result: 'manual' };
      const spy = jest
        .spyOn(service as any, 'processSignerReminders')
        .mockResolvedValue(expected);

      const res = await service.remindSignersManual(events);

      expect(spy).toHaveBeenCalledWith(events, true);
      expect(res).toBe(expected);

      spy.mockRestore();
    });

    it('processSignerReminders skips missing transaction and logs warning', async () => {
      const ctx = {
        cache: new Map<number, any>(),
        keyCache: new Map<number, any>(),
        transactionMap: new Map(), // empty — no transaction found
        deletionNotifications: {},
        inAppNotifications: {},
        emailNotifications: {},
        inAppReceiverIds: [],
        emailReceiverIds: [],
      };

      const prepSpy = jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation();

      await (service as any).processSignerReminders([{ entityId: 777 } as any], false);

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('777'),
      );
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('not found'),
      );
      expect(keysRequiredToSign).not.toHaveBeenCalled();

      consoleSpy.mockRestore();
      prepSpy.mockRestore();
    });

    it('processSignerReminders returns early when prepareEventContext is null', async () => {
      const prepSpy = jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(null);

      await (service as any).processSignerReminders([{ entityId: 1 } as any]);

      expect(prepSpy).toHaveBeenCalledWith([{ entityId: 1 } as any]);
      expect(emitNewNotifications).not.toHaveBeenCalled();
      expect(emitEmailNotifications).not.toHaveBeenCalled();
      expect(emitNotifyClients).not.toHaveBeenCalled();

      prepSpy.mockRestore();
    });

    it('processSignerReminders handles automatic and manual flows', async () => {
      const transaction: any = {
        id: 8,
        creatorKey: { userId: 1 },
        signers: [],
        observers: [],
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        validStart: 0,
        transactionId: 'tx8',
        mirrorNetwork: 'mirror',
      };

      // fetchTransactionsWithRelations -> returns the transaction
      em.qb.getMany.mockResolvedValue([transaction]);

      // keysRequiredToSign for processSignerReminders
      (keysRequiredToSign as jest.Mock).mockResolvedValue([{ userId: 10, user: { id: 10 } }]);
      // For manual path: processNotificationType invoked; mock to return empty arrays
      (service as any).processNotificationType = jest.fn().mockResolvedValue({ newReceivers: [], updatedReceivers: [] });
      // For automatic path: processReminderEmail invoked; mock to return []
      (service as any).processReminderEmail = jest.fn().mockResolvedValue([]);

      // automatic
      await (service as any).processSignerReminders([{ entityId: 8 } as any], false);
      // manual
      await (service as any).processSignerReminders([{ entityId: 8 } as any], true);

      expect((service as any).processReminderEmail).toHaveBeenCalled();
      expect((service as any).processNotificationType).toHaveBeenCalled();
      expect(keysRequiredToSign).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        { cache: expect.any(Map), excludeAlreadySigned: true },
      );
    });

    it('processSignerReminders manual path processes updated receivers from processNotificationType', async () => {
      const transaction: any = {
        id: 8,
        creatorKey: { userId: 1 },
        signers: [],
        observers: [],
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        validStart: 0,
        transactionId: 'tx8',
        mirrorNetwork: 'mirror',
      };

      // fetchTransactionsWithRelations -> returns the transaction
      em.qb.getMany.mockResolvedValue([transaction]);

      // keysRequiredToSign returns a signer id
      (keysRequiredToSign as jest.Mock).mockResolvedValue([{ userId: 10, user: { id: 10 } }]);

      // Prepare an updated receiver to be returned by processNotificationType
      const updatedReceiver = { id: 700, userId: 10, notification: { id: 201 } } as any;

      // For manual path: processNotificationType returns the updated receiver
      (service as any).processNotificationType = jest.fn()
        .mockResolvedValueOnce({
          newReceivers: [],
          updatedReceivers: [updatedReceiver],
        })
        .mockResolvedValueOnce({
          newReceivers: [],
          updatedReceivers: [],
        });

      // For automatic path ensure reminder email won't interfere
      (service as any).processReminderEmail = jest.fn().mockResolvedValue([]);

      // Spy on collectInAppNotifications to verify it receives the updated receiver
      const collectSpy = jest.spyOn(service as any, 'collectInAppNotifications').mockImplementation(() => {});

      // Invoke manual flow
      await (service as any).processSignerReminders([{ entityId: 8 } as any], true);

      expect((service as any).processNotificationType).toHaveBeenCalled();
      expect(collectSpy).toHaveBeenCalledWith(
        expect.any(Array), // newReceivers
        expect.arrayContaining([expect.objectContaining({ id: 700, userId: 10 })]), // updatedReceivers contains our receiver
        expect.any(Object), // inAppNotifications
        expect.any(Array), // inAppReceiverIds
      );
      expect(keysRequiredToSign).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        { cache: expect.any(Map), excludeAlreadySigned: true },
      );

      collectSpy.mockRestore();
    });

    it('processSignerReminders skips when no signer keys are required (userIds.size === 0)', async () => {
      const transaction: any = { id: 8 };
      const ctx = {
        cache: new Map<number, any>(),
        keyCache: new Map<number, any>(),
        transactionMap: new Map([[8, transaction]]),
        deletionNotifications: {},
        inAppNotifications: {},
        emailNotifications: {},
        inAppReceiverIds: [],
        emailReceiverIds: [],
      };

      const prepSpy = jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      (keysRequiredToSign as jest.Mock).mockResolvedValue([]); // no keys -> userIds.size === 0

      const reminderSpy = jest.spyOn(service as any, 'processReminderEmail').mockResolvedValue([]);
      const notifyTypeSpy = jest.spyOn(service as any, 'processNotificationType').mockResolvedValue({ newReceivers: [], updatedReceivers: [] });

      await (service as any).processSignerReminders([{ entityId: 8 } as any], false);

      expect(prepSpy).toHaveBeenCalled();
      expect(keysRequiredToSign).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        { cache: expect.any(Map), excludeAlreadySigned: true },
      );
      expect(reminderSpy).not.toHaveBeenCalled();
      expect(notifyTypeSpy).not.toHaveBeenCalled();

      prepSpy.mockRestore();
    });
  });

  describe('processUserRegisteredNotifications', () => {
    beforeEach(() => jest.clearAllMocks());

    it('handles missing user and admin notification flow', async () => {
      const evt: any = { entityId: 99, additionalData: { foo: 'bar' } };

      // missing user
      em.findOne.mockResolvedValueOnce(null);
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      await service.processUserRegisteredNotifications(evt);
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();

      // admins present and preferences vary
      const admin1 = { id: 1, admin: true, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, inApp: true }], email: 'a@example.com' } as any;
      const admin2 = { id: 2, admin: true, notificationPreferences: [{ type: NotificationType.USER_REGISTERED, inApp: false }], email: 'b@example.com' } as any;

      em.findOne.mockResolvedValueOnce({ id: 99 }); // registered user
      em.find.mockResolvedValueOnce([admin1, admin2]); // admin users (with relation)

      em.save
        .mockResolvedValueOnce({ id: 500 }) // notification
        .mockResolvedValueOnce([
          { id: 501, userId: 1, notification: { id: 500 } },
          { id: 502, userId: 2, notification: { id: 500 } },
        ]); // receivers

      // filterReceiversByPreferenceForType returns in-app then email
      jest.spyOn(service as any, 'filterReceiversByPreferenceForType')
        .mockResolvedValueOnce([1]) // in-app
        .mockResolvedValueOnce([2]); // email

      (emitEmailNotifications as jest.Mock).mockImplementation(async (_pub, _dtos, onSuccess, _onError) => {
        await onSuccess();
      });

      await service.processUserRegisteredNotifications(evt);

      expect(em.find).toHaveBeenCalledWith(User, {
        where: { admin: true },
        relations: { notificationPreferences: true },
      });
      expect(emitNewNotifications).toHaveBeenCalled();
      expect(emitEmailNotifications).toHaveBeenCalled();
    });

    it('returns early when no admin recipients (allReceiverIds.size === 0)', async () => {
      const evt: any = { entityId: 100, additionalData: {} };

      // registered user exists
      em.findOne.mockResolvedValueOnce({ id: 100 });

      // no admin users returned
      em.find.mockResolvedValueOnce([]);

      const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      await service.processUserRegisteredNotifications(evt);

      expect(consoleSpy).toHaveBeenCalledWith('No admin users found to notify');

      consoleSpy.mockRestore();
    });
  });

  describe('reviewer rejection notifications', () => {
    const makeTx = (overrides: any = {}) =>
      ({
        id: 10,
        transactionId: '0.0.1@1',
        mirrorNetwork: 'testnet',
        creatorKey: { userId: 1 },
        status: TransactionStatus.READY_FOR_REVIEW,
        // 2 rejected; 3 has not acted yet; 4 already accepted
        reviewerLists: [
          { members: [{ userId: 2, actionedAt: new Date() }, { userId: 3, actionedAt: null }] },
          { members: [{ userId: 3, actionedAt: null }, { userId: 4, actionedAt: new Date() }] },
        ],
        ...overrides,
      }) as any;

    const run = async (
      tx: any,
      rejectedByUserId: number | undefined,
      filter: { inApp?: number[]; email?: number[] } = {},
      emailsDisabled = false,
    ) => {
      const filterSpy = jest
        .spyOn(service as any, 'filterReceiversByPreferenceForType')
        .mockImplementation(async (...args: any[]) => {
          const ids = args[2] as Set<number>;
          return args[4] === 'email' ? (filter.email ?? [...ids]) : (filter.inApp ?? [...ids]);
        });
      let nextNotificationId = 100;
      em.save.mockImplementation(async (entity: any, value: any) =>
        entity === Notification ? { ...value, id: nextNotificationId++ } : value,
      );
      const inApp: any = {};
      const email: any = {};
      const inAppIds: number[] = [];
      const emailIds: number[] = [];
      const cache = new Map<number, User>([[1, { id: 1, email: 'creator@x.com' } as any]]);

      await (service as any).handleReviewerRejectionNotifications(
        em,
        tx,
        rejectedByUserId,
        emailsDisabled,
        cache,
        inApp,
        inAppIds,
        email,
        emailIds,
      );
      return { filterSpy, inApp, email };
    };

    it('notifies the creator and the other reviewers in-app, excluding the rejecter and duplicates', async () => {
      const { filterSpy } = await run(makeTx(), 2);

      const inAppCall = filterSpy.mock.calls.find(c => c[4] === 'inApp')!;
      expect(inAppCall[1]).toBe(NotificationType.TRANSACTION_INDICATOR_REJECTED);
      expect([...(inAppCall[2] as Set<number>)].sort()).toEqual([1, 3, 4]);
    });

    it('still notifies the creator when the reviewer lists or their members are missing', async () => {
      const noLists = await run(makeTx({ reviewerLists: undefined }), 2);
      const noMembers = await run(makeTx({ reviewerLists: [{}] }), 2);

      for (const { filterSpy } of [noLists, noMembers]) {
        const inAppCall = filterSpy.mock.calls.filter(c => c[4] === 'inApp').pop()!;
        expect([...(inAppCall[2] as Set<number>)]).toEqual([1]);
      }
    });

    it('does not notify required signers', async () => {
      const tx = makeTx({ requiredUserIds: [9], observers: [{ userId: 8 }] });
      const { filterSpy } = await run(tx, 2);
      const ids = [...(filterSpy.mock.calls.find(c => c[4] === 'inApp')![2] as Set<number>)];
      expect(ids).not.toContain(9);
      expect(ids).not.toContain(8);
    });

    it('creates the indicator notification and one receiver per filtered recipient', async () => {
      const { inApp } = await run(makeTx(), 2, { inApp: [1, 3] });

      expect(em.save).toHaveBeenCalledWith(
        Notification,
        expect.objectContaining({
          type: NotificationType.TRANSACTION_INDICATOR_REJECTED,
          entityId: 10,
          additionalData: expect.objectContaining({ network: 'testnet' }),
        }),
      );
      expect(Object.keys(inApp).map(Number).sort()).toEqual([1, 3]);
    });

    it('marks only the reviewers who still have a review to do as review-pending', async () => {
      await run(makeTx(), 2);

      const receivers = em.save.mock.calls
        .filter(c => c[0] === NotificationReceiver)
        .flatMap(c => c[1] as any[])
        .filter(r => r.notification.type === NotificationType.TRANSACTION_INDICATOR_REJECTED);
      const usersWhere = (pending: boolean) =>
        receivers
          .filter(r => (r.notification.additionalData.reviewPending === true) === pending)
          .map(r => r.userId)
          .sort();

      expect(usersWhere(true)).toEqual([3]);
      // The creator and the reviewer who already accepted
      expect(usersWhere(false)).toEqual([1, 4]);
    });

    it('marks nobody review-pending once the transaction has left review', async () => {
      // A queued rejection can be consumed after another reviewer's accept moved it on
      await run(makeTx({ status: TransactionStatus.WAITING_FOR_SIGNATURES }), 2);

      const receivers = em.save.mock.calls
        .filter(c => c[0] === NotificationReceiver)
        .flatMap(c => c[1] as any[])
        .filter(r => r.notification.type === NotificationType.TRANSACTION_INDICATOR_REJECTED);

      expect(receivers.map(r => r.userId).sort()).toEqual([1, 3, 4]);
      expect(receivers.every(r => r.notification.additionalData.reviewPending !== true)).toBe(true);
    });

    it('applies in-app and email preferences independently', async () => {
      const { inApp, email } = await run(makeTx(), 2, { inApp: [3], email: [1] });

      expect(Object.keys(inApp).map(Number)).toEqual([3]);
      expect(Object.keys(email)).toEqual(['creator@x.com']);
      expect(email['creator@x.com'][0].type).toBe(NotificationType.TRANSACTION_REVIEWER_REJECTION);
    });

    it('emails only the creator', async () => {
      const { filterSpy } = await run(makeTx(), 2);
      const emailCall = filterSpy.mock.calls.find(c => c[4] === 'email')!;
      expect(emailCall[1]).toBe(NotificationType.TRANSACTION_REVIEWER_REJECTION);
      expect([...(emailCall[2] as Set<number>)]).toEqual([1]);
    });

    it('skips the email when emails are disabled', async () => {
      const { filterSpy, email } = await run(makeTx(), 2, {}, true);
      expect(filterSpy.mock.calls.some(c => c[4] === 'email')).toBe(false);
      expect(email).toEqual({});
    });

    it('does not notify the creator when they are the one who rejected', async () => {
      const { filterSpy, email } = await run(makeTx(), 1);
      const inAppIds = [...(filterSpy.mock.calls.find(c => c[4] === 'inApp')![2] as Set<number>)];
      expect(inAppIds).not.toContain(1);
      expect(filterSpy.mock.calls.some(c => c[4] === 'email')).toBe(false);
      expect(email).toEqual({});
    });

    it('creates no notification when every recipient opted out', async () => {
      const { inApp, email } = await run(makeTx(), 2, { inApp: [], email: [] });
      expect(em.save).not.toHaveBeenCalled();
      expect(inApp).toEqual({});
      expect(email).toEqual({});
    });

    describe('via processTransactionUpdateNotifications', () => {
      const setup = (txs: any[]) => {
        const ctx: any = {
          cache: new Map(),
          keyCache: new Map(),
          transactionMap: new Map(txs.map(t => [t.id, t])),
          deletionNotifications: {},
          inAppNotifications: {},
          emailNotifications: {},
          inAppReceiverIds: [],
          emailReceiverIds: [],
          affectedUsers: new Map(),
        };
        jest.spyOn(service as any, 'prepareEventContext').mockResolvedValueOnce(ctx);
        jest.spyOn(service as any, 'getTransactionParticipants').mockResolvedValue({
          creatorId: 1,
          observerUserIds: [],
          reviewerUserIds: [2, 3],
          requiredUserIds: [],
          participants: [1, 2, 3],
        });
        jest.spyOn(service as any, 'getNotificationReceiverIds').mockResolvedValue([3]);
        const handle = jest.spyOn(service as any, 'handleReviewerRejectionNotifications');
        const sendInApp = jest.spyOn(service as any, 'sendInAppNotifications').mockResolvedValue(undefined);
        const sendEmail = jest.spyOn(service as any, 'sendEmailNotifications').mockResolvedValue(undefined);
        const sendNotify = jest.spyOn(service as any, 'sendNotifyClients').mockResolvedValue(undefined);
        return { ctx, handle, sendInApp, sendEmail, sendNotify };
      };
      const inReview = (id = 10) =>
        makeTx({ id, status: TransactionStatus.READY_FOR_REVIEW });

      it('creates the rejection notifications and still sends the refresh ping', async () => {
        const tx = inReview();
        const { ctx, handle, sendInApp, sendEmail, sendNotify } = setup([tx]);
        handle.mockResolvedValue(undefined);

        await service.processTransactionUpdateNotifications([
          { entityId: 10, additionalData: { rejectedByUserId: 2 } },
        ]);

        expect(handle).toHaveBeenCalledTimes(1);
        expect(handle.mock.calls[0][1]).toBe(tx);
        expect(handle.mock.calls[0][2]).toBe(2);
        expect(sendInApp).toHaveBeenCalledWith(ctx.inAppNotifications, ctx.inAppReceiverIds);
        expect(sendEmail).toHaveBeenCalledWith(ctx.emailNotifications, ctx.emailReceiverIds);
        expect(sendNotify).toHaveBeenCalledWith(ctx.affectedUsers, expect.anything());
        // the rows are published before the ping
        expect(sendInApp.mock.invocationCallOrder[0]).toBeLessThan(
          sendNotify.mock.invocationCallOrder[0],
        );
      });

      it('merges the rejection receivers into the batch once the transaction has committed', async () => {
        const { ctx, handle } = setup([inReview()]);
        // The batch already holds receivers for user 2 and one email address
        ctx.inAppNotifications[2] = [{ id: 70 }];
        ctx.emailNotifications['a@x.com'] = [{ id: 80 }];
        handle.mockImplementation(async (...args: any[]) => {
          args[5][2] = [{ id: 71 }];
          args[5][3] = [{ id: 72 }];
          args[6].push(71, 72);
          args[7]['a@x.com'] = [{ id: 81 }];
          args[7]['b@x.com'] = [{ id: 82 }];
          args[8].push(81, 82);
        });

        await service.processTransactionUpdateNotifications([
          { entityId: 10, additionalData: { rejectedByUserId: 2 } },
        ]);

        expect(ctx.inAppNotifications).toEqual({
          2: [{ id: 70 }, { id: 71 }],
          3: [{ id: 72 }],
        });
        expect(ctx.inAppReceiverIds).toEqual([71, 72]);
        expect(ctx.emailNotifications).toEqual({
          'a@x.com': [{ id: 80 }, { id: 81 }],
          'b@x.com': [{ id: 82 }],
        });
        expect(ctx.emailReceiverIds).toEqual([81, 82]);
      });

      it('publishes nothing for a rejection whose transaction rolled back', async () => {
        const { ctx, handle } = setup([inReview()]);
        handle.mockImplementation(async (...args: any[]) => {
          args[5][2] = [{ id: 71 }];
          args[6].push(71);
          args[7]['a@x.com'] = [{ id: 81 }];
          args[8].push(81);
          throw new Error('commit failed');
        });
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await service.processTransactionUpdateNotifications([
          { entityId: 10, additionalData: { rejectedByUserId: 2 } },
        ]);

        expect(ctx.inAppNotifications).toEqual({});
        expect(ctx.inAppReceiverIds).toEqual([]);
        expect(ctx.emailNotifications).toEqual({});
        expect(ctx.emailReceiverIds).toEqual([]);
        errorSpy.mockRestore();
      });

      it('creates no rejection notifications for a plain update', async () => {
        const { handle, sendNotify } = setup([inReview()]);

        await service.processTransactionUpdateNotifications([{ entityId: 10 }]);

        expect(handle).not.toHaveBeenCalled();
        expect(sendNotify).toHaveBeenCalled();
      });

      it('ignores a rejectedByUserId that is not a number', async () => {
        const { handle } = setup([inReview()]);

        await service.processTransactionUpdateNotifications([
          { entityId: 10, additionalData: { rejectedByUserId: '2' } } as any,
        ]);

        expect(handle).not.toHaveBeenCalled();
      });

      it('keeps going, and still pings, when one transaction fails', async () => {
        const { handle, sendInApp, sendNotify } = setup([inReview(10), inReview(11)]);
        handle.mockRejectedValueOnce(new Error('db down')).mockResolvedValueOnce(undefined);
        const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

        await expect(
          service.processTransactionUpdateNotifications([
            { entityId: 10, additionalData: { rejectedByUserId: 2 } },
            { entityId: 11, additionalData: { rejectedByUserId: 2 } },
          ]),
        ).resolves.toBeUndefined();

        expect(handle).toHaveBeenCalledTimes(2);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('transaction 10'),
          expect.any(Error),
        );
        expect(sendInApp).toHaveBeenCalled();
        expect(sendNotify).toHaveBeenCalled();
        errorSpy.mockRestore();
      });
    });
  });

  describe('group notification coalescing', () => {
    beforeEach(() => jest.clearAllMocks());

    describe('getUsersWithUnreadGroupIndicator', () => {
      it('returns the users with an unread indicator in the group', async () => {
        em.qb.getRawMany.mockResolvedValueOnce([{ userId: 2 }, { userId: '3' }]);

        const result = await (service as any).getUsersWithUnreadGroupIndicator(
          em,
          7,
          NotificationType.TRANSACTION_INDICATOR_SIGN,
        );

        expect([...result].sort()).toEqual([2, 3]);
        expect(em.qb.andWhere).toHaveBeenCalledWith(expect.stringContaining("'groupId'"), {
          groupId: '7',
        });
      });
    });

    describe('signer notifications in a group', () => {
      const run = async (transaction: any, syncType: NotificationType, emailType: NotificationType) => {
        jest.spyOn(service as any, 'deleteExistingIndicators').mockResolvedValue([]);
        jest.spyOn(service as any, 'getNotificationReceiverIds').mockResolvedValue([2, 3]);
        const unreadSpy = jest
          .spyOn(service as any, 'getUsersWithUnreadGroupIndicator')
          .mockResolvedValue(new Set([2]));
        const createSpy = jest
          .spyOn(service as any, 'createNotificationWithReceivers')
          .mockResolvedValue([]);
        jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

        await (service as any).handleTransactionStatusUpdateNotifications(
          em,
          transaction,
          syncType,
          emailType,
          new Map(),
          new Map(),
          {},
          {},
          [],
          {},
          [],
          new Map(),
          transaction.id,
        );
        return { unreadSpy, createSpy };
      };

      it('withholds only the email from signers with an unread group indicator', async () => {
        const tx = { id: 1, groupItem: { groupId: 7 } } as any;
        const { unreadSpy, createSpy } = await run(
          tx,
          NotificationType.TRANSACTION_INDICATOR_SIGN,
          NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES,
        );

        expect(unreadSpy).toHaveBeenCalledWith(
          em,
          7,
          NotificationType.TRANSACTION_INDICATOR_SIGN,
        );
        // The indicator is still created for everyone; only the email is withheld
        expect(createSpy.mock.calls[0][6]).toBeUndefined();
        expect(createSpy.mock.calls[1][6]).toEqual(new Set([2]));
      });

      it('does not look up unread indicators for transactions outside a group', async () => {
        const { unreadSpy, createSpy } = await run(
          { id: 1, groupItem: null } as any,
          NotificationType.TRANSACTION_INDICATOR_SIGN,
          NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES,
        );

        expect(unreadSpy).not.toHaveBeenCalled();
        expect(createSpy.mock.calls[0][6]).toBeUndefined();
      });

      it('does not suppress other indicator types or emails', async () => {
        const { unreadSpy, createSpy } = await run(
          { id: 1, groupItem: { groupId: 7 } } as any,
          NotificationType.TRANSACTION_INDICATOR_EXECUTABLE,
          NotificationType.TRANSACTION_READY_FOR_EXECUTION,
        );

        expect(unreadSpy).not.toHaveBeenCalled();
        expect(createSpy.mock.calls[0][6]).toBeUndefined();
        expect(createSpy.mock.calls[1][6]).toBeUndefined();
      });
    });

    describe('createNotificationWithReceivers suppression', () => {
      it('creates receivers only for users that are not suppressed', async () => {
        jest.spyOn(service as any, 'getNotificationReceiverIds').mockResolvedValue([2, 3]);
        const filterSpy = jest
          .spyOn(service as any, 'filterReceiversByPreferenceForType')
          .mockImplementation(async (...args: any[]) => [...(args[2] as Set<number>)]);
        em.save.mockResolvedValue({ id: 9 });
        jest.spyOn(service as any, 'createNotificationReceivers').mockResolvedValue([]);

        await (service as any).createNotificationWithReceivers(
          em,
          { id: 1 } as any,
          NotificationType.TRANSACTION_INDICATOR_SIGN,
          undefined,
          new Map(),
          new Map(),
          new Set([2]),
        );

        expect([...(filterSpy.mock.calls[0][2] as Set<number>)]).toEqual([3]);
      });
    });

    describe('signing email routing inside a group', () => {
      it('forwards the individual email for a WAITING_FOR_SIGNATURES group item', async () => {
        const tx = {
          id: 50,
          transactionId: 'tx-50',
          mirrorNetwork: 'testnet',
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          groupItem: { groupId: 9 },
          deletedAt: null,
        } as any;
        const ctx = {
          cache: new Map(), keyCache: new Map(),
          transactionMap: new Map([[50, tx]]),
          deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
          inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
        };
        jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
        em.find.mockResolvedValueOnce([tx]);
        const handlerSpy = jest
          .spyOn(service as any, 'handleTransactionStatusUpdateNotifications')
          .mockResolvedValue(undefined);
        const groupHandlerSpy = jest
          .spyOn(service as any, 'handleGroupEmailForLastTransaction')
          .mockResolvedValue(undefined);

        await service.processTransactionStatusUpdateNotifications([{ entityId: 50 } as any]);

        expect(handlerSpy.mock.calls[0][3]).toBe(NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES);
        expect(groupHandlerSpy).not.toHaveBeenCalled();
      });
    });

    describe('rejection email for a group', () => {
      const tx = {
        id: 10,
        transactionId: '0.0.1@1',
        mirrorNetwork: 'testnet',
        creatorKey: { userId: 1 },
        status: TransactionStatus.READY_FOR_REVIEW,
        groupItem: { groupId: 4 },
        reviewerLists: [],
      } as any;

      const reject = async (creatorHasUnread: boolean) => {
        jest
          .spyOn(service as any, 'getUsersWithUnreadGroupIndicator')
          .mockResolvedValue(new Set(creatorHasUnread ? [1] : []));
        jest
          .spyOn(service as any, 'filterReceiversByPreferenceForType')
          .mockImplementation(async (...args: any[]) => [...(args[2] as Set<number>)]);
        let id = 100;
        em.save.mockImplementation(async (entity: any, value: any) =>
          entity === Notification ? { ...value, id: id++ } : value,
        );

        await (service as any).handleReviewerRejectionNotifications(
          em,
          tx,
          2,
          false,
          new Map<number, User>([[1, { id: 1, email: 'creator@x.com' } as any]]),
          {},
          [],
          {},
          [],
        );
      };

      const savedTypes = () =>
        em.save.mock.calls.filter(c => c[0] === Notification).map(c => (c[1] as any).type);

      it('emails the creator for the first rejection in the group', async () => {
        await reject(false);

        expect(savedTypes()).toContain(NotificationType.TRANSACTION_REVIEWER_REJECTION);
      });

      it('skips the email while the creator has an unread rejection for the group', async () => {
        await reject(true);

        expect(savedTypes()).toContain(NotificationType.TRANSACTION_INDICATOR_REJECTED);
        expect(savedTypes()).not.toContain(NotificationType.TRANSACTION_REVIEWER_REJECTION);
      });
    });
  });

  describe('processDismissedNotifications', () => {
    it('should group notification ids by userId and call sendDeletionNotifications', async () => {
      const sendDeletionSpy = jest
        .spyOn(service as any, 'sendDeletionNotifications')
        .mockResolvedValue(undefined);

      const event: DismissedNotificationReceiverDto[] = [
        { id: 1, userId: 10 },
        { id: 2, userId: 10 },
        { id: 3, userId: 20 },
      ];

      await service.processDismissedNotifications(event);

      expect(sendDeletionSpy).toHaveBeenCalledWith({
        10: [1, 2],
        20: [3],
      });
    });

    it('should handle a single notification', async () => {
      const sendDeletionSpy = jest
        .spyOn(service as any, 'sendDeletionNotifications')
        .mockResolvedValue(undefined);

      const event: DismissedNotificationReceiverDto[] = [{ id: 5, userId: 99 }];

      await service.processDismissedNotifications(event);

      expect(sendDeletionSpy).toHaveBeenCalledWith({ 99: [5] });
    });

    it('should handle empty event array', async () => {
      const sendDeletionSpy = jest
        .spyOn(service as any, 'sendDeletionNotifications')
        .mockResolvedValue(undefined);

      await service.processDismissedNotifications([]);

      expect(sendDeletionSpy).toHaveBeenCalledWith({});
    });
  });

  describe('getEmailTier', () => {
    it('returns 1 for TRANSACTION_WAITING_FOR_SIGNATURES', () => {
      expect((service as any).getEmailTier(NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES)).toBe(1);
    });

    it('returns 2 for TRANSACTION_READY_FOR_EXECUTION', () => {
      expect((service as any).getEmailTier(NotificationType.TRANSACTION_READY_FOR_EXECUTION)).toBe(2);
    });

    it('returns 3 for TRANSACTION_EXECUTED', () => {
      expect((service as any).getEmailTier(NotificationType.TRANSACTION_EXECUTED)).toBe(3);
    });

    it('returns 3 for TRANSACTION_EXPIRED', () => {
      expect((service as any).getEmailTier(NotificationType.TRANSACTION_EXPIRED)).toBe(3);
    });

    it('returns 3 for TRANSACTION_CANCELLED', () => {
      expect((service as any).getEmailTier(NotificationType.TRANSACTION_CANCELLED)).toBe(3);
    });

    it('returns 3 for null', () => {
      expect((service as any).getEmailTier(null)).toBe(3);
    });

    it('returns 3 for an unknown/unmapped notification type', () => {
      expect((service as any).getEmailTier('SOME_UNMAPPED_TYPE' as any)).toBe(3);
    });
  });

  describe('isLastInGroupToReachStage', () => {
    const makeTx = (id: number, status: TransactionStatus): Transaction =>
      ({ id, status } as any);

    it('returns true for a single-transaction group', () => {
      const tx = makeTx(1, TransactionStatus.WAITING_FOR_SIGNATURES);
      expect(
        (service as any).isLastInGroupToReachStage(tx, NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES, [tx]),
      ).toBe(true);
    });

    it('returns true when all peers are at the same tier', () => {
      const txA = makeTx(1, TransactionStatus.WAITING_FOR_SIGNATURES);
      const txB = makeTx(2, TransactionStatus.WAITING_FOR_SIGNATURES);
      const all = [txA, txB];
      expect((service as any).isLastInGroupToReachStage(txA, NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES, all)).toBe(true);
      expect((service as any).isLastInGroupToReachStage(txB, NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES, all)).toBe(true);
    });

    it('returns false when any peer is at an earlier tier', () => {
      const txA = makeTx(1, TransactionStatus.WAITING_FOR_EXECUTION); // tier 2
      const txB = makeTx(2, TransactionStatus.WAITING_FOR_SIGNATURES); // tier 1 — not yet at tier 2
      const all = [txA, txB];
      expect((service as any).isLastInGroupToReachStage(txA, NotificationType.TRANSACTION_READY_FOR_EXECUTION, all)).toBe(false);
    });

    it('returns true when all peers have moved past this tier', () => {
      const txA = makeTx(1, TransactionStatus.WAITING_FOR_SIGNATURES); // tier 1
      const txB = makeTx(2, TransactionStatus.EXECUTED); // tier 3 — already past tier 1
      const all = [txA, txB];
      expect((service as any).isLastInGroupToReachStage(txA, NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES, all)).toBe(true);
    });

    it('skips CANCELLED peers when checking tier', () => {
      const txA = makeTx(1, TransactionStatus.WAITING_FOR_SIGNATURES);
      const cancelled = makeTx(2, TransactionStatus.CANCELED);
      const all = [txA, cancelled];
      expect((service as any).isLastInGroupToReachStage(txA, NotificationType.TRANSACTION_WAITING_FOR_SIGNATURES, all)).toBe(true);
    });

    it('returns true when all other members are CANCELLED', () => {
      const txA = makeTx(3, TransactionStatus.EXECUTED);
      const c1 = makeTx(1, TransactionStatus.CANCELED);
      const c2 = makeTx(2, TransactionStatus.CANCELED);
      const all = [c1, c2, txA];
      expect((service as any).isLastInGroupToReachStage(txA, NotificationType.TRANSACTION_EXECUTED, all)).toBe(true);
    });

    it('treats EXECUTED and EXPIRED as the same tier (tier 3) — both return true', () => {
      const txA = makeTx(1, TransactionStatus.EXECUTED);
      const txB = makeTx(2, TransactionStatus.EXPIRED);
      const all = [txA, txB];
      // Both at tier 3; either can be the trigger
      expect((service as any).isLastInGroupToReachStage(txA, NotificationType.TRANSACTION_EXECUTED, all)).toBe(true);
      expect((service as any).isLastInGroupToReachStage(txB, NotificationType.TRANSACTION_EXPIRED, all)).toBe(true);
    });

    it('treats FAILED as tier 3', () => {
      const txExecuted = makeTx(1, TransactionStatus.EXECUTED);
      const txFailed = makeTx(2, TransactionStatus.FAILED);
      const txRejected = makeTx(3, TransactionStatus.REJECTED);
      const all = [txExecuted, txFailed, txRejected];
      // All tier 3 — any of them is eligible to trigger the group email
      expect((service as any).isLastInGroupToReachStage(txExecuted, NotificationType.TRANSACTION_EXECUTED, all)).toBe(true);
      expect((service as any).isLastInGroupToReachStage(txFailed, NotificationType.TRANSACTION_FAILED, all)).toBe(true);
    });
  });

  describe('handleGroupEmailForLastTransaction', () => {
    const makeTx = (id: number, status: TransactionStatus): Transaction => ({
      id,
      status,
      transactionId: `tx-${id}`,
      mirrorNetwork: 'testnet',
      groupItem: { groupId: 100 },
    } as any);

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('skips transactions whose status maps to a null emailType (e.g., ARCHIVED)', async () => {
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers').mockResolvedValue([]);

      const tx = makeTx(1, TransactionStatus.ARCHIVED);
      await (service as any).handleGroupEmailForLastTransaction(
        em as any, new Map(), new Map(), {}, [], [tx],
      );

      expect(createSpy).not.toHaveBeenCalled();
    });

    it('skips CANCELLED transactions', async () => {
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers').mockResolvedValue([]);

      const tx = makeTx(1, TransactionStatus.CANCELED);
      await (service as any).handleGroupEmailForLastTransaction(
        em as any, new Map(), new Map(), {}, [], [tx],
      );

      expect(createSpy).not.toHaveBeenCalled();
    });

    it('creates a notification and collects email receivers for a valid (EXECUTED) transaction', async () => {
      const fakeReceiver = { id: 99, userId: 5 } as any;
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers').mockResolvedValue([fakeReceiver]);
      const collectSpy = jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      const emailNotifications = {};
      const emailReceiverIds: number[] = [];
      const tx = makeTx(1, TransactionStatus.EXECUTED);

      await (service as any).handleGroupEmailForLastTransaction(
        em as any, new Map(), new Map(), emailNotifications, emailReceiverIds, [tx],
      );

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(collectSpy).toHaveBeenCalledTimes(1);
      expect(collectSpy).toHaveBeenCalledWith(
        [fakeReceiver], [], emailNotifications, emailReceiverIds, expect.any(Map),
      );
    });

    it('processes email-enabled statuses and skips CANCELLED, null-mapped (ARCHIVED), and email-disabled (FAILED) ones', async () => {
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers').mockResolvedValue([]);
      jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});

      const txExecuted = makeTx(1, TransactionStatus.EXECUTED);
      const txExpired = makeTx(2, TransactionStatus.EXPIRED);
      const txFailed = makeTx(3, TransactionStatus.FAILED);     // TRANSACTION_FAILED → email: false → skipped
      const txCancelled = makeTx(5, TransactionStatus.CANCELED); // skipped (individual email)
      const txArchived = makeTx(6, TransactionStatus.ARCHIVED);  // null emailType → skipped

      await (service as any).handleGroupEmailForLastTransaction(
        em as any, new Map(), new Map(), {}, [],
        [txExecuted, txExpired, txFailed, txCancelled, txArchived],
      );

      // Only EXECUTED and EXPIRED send group emails; FAILED is email-disabled.
      expect(createSpy).toHaveBeenCalledTimes(2);
    });

    it('catches per-transaction errors and continues processing remaining transactions', async () => {
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers')
        .mockRejectedValueOnce(new Error('db error'))
        .mockResolvedValueOnce([]);
      jest.spyOn(service as any, 'collectEmailNotifications').mockImplementation(() => {});
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      const tx1 = makeTx(1, TransactionStatus.EXECUTED);
      const tx2 = makeTx(2, TransactionStatus.EXECUTED);

      await (service as any).handleGroupEmailForLastTransaction(
        em as any, new Map(), new Map(), {}, [], [tx1, tx2],
      );

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error processing group email notification for transaction 1'),
        expect.any(Error),
      );
      // tx2 is still processed despite tx1's error
      expect(createSpy).toHaveBeenCalledTimes(2);

      consoleSpy.mockRestore();
    });

    it('returns immediately when DISABLE_NOTIFICATION_EMAILS=true, skipping all DB work', async () => {
      configService.get.mockReturnValue(true);
      const createSpy = jest.spyOn(service as any, 'createNotificationWithReceivers');

      const tx = makeTx(1, TransactionStatus.EXECUTED);
      await (service as any).handleGroupEmailForLastTransaction(
        em as any, new Map(), new Map(), {}, [], [tx],
      );

      expect(createSpy).not.toHaveBeenCalled();
    });
  });

  describe('processTransactionStatusUpdateNotifications - group email logic', () => {
    beforeEach(() => {
      jest.clearAllMocks();
    });

    const makeGroupTx = (
      id: number,
      status: TransactionStatus,
      groupId: number,
      opts?: { validStart?: Date; executedAt?: Date },
    ) => ({
      id,
      transactionId: `tx-${id}`,
      mirrorNetwork: 'testnet',
      status,
      groupItem: { groupId },
      deletedAt: null,
      validStart: opts?.validStart ?? new Date('2025-01-01T00:00:00Z'),
      executedAt: opts?.executedAt ?? null,
      creatorKey: null,
      signers: [],
      observers: [],
    } as any);

    it('passes normal email type for solo transactions (no groupItem)', async () => {
      const tx = { ...makeGroupTx(10, TransactionStatus.EXECUTED, 0), groupItem: null };
      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[10, tx]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      const handlerSpy = jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 10 } as any]);

      // No group pre-fetch for solo tx
      expect(em.find).not.toHaveBeenCalled();
      // emailType is forwarded as-is (not suppressed)
      expect(handlerSpy.mock.calls[0][3]).toBe(NotificationType.TRANSACTION_EXECUTED);
    });

    it('passes individual email for CANCELLED transactions even inside a group', async () => {
      const tx = makeGroupTx(20, TransactionStatus.CANCELED, 5);
      const groupTxs = [tx, makeGroupTx(21, TransactionStatus.EXECUTED, 5)];

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[20, tx]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      em.find.mockResolvedValueOnce(groupTxs);
      const handlerSpy = jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      const groupHandlerSpy = jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 20 } as any]);

      // CANCELLED fires its own individual email
      expect(handlerSpy.mock.calls[0][3]).toBe(NotificationType.TRANSACTION_CANCELLED);
      expect(groupHandlerSpy).not.toHaveBeenCalled();
    });

    it('suppresses individual email (txEmailType = null) for non-CANCELLED group transactions', async () => {
      const tx = makeGroupTx(30, TransactionStatus.EXECUTED, 7);
      const otherTx = makeGroupTx(31, TransactionStatus.WAITING_FOR_SIGNATURES, 7); // different tier → not last
      const groupTxs = [tx, otherTx];

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[30, tx]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      em.find.mockResolvedValueOnce(groupTxs);
      const handlerSpy = jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      const groupHandlerSpy = jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 30 } as any]);

      // Mixed tiers → isLast = false → individual email suppressed, no group email
      expect(handlerSpy.mock.calls[0][3]).toBeNull();
      expect(groupHandlerSpy).not.toHaveBeenCalled();
    });

    it('fires group email when this transaction is the last in the group to reach its tier', async () => {
      // Single-member group → the only member is always the last
      const tx = makeGroupTx(40, TransactionStatus.EXECUTED, 8);
      const groupTxs = [tx];

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[40, tx]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      em.find.mockResolvedValueOnce(groupTxs);
      jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      const groupHandlerSpy = jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 40 } as any]);

      expect(groupHandlerSpy).toHaveBeenCalledTimes(1);
      expect(groupHandlerSpy).toHaveBeenCalledWith(
        expect.anything(),       // entityManager from transaction callback
        expect.any(Map),         // cache
        expect.any(Map),         // keyCache
        ctx.emailNotifications,
        ctx.emailReceiverIds,
        groupTxs,
      );
    });

    it('does not fire group email when a peer is still at an earlier tier', async () => {
      // tx1 (EXECUTED, tier 3) has a peer still at tier 1 → not the last to reach this tier
      const tx1 = makeGroupTx(60, TransactionStatus.EXECUTED, 10);
      const tx2 = makeGroupTx(61, TransactionStatus.WAITING_FOR_SIGNATURES, 10);
      const groupTxs = [tx1, tx2];

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[60, tx1]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      em.find.mockResolvedValueOnce(groupTxs);
      jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      const groupHandlerSpy = jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 60 } as any]);

      expect(groupHandlerSpy).not.toHaveBeenCalled();
    });

    it('does not add groupId to groupsNeedingEmail for null-emailType group members (ARCHIVED)', async () => {
      // ARCHIVED maps to null emailType — should be excluded from group-tier evaluation
      const tx = makeGroupTx(70, TransactionStatus.ARCHIVED, 11);
      const groupTxs = [tx, makeGroupTx(71, TransactionStatus.EXECUTED, 11)];

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[70, tx]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      em.find.mockResolvedValueOnce(groupTxs);
      const handlerSpy = jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      const groupHandlerSpy = jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 70 } as any]);

      // txEmailType should be null (no email for ARCHIVED); no group email triggered by this tx
      expect(handlerSpy.mock.calls[0][3]).toBeNull();
      expect(groupHandlerSpy).not.toHaveBeenCalled();
    });

    it('passes null txEmailType for email-disabled FAILED and unmapped REJECTED solo transactions', async () => {
      const txFailed = { ...makeGroupTx(80, TransactionStatus.FAILED, 0), groupItem: null };
      const txRejected = { ...makeGroupTx(81, TransactionStatus.REJECTED, 0), groupItem: null };

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[80, txFailed], [81, txRejected]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      const handlerSpy = jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([
        { entityId: 80 } as any,
        { entityId: 81 } as any,
      ]);

      // TRANSACTION_FAILED has email: false — must not reach the mailer
      expect(handlerSpy.mock.calls[0][3]).toBeNull();
      // REJECTED has no email notification type.
      expect(handlerSpy.mock.calls[1][3]).toBeNull();
    });

    it('skips null-groupId entries in pre-fetched results and falls back to empty cache for groupTxs', async () => {
      const tx = makeGroupTx(90, TransactionStatus.EXECUTED, 99);

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[90, tx]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      // Pre-fetch returns a tx with null groupItem → gId=null → continue (line 1143 branch)
      // groupTransactionCache never gets an entry for groupId 99
      em.find.mockResolvedValueOnce([{ id: 99, status: TransactionStatus.EXECUTED, groupItem: null }]);
      jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      const groupHandlerSpy = jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 90 } as any]);

      // groupTransactionCache has no entry for 99 → ?? [] hits at both lines 1181 and 1215
      // isLastInGroupToReachStage([]) = true → groupsNeedingEmail fires with empty groupTxs
      expect(groupHandlerSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Map),
        expect.any(Map),
        ctx.emailNotifications,
        ctx.emailReceiverIds,
        [],
      );
    });

    it('pre-fetches group transactions exactly once per unique groupId', async () => {
      const tx1 = makeGroupTx(50, TransactionStatus.EXECUTED, 9);
      const tx2 = makeGroupTx(51, TransactionStatus.EXECUTED, 9);
      const groupTxs = [tx1, tx2];

      const ctx = {
        cache: new Map(), keyCache: new Map(),
        transactionMap: new Map([[50, tx1], [51, tx2]]),
        deletionNotifications: {}, inAppNotifications: {}, emailNotifications: {},
        inAppReceiverIds: [], emailReceiverIds: [], affectedUsers: new Map(),
      };

      jest.spyOn(service as any, 'prepareEventContext').mockResolvedValue(ctx);
      em.find.mockResolvedValueOnce(groupTxs);
      jest.spyOn(service as any, 'handleTransactionStatusUpdateNotifications').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'handleGroupEmailForLastTransaction').mockResolvedValue(undefined);

      await service.processTransactionStatusUpdateNotifications([{ entityId: 50 } as any, { entityId: 51 } as any]);

      // Two transactions share the same groupId → single IN query, not two separate finds
      const groupFinds = em.find.mock.calls.filter(([entity]: any[]) => entity === Transaction);
      expect(groupFinds).toHaveLength(1);
      expect(groupFinds[0][1]).toEqual(expect.objectContaining({
        where: { groupItem: { groupId: In([9]) } },
      }));
    });
  });
});
