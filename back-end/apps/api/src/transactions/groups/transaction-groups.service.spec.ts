import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { mock, mockDeep } from 'jest-mock-extended';

import { ErrorCodes, TransactionSnapshotService } from '@app/common';
import { emitTransactionStatusUpdate } from '@app/common/utils';
import {
  Transaction,
  TransactionGroup,
  TransactionGroupItem,
  TransactionStatus,
  User,
  UserStatus,
} from '@entities';

import { CancelFailureCode, CreateTransactionGroupDto } from '../dto';

import { TransactionGroupsService } from './transaction-groups.service';
import { TransactionsService } from '../transactions.service';
import { NatsPublisherService, SqlBuilderService } from '@app/common';

jest.mock('@app/common/utils');

describe('TransactionGroupsService', () => {
  let service: TransactionGroupsService;

  const transactionsService = mockDeep<TransactionsService>();
  const dataSource = mockDeep<DataSource>();
  const notificationsPublisher = mock<NatsPublisherService>();
  const sqlBuilderService = mock<SqlBuilderService>();
  const transactionSnapshotService = mock<TransactionSnapshotService>();

  const user: Partial<User> = {
    id: 1,
    email: 'some@email.com',
    password: 'hash',
    admin: false,
    status: UserStatus.NONE,
  };

  const userWithKeys = {
    ...user,
    keys: [{ id: 1, publicKey: '0x', mnemonicHash: 'hash' }],
  } as User;

  const mockTransaction = () => {
    const transactionMock = jest.fn(async passedFunction => {
      await passedFunction(dataSource.manager);
    });
    dataSource.transaction.mockImplementation(transactionMock);
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionGroupsService,
        {
          provide: TransactionsService,
          useValue: transactionsService,
        },
        {
          provide: DataSource,
          useValue: dataSource,
        },
        {
          provide: NatsPublisherService,
          useValue: notificationsPublisher,
        },
        {
          provide: SqlBuilderService,
          useValue: sqlBuilderService,
        },
        {
          provide: TransactionSnapshotService,
          useValue: transactionSnapshotService,
        },
      ],
    }).compile();

    service = module.get<TransactionGroupsService>(TransactionGroupsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('createTransactionGroup', () => {
    beforeEach(() => {
      jest.resetAllMocks();

      mockTransaction();
    });

    const manualGroupItem = {
      seq: 1,
      transaction: {
        name: 'Manual transaction',
        description: 'Description',
        transactionBytes: Buffer.from('0xabc01'),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
        isManual: true,
      },
    };

    it.each([
      ['atomic', { atomic: true, sequential: false }],
      ['sequential', { atomic: false, sequential: true }],
    ])(
      'should reject %s groups containing a manual transaction before creating transactions',
      async (_label, flags) => {
        const dto: CreateTransactionGroupDto = {
          description: 'description',
          ...flags,
          groupItems: [manualGroupItem],
        };

        await expect(service.createTransactionGroup(userWithKeys, dto)).rejects.toThrow(
          ErrorCodes.MNTG,
        );
        expect(transactionsService.createTransactions).not.toHaveBeenCalled();
      },
    );

    it('should allow manual transactions in groups that are neither atomic nor sequential', async () => {
      const dto: CreateTransactionGroupDto = {
        description: 'description',
        atomic: false,
        sequential: false,
        groupItems: [manualGroupItem],
      };

      dataSource.manager.create.mockImplementation((_entity, data) => ({ ...data }) as any);
      transactionsService.createTransactions.mockImplementation(async (dtos, _) => {
        return dtos.map(d => d as unknown as Transaction);
      });

      await service.createTransactionGroup(userWithKeys, dto);

      expect(transactionsService.createTransactions).toHaveBeenCalledTimes(1);
    });

    it('should throw BadRequestException if the transaction block fails', async () => {
      transactionsService.createTransactions.mockResolvedValue([]);
      dataSource.manager.create.mockImplementation((_, data) => ({ ...data } as any));

      const dto: CreateTransactionGroupDto = {
        description: 'description',
        atomic: true,
        sequential: false,
        groupItems: [],
      };

      dataSource.transaction.mockRejectedValue(new Error('DB error'));
      await expect(service.createTransactionGroup(userWithKeys, dto)).rejects.toThrow(BadRequestException);
      await expect(service.createTransactionGroup(userWithKeys, dto)).rejects.toThrow(ErrorCodes.FSTG);

      dataSource.transaction.mockRejectedValue({ message: 'no stack' });
      await expect(service.createTransactionGroup(userWithKeys, dto)).rejects.toThrow(BadRequestException);

      dataSource.transaction.mockRejectedValue(null);
      await expect(service.createTransactionGroup(userWithKeys, dto)).rejects.toThrow(BadRequestException);
    });

    it('hands each item transaction to createTransactions untouched, including reviewers and observers', async () => {
      const itemTx = (name: string, extra: Record<string, unknown>) => ({
        name,
        description: 'Description',
        transactionBytes: Buffer.from('0xabc01'),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
        ...extra,
      });
      const first = itemTx('First', {
        reviewers: { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 },
      });
      const second = itemTx('Second', { observerUsers: [{ userId: 5 }] });
      const dto: CreateTransactionGroupDto = {
        description: 'description',
        atomic: false,
        sequential: false,
        groupItems: [
          { seq: 1, transaction: first },
          { seq: 2, transaction: second },
        ],
      };
      dataSource.manager.create.mockImplementation((_entity, data) => ({ ...data }) as any);
      transactionsService.createTransactions.mockImplementation(async (dtos, _) =>
        dtos.map(d => d as unknown as Transaction),
      );

      await service.createTransactionGroup(userWithKeys, dto);

      // Per-item ad-hoc data must reach the create path as sent, in item order.
      expect(transactionsService.createTransactions).toHaveBeenCalledWith([first, second], userWithKeys);
    });

    it('should create a transaction group', async () => {
      const dto: CreateTransactionGroupDto = {
        description: 'description',
        atomic: true,
        sequential: false,
        groupItems: [
          {
            seq: 1,
            transaction: {
              name: 'Transaction 1',
              description: 'Description',
              transactionBytes: Buffer.from('0xabc01'),
              creatorKeyId: 1,
              signature: Buffer.from('0xabc02'),
              mirrorNetwork: 'testnet',
            },
          },
          {
            seq: 2,
            transaction: {
              name: 'Transaction 2',
              description: 'Description',
              transactionBytes: Buffer.from('0xabc03'),
              creatorKeyId: 1,
              signature: Buffer.from('0xabc04'),
              mirrorNetwork: 'testnet',
            },
          },
        ],
      };

      dataSource.manager.create.mockImplementation((_entity, data) => ({ ...data }) as any);
      transactionsService.createTransactions.mockImplementation(async (dtos, _) => {
        return dtos.map(dto => dto as unknown as Transaction);
      });

      await service.createTransactionGroup(userWithKeys, dto);

      expect(dataSource.manager.create).toHaveBeenCalledWith(TransactionGroup, dto);
      expect(dataSource.manager.create).toHaveBeenCalledTimes(3);
      expect(transactionsService.createTransactions).toHaveBeenCalledTimes(1);
      expect(dataSource.manager.save).toHaveBeenCalledTimes(2);
    });
  });

  describe('getTransactionGroup', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    const mockGroup = { id: 1, groupItems: [] };

    const mockRows = [
      {
        tx_id: 10,
        tx_name: 'Tx 1',
        tx_type: 'CRYPTO_TRANSFER',
        tx_description: 'desc 1',
        sdk_transaction_id: 'sdk-1',
        tx_transaction_hash: 'hash-1',
        tx_transaction_bytes: Buffer.from('bytes-1'),
        tx_unsigned_transaction_bytes: Buffer.from('unsigned-1'),
        tx_status: 'PENDING',
        tx_status_code: null,
        tx_creator_key_id: 1,
        tx_signature: Buffer.from('sig-1'),
        tx_valid_start: new Date('2024-01-01'),
        tx_mirror_network: 'testnet',
        tx_is_manual: false,
        tx_cutoff_at: null,
        tx_created_at: new Date('2024-01-01'),
        tx_executed_at: null,
        tx_updated_at: new Date('2024-01-01'),
        gi_seq: 1,
        tx_creator_key_user_id: 1,
        tx_creator_email: 'test@email.com',
        has_rejection: true,
        has_pending_review: true,
      },
      {
        tx_id: 11,
        tx_name: 'Tx 2',
        tx_type: 'CRYPTO_TRANSFER',
        tx_description: 'desc 2',
        sdk_transaction_id: 'sdk-2',
        tx_transaction_hash: 'hash-2',
        tx_transaction_bytes: Buffer.from('bytes-2'),
        tx_unsigned_transaction_bytes: Buffer.from('unsigned-2'),
        tx_status: 'PENDING',
        tx_status_code: null,
        tx_creator_key_id: 1,
        tx_signature: Buffer.from('sig-2'),
        tx_valid_start: new Date('2024-01-02'),
        tx_mirror_network: 'testnet',
        tx_is_manual: false,
        tx_cutoff_at: null,
        tx_created_at: new Date('2024-01-02'),
        tx_executed_at: null,
        tx_updated_at: new Date('2024-01-02'),
        gi_seq: 2,
        tx_creator_key_user_id: 1,
        tx_creator_email: 'test@email.com',
        has_rejection: false,
        has_pending_review: false,
      },
    ];

    it('keeps hasRejection and hasPendingReview even though create() drops non-column fields', async () => {
      dataSource.manager.findOne.mockResolvedValue(mockGroup);
      dataSource.manager.query.mockResolvedValue(mockRows);
      // TypeORM's create() copies only mapped columns into the nested transaction
      dataSource.manager.create.mockImplementation(((entity: unknown, data: any) =>
        entity === TransactionGroupItem
          ? { ...data, transaction: { id: data.transaction.id } }
          : { ...data }) as any);

      const result = await service.getTransactionGroup(userWithKeys, 1, false);

      expect(result.groupItems[0].transaction).toMatchObject({
        hasRejection: true,
        hasPendingReview: true,
      });
      expect(result.groupItems[1].transaction).toMatchObject({
        hasRejection: false,
        hasPendingReview: false,
      });
    });

    it('should throw BadRequestException if group is not found', async () => {
      dataSource.manager.findOne.mockResolvedValue(null);

      await expect(service.getTransactionGroup(userWithKeys, 1)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should throw ForbiddenException if query returns no rows', async () => {
      dataSource.manager.findOne.mockResolvedValue(mockGroup);
      dataSource.manager.query.mockResolvedValue([]);
      dataSource.manager.create.mockImplementation((_, data) => ({ ...data } as any));

      await expect(service.getTransactionGroup(userWithKeys, 1)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should return group with mapped groupItems when full is false', async () => {
      dataSource.manager.findOne.mockResolvedValue(mockGroup);
      dataSource.manager.query.mockResolvedValue(mockRows);
      dataSource.manager.create.mockImplementation((_, data) => ({ ...data } as any));

      const result = await service.getTransactionGroup(userWithKeys, 1);

      expect(result.groupItems).toHaveLength(2);
      expect(result.groupItems[0]).toMatchObject({
        seq: 1,
        groupId: 1,
        transactionId: 10,
        transaction: expect.objectContaining({
          id: 10,
          name: 'Tx 1',
          status: 'PENDING',
          mirrorNetwork: 'testnet',
          hasRejection: true,
          hasPendingReview: true,
        }),
      });
      expect(result.groupItems[1]).toMatchObject({
        seq: 2,
        groupId: 1,
        transactionId: 11,
      });
    });

    it('should not fetch signers/observers when full is false', async () => {
      dataSource.manager.findOne.mockResolvedValue(mockGroup);
      dataSource.manager.query.mockResolvedValue(mockRows);
      dataSource.manager.create.mockImplementation((_, data) => ({ ...data } as any));

      await service.getTransactionGroup(userWithKeys, 1, false);

      expect(transactionsService.getTransactionSignersForTransactions).not.toHaveBeenCalled();
      expect(transactionsService.getTransactionObserversForTransactions).not.toHaveBeenCalled();
      expect(transactionsService.getReviewerListsForTransactions).not.toHaveBeenCalled();
    });

    it('should fetch and map signers and observers when full is true', async () => {
      const mockSigners = [
        { transactionId: 10, userId: 1 },
        { transactionId: 11, userId: 2 },
      ];
      const mockObservers = [{ transactionId: 11, userId: 4 }];

      dataSource.manager.findOne.mockResolvedValue(mockGroup);
      dataSource.manager.query.mockResolvedValue(mockRows);
      dataSource.manager.create.mockImplementation((_, data) => ({ ...data } as any));

      transactionsService.getTransactionSignersForTransactions.mockResolvedValue(mockSigners as any);
      transactionsService.getTransactionObserversForTransactions.mockResolvedValue(mockObservers as any);
      transactionsService.getReviewerListsForTransactions.mockResolvedValue([
        { transactionId: 11, id: 1, members: [] },
      ] as any);

      const result = await service.getTransactionGroup(userWithKeys, 1, true);

      expect(transactionsService.getTransactionSignersForTransactions).toHaveBeenCalledWith([10, 11]);
      expect(transactionsService.getTransactionObserversForTransactions).toHaveBeenCalledWith([10, 11]);

      const item1 = result.groupItems.find(i => i.transactionId === 10);
      const item2 = result.groupItems.find(i => i.transactionId === 11);

      expect(item1).not.toBeUndefined();
      expect(item1!.transaction.signers).toEqual([{ transactionId: 10, userId: 1 }]);
      expect(item1!.transaction.observers).toEqual([]);
      expect(item1!.transaction.reviewerLists).toEqual([]);

      expect(item2).not.toBeUndefined();
      expect(item2!.transaction.reviewerLists).toEqual([{ transactionId: 11, id: 1, members: [] }]);
      expect(item2!.transaction.signers).toEqual([{ transactionId: 11, userId: 2 }]);
      expect(item2!.transaction.observers).toEqual([{ transactionId: 11, userId: 4 }]);
    });

    it('should default signers/observers to empty arrays if not found in map', async () => {
      dataSource.manager.findOne.mockResolvedValue(mockGroup);
      dataSource.manager.query.mockResolvedValue([mockRows[0]]);
      dataSource.manager.create.mockImplementation((_, data) => ({ ...data } as any));

      transactionsService.getTransactionSignersForTransactions.mockResolvedValue([]);
      transactionsService.getTransactionObserversForTransactions.mockResolvedValue([]);
      transactionsService.getReviewerListsForTransactions.mockResolvedValue([]);

      const result = await service.getTransactionGroup(userWithKeys, 1, true);

      expect(result.groupItems[0].transaction.signers).toEqual([]);
      expect(result.groupItems[0].transaction.observers).toEqual([]);
    });
  });

  describe('cancelTransactionGroup', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    const mockGroupWithItems = (items: { id: number; status: TransactionStatus }[]) => {
      const group = {
        id: 1,
        groupItems: items.map((item, index) => ({
          seq: index + 1,
          transactionId: item.id,
          transaction: { id: item.id, status: item.status, creatorKey: { userId: user.id } } as unknown as Transaction,
        })),
      };
      jest.spyOn(service, 'getTransactionGroup').mockResolvedValue(group as any);
      return group;
    };

    const mockBulkUpdate = (affected: number) => {
      const mockQueryBuilder = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected }),
      };
      const mockRepo = {
        createQueryBuilder: jest.fn().mockReturnValue(mockQueryBuilder),
        find: jest.fn(),
      };
      dataSource.getRepository.mockReturnValue(mockRepo as any);
      return mockRepo;
    };

    it('should throw ForbiddenException when user does not own all transactions', async () => {
      const group = {
        id: 1,
        groupItems: [
          {
            seq: 1,
            transactionId: 1,
            transaction: { id: 1, status: TransactionStatus.WAITING_FOR_SIGNATURES, creatorKey: { userId: user.id } } as unknown as Transaction,
          },
          {
            seq: 2,
            transactionId: 2,
            transaction: { id: 2, status: TransactionStatus.WAITING_FOR_SIGNATURES, creatorKey: { userId: user.id! + 999 } } as unknown as Transaction,
          },
        ],
      };
      jest.spyOn(service, 'getTransactionGroup').mockResolvedValue(group as any);

      await expect(service.cancelTransactionGroup(user as User, 1)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should cancel all in-progress transactions with a single bulk update', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 2, status: TransactionStatus.WAITING_FOR_SIGNATURES },
      ]);
      mockBulkUpdate(2);

      const result = await service.cancelTransactionGroup(user as User, 1);

      expect(result.canceled).toEqual([1, 2]);
      expect(result.alreadyCanceled).toEqual([]);
      expect(result.failed).toEqual([]);
      expect(result.summary).toEqual({
        processedCount: 2,
        canceled: 2,
        alreadyCanceled: 0,
        failed: 0,
      });
      expect(dataSource.getRepository).toHaveBeenCalledWith(Transaction);
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledTimes(2);
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(1, expect.any(Date));
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(2, expect.any(Date));
    });

    it('should categorize mixed transaction states correctly', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.CANCELED },
        { id: 2, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 3, status: TransactionStatus.EXECUTED },
      ]);
      mockBulkUpdate(1); // only tx 2 is cancelable

      const result = await service.cancelTransactionGroup(user as User, 1);

      expect(result.alreadyCanceled).toEqual([1]);
      expect(result.canceled).toEqual([2]);
      expect(result.failed).toEqual([
        {
          id: 3,
          code: CancelFailureCode.NOT_CANCELABLE,
          message: 'Transaction cannot be canceled in its current state.',
        },
      ]);
      expect(result.summary).toEqual({
        processedCount: 3,
        canceled: 1,
        alreadyCanceled: 1,
        failed: 1,
      });
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledTimes(1);
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(2, expect.any(Date));
    });

    it('should handle race condition when affected < expected', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 2, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 3, status: TransactionStatus.WAITING_FOR_SIGNATURES },
      ]);
      const mockRepo = mockBulkUpdate(1); // only 1 of 3 actually updated
      mockRepo.find.mockResolvedValue([
        { id: 1, status: TransactionStatus.CANCELED },
        { id: 2, status: TransactionStatus.EXECUTED },
        { id: 3, status: TransactionStatus.WAITING_FOR_SIGNATURES },
      ]);

      const result = await service.cancelTransactionGroup(user as User, 1);

      expect(result.canceled).toEqual([1]);
      expect(result.failed).toEqual(
        expect.arrayContaining([
          {
            id: 2,
            code: CancelFailureCode.NOT_CANCELABLE,
            message: 'Transaction cannot be canceled in its current state.',
          },
          {
            id: 3,
            code: CancelFailureCode.CONFLICT,
            message: 'Transaction state changed during cancellation. Please retry.',
          },
        ]),
      );
      expect(result.summary).toEqual({
        processedCount: 3,
        canceled: 1,
        alreadyCanceled: 0,
        failed: 2,
      });
      // Only the transaction that actually ended up canceled gets a snapshot
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledTimes(1);
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(1, expect.any(Date));
    });

    it('should return all in alreadyCanceled when all are CANCELED and not issue UPDATE', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.CANCELED },
        { id: 2, status: TransactionStatus.CANCELED },
      ]);

      const result = await service.cancelTransactionGroup(user as User, 1);

      expect(result.alreadyCanceled).toEqual([1, 2]);
      expect(result.canceled).toEqual([]);
      expect(result.failed).toEqual([]);
      expect(result.summary).toEqual({
        processedCount: 2,
        canceled: 0,
        alreadyCanceled: 2,
        failed: 0,
      });
      // No bulk update or snapshot capture when there are no cancelable transactions
      expect(dataSource.getRepository).not.toHaveBeenCalled();
      expect(transactionSnapshotService.captureForTransaction).not.toHaveBeenCalled();
    });

    it('should emit batch notification once for all canceled transactions', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 2, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 3, status: TransactionStatus.WAITING_FOR_SIGNATURES },
      ]);
      mockBulkUpdate(3);

      await service.cancelTransactionGroup(user as User, 1);

      expect(emitTransactionStatusUpdate).toHaveBeenCalledTimes(1);
      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [
          { entityId: 1 },
          { entityId: 2 },
          { entityId: 3 },
        ],
      );
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledTimes(3);
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(1, expect.any(Date));
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(2, expect.any(Date));
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(3, expect.any(Date));
    });

    it('should not emit notification when no transactions are canceled', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.CANCELED },
        { id: 2, status: TransactionStatus.EXECUTED },
      ]);

      await service.cancelTransactionGroup(user as User, 1);

      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(transactionSnapshotService.captureForTransaction).not.toHaveBeenCalled();
    });

    it('should classify terminal statuses as NOT_CANCELABLE', async () => {
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.EXECUTED },
        { id: 2, status: TransactionStatus.FAILED },
        { id: 3, status: TransactionStatus.EXPIRED },
        { id: 4, status: TransactionStatus.REJECTED },
      ]);

      const result = await service.cancelTransactionGroup(user as User, 1);

      expect(result.failed).toHaveLength(4);
      for (const failure of result.failed) {
        expect(failure.code).toBe(CancelFailureCode.NOT_CANCELABLE);
      }
      expect(result.canceled).toEqual([]);
      expect(result.alreadyCanceled).toEqual([]);
    });

    it('should converge on retry after partial failure', async () => {
      // First attempt: tx 1 and 2 are cancelable, but tx 2 races to EXECUTED
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.WAITING_FOR_SIGNATURES },
        { id: 2, status: TransactionStatus.WAITING_FOR_SIGNATURES },
      ]);
      const mockRepo = mockBulkUpdate(1);
      mockRepo.find.mockResolvedValue([
        { id: 1, status: TransactionStatus.CANCELED },
        { id: 2, status: TransactionStatus.EXECUTED },
      ]);

      const firstAttempt = await service.cancelTransactionGroup(user as User, 1);

      expect(firstAttempt.canceled).toEqual([1]);
      expect(firstAttempt.failed).toHaveLength(1);

      // Second attempt: tx 1 is now CANCELED, tx 2 is EXECUTED
      mockGroupWithItems([
        { id: 1, status: TransactionStatus.CANCELED },
        { id: 2, status: TransactionStatus.EXECUTED },
      ]);

      const secondAttempt = await service.cancelTransactionGroup(user as User, 1);

      expect(secondAttempt.alreadyCanceled).toEqual([1]);
      expect(secondAttempt.failed).toEqual([
        {
          id: 2,
          code: CancelFailureCode.NOT_CANCELABLE,
          message: 'Transaction cannot be canceled in its current state.',
        },
      ]);
    });

    it('should propagate error when group is not found', async () => {
      jest
        .spyOn(service, 'getTransactionGroup')
        .mockRejectedValue(new BadRequestException('Not found'));

      await expect(service.cancelTransactionGroup(user as User, 999)).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
