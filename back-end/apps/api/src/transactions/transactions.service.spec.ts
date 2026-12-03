import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { mock, mockDeep } from 'jest-mock-extended';
import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  DataSource,
  DeepPartial,
  EntityManager,
  FindManyOptions,
  FindOptionsWhere,
  In,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import {
  AccountCreateTransaction,
  AccountDeleteTransaction,
  AccountId,
  AccountUpdateTransaction,
  Client,
  FileAppendTransaction,
  FileDeleteTransaction,
  FileId,
  FileUpdateTransaction,
  Long,
  NodeCreateTransaction,
  NodeDeleteTransaction,
  NodeUpdateTransaction,
  Key,
  KeyList,
  ContractId,
  DelegateContractId,
  PrivateKey,
  PublicKey,
  RegisteredNodeCreateTransaction,
  RegisteredNodeDeleteTransaction,
  RegisteredNodeUpdateTransaction,
  SignatureMap,
  Timestamp,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk';

import {
  emitDismissedNotifications,
  emitTransactionStatusUpdate,
  emitTransactionUpdate,
  ErrorCodes,
  ExecuteService,
  flattenKeyList,
  NatsPublisherService,
  processTransactionStatus,
  safe,
  SchedulerService,
  SqlBuilderService,
  TransactionSignatureService,
  TransactionSnapshotService,
} from '@app/common';
import {
  attachKeys,
  getClientFromNetwork,
  getTransactionSignReminderKey,
  getTransactionTypeEnumValue,
  isExpired,
  isTransactionBodyOverMaxSize,
  MirrorNetworkGRPC,
  userKeysRequiredToSign,
} from '@app/common/utils';
import {
  EntityRole,
  Transaction,
  TransactionEntity,
  TransactionObserver,
  Role,
  TransactionReviewerList,
  TransactionSigner,
  TransactionStatus,
  TransactionType,
  User,
  UserKey,
  UserStatus,
} from '@entities';

import { CancelTransactionOutcome, TransactionsService } from './transactions.service';
import { ReviewerAssignmentService, ReviewerDigestMismatchError } from './reviewer-assignment.service';
import { CreateTransactionDto } from './dto';

jest.mock(`@app/common/utils`, () => {
  const actual = jest.requireActual(`@app/common/utils`);
  return {
    ...actual,

    // Keep mocks for things you explicitly control in tests
    attachKeys: jest.fn(),
    getClientFromNetwork: jest.fn(),
    getTransactionTypeEnumValue: jest.fn(),
    isExpired: jest.fn(),
    isTransactionBodyOverMaxSize: jest.fn(),
    userKeysRequiredToSign: jest.fn(),
    getTransactionSignReminderKey: jest.fn(),
    emitTransactionStatusUpdate: jest.fn(),
    emitTransactionUpdate: jest.fn(),
    emitDismissedNotifications: jest.fn(),
    processTransactionStatus: jest.fn(),
    flattenKeyList: jest.fn(),
    safe: jest.fn(),

    // Use REAL implementations for the new node-check helpers
    getNodeAccountIdsFromClientNetwork: actual.getNodeAccountIdsFromClientNetwork,
    isTransactionValidForNodes: actual.isTransactionValidForNodes,
  };
});

class UnknownTestKey extends Key {
  override _toProtobufKey() {
    return { RSA_3072: new Uint8Array([1]) };
  }
}

describe('TransactionsService', () => {
  let service: TransactionsService;

  const transactionSnapshotService = mock<TransactionSnapshotService>();
  const reviewerAssignmentService = mock<ReviewerAssignmentService>();
  const transactionsRepo = mockDeep<Repository<Transaction>>();
  const notificationsPublisher = mock<NatsPublisherService>();
  const transactionSignatureService = mock<TransactionSignatureService>();
  const schedulerService = mock<SchedulerService>();
  const executeService = mockDeep<ExecuteService>();
  const sqlBuilderService = mockDeep<SqlBuilderService>();
  const entityManager = mockDeep<EntityManager>();
  const dataSource = mockDeep<DataSource>();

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

  const defaultPagination = {
    page: 1,
    limit: 10,
    offset: 0,
    size: 10,
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionsService,
        {
          provide: getRepositoryToken(Transaction),
          useValue: transactionsRepo,
        },
        {
          provide: NatsPublisherService,
          useValue: notificationsPublisher,
        },
        {
          provide: TransactionSignatureService,
          useValue: transactionSignatureService,
        },
        {
          provide: EntityManager,
          useValue: entityManager,
        },
        {
          provide: DataSource,
          useValue: dataSource,
        },
        {
          provide: SchedulerService,
          useValue: schedulerService,
        },
        {
          provide: SqlBuilderService,
          useValue: sqlBuilderService
        },
        {
          provide: ExecuteService,
          useValue: executeService,
        },
        {
          provide: TransactionSnapshotService,
          useValue: transactionSnapshotService,
        },
        {
          provide: ReviewerAssignmentService,
          useValue: reviewerAssignmentService,
        },
      ],
    }).compile();

    service = module.get<TransactionsService>(TransactionsService);

    jest.resetAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getTransactionById', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return transaction by id', async () => {
      const transaction: Partial<Transaction> = { id: 1 };

      jest.spyOn(transactionsRepo, 'find').mockResolvedValueOnce([transaction as Transaction]);

      await service.getTransactionById(1);

      expect(transactionsRepo.find).toHaveBeenCalledWith({
        where: { id: 1 },
        relations: { creatorKey: { user: true }, observers: true, reviewerLists: { members: { userKey: true } }, comments: true, groupItem: { group: true }},
        order: { id: 'DESC' },
      });

      expect(entityManager.find).toHaveBeenCalledWith(TransactionSigner, {
        where: {
          transaction: {
            id: transaction.id,
          },
        },
        relations: {
          userKey: true,
        },
        withDeleted: true,
      });
    });

    it('should return non canceled transaction by id', async () => {
      const transactionId = '0.0.1234@123456789.000000000';
      const transaction: Partial<Transaction> = { id: 1, transactionId, status: TransactionStatus.WAITING_FOR_SIGNATURES };
      const canceledTransaction: Partial<Transaction> = { id: 2, transactionId, status: TransactionStatus.CANCELED };

      jest.spyOn(transactionsRepo, 'find').mockResolvedValueOnce([canceledTransaction as Transaction, transaction as Transaction]);

      const id = TransactionId.fromString(transactionId);
      await service.getTransactionById(id);

      expect(transactionsRepo.find).toHaveBeenCalledWith({
        where: { transactionId: transactionId },
        relations: { creatorKey: { user: true }, observers: true, reviewerLists: { members: { userKey: true } }, comments: true, groupItem: { group: true }},
        order: { id: 'DESC' },
      });

      expect(entityManager.find).toHaveBeenCalledWith(TransactionSigner, {
        where: {
          transaction: {
            id: transaction.id,
          },
        },
        relations: {
          userKey: true,
        },
        withDeleted: true,
      });
    });

    it('should return latest canceled transaction by id', async () => {
      const transactionId = '0.0.1234@123456789.000000000';
      const canceledTransaction1: Partial<Transaction> = { id: 1, transactionId, status: TransactionStatus.CANCELED };
      const canceledTransaction2: Partial<Transaction> = { id: 2, transactionId, status: TransactionStatus.CANCELED };

      jest.spyOn(transactionsRepo, 'find').mockResolvedValueOnce([canceledTransaction2 as Transaction, canceledTransaction1 as Transaction]);

      const id = TransactionId.fromString(transactionId);
      await service.getTransactionById(id);

      expect(transactionsRepo.find).toHaveBeenCalledWith({
        where: { transactionId: transactionId },
        relations: {
          creatorKey: {
            user: true,
          },
          observers: true,
          reviewerLists: {
            members: { userKey: true },
          },
          comments: true,
          groupItem: {
            group: true
          },
        },
        order: { id: 'DESC' },
      });

      expect(entityManager.find).toHaveBeenCalledWith(TransactionSigner, {
        where: {
          transaction: {
            id: canceledTransaction2.id,
          },
        },
        relations: {
          userKey: true,
        },
        withDeleted: true,
      });
    });

    it('should return null if not transaction found', async () => {
      jest.spyOn(transactionsRepo, 'find').mockResolvedValueOnce([]);

      const result = await service.getTransactionById(1);

      expect(result).toBeNull();
    });

  });

  describe('getTransactions', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return transactions', async () => {
      const transactions: Transaction[] = [];
      const count = 0;

      const queryBuilder = {
        setFindOptions: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([transactions, count]),
      };
      transactionsRepo.createQueryBuilder.mockReturnValue(
        queryBuilder as unknown as SelectQueryBuilder<Transaction>,
      );

      const result = await service.getTransactions(user as User, defaultPagination, undefined, [
        {
          property: 'status',
          rule: 'eq',
          value: 'NEW',
        },
      ]);

      expect(transactionsRepo.createQueryBuilder).toHaveBeenCalled();
      expect(queryBuilder.setFindOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          relations: { creatorKey: true, groupItem: { group: true }},
          skip: 0,
          take: 10,
        }),
      );
      expect(result).toEqual({
        items: transactions,
        totalItems: count,
        page: defaultPagination.page,
        size: defaultPagination.size,
      });
    });
  });

  describe('getHistoryTransactions', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return history transactions', async () => {
      const transactions: Transaction[] = [];
      const count = 0;

      transactionsRepo.findAndCount.mockResolvedValue([transactions, count]);

      const result = await service.getHistoryTransactions(user as User, defaultPagination);

      expect(transactionsRepo.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          relations: { groupItem: { group: true }},
          skip: defaultPagination.offset,
          take: defaultPagination.limit,
        }),
      );
      expect(result).toEqual({
        items: transactions,
        totalItems: count,
        page: defaultPagination.page,
        size: defaultPagination.size,
      });
    });
  });

  describe('getTransactionsToSign', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return empty array if user has no keys', async () => {
      jest.mocked(attachKeys).mockImplementationOnce(async (user: User) => {
        user.keys = [];
      });

      const result = await service.getTransactionsToSign(user as User, {
        page: 1,
        limit: 10,
        size: 10,
        offset: 0,
      });

      expect(result.items).toHaveLength(0);
      expect(result.totalItems).toBe(0);
    });

    it('should handle no transactions to sign', async () => {
      entityManager.find.mockReturnValue(Promise.resolve([{ id: 1 }]));
      transactionsRepo.find.mockReturnValue(Promise.resolve([]));

      const result = await service.getTransactionsToSign(userWithKeys, {
        page: 1,
        limit: 10,
        size: 10,
        offset: 0,
      });
      expect(result.items).toHaveLength(0);
      expect(result.totalItems).toBe(0);
    });

    it('should return transactions requiring signature', async () => {
      entityManager.find.mockReturnValue(Promise.resolve([{ id: 1 }]));
      transactionsRepo.find.mockResolvedValue([{ id: 1, name: 'Transaction 1' }] as Transaction[]);

      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([1]);

      const result = await service.getTransactionsToSign(userWithKeys, {
        page: 1,
        limit: 10,
        size: 10,
        offset: 0,
      });

      expect(result.items).toHaveLength(1);
      expect(result.totalItems).toBe(1);
    });

    it('should hande an error and return the rest of the transactions', async () => {
      entityManager.find.mockReturnValue(Promise.resolve([{ id: 1 }, { id: 2 }]));
      transactionsRepo.find.mockResolvedValue([
        { id: 1, name: 'Transaction 1' },
        { id: 2, name: 'Transaction 2' },
      ] as Transaction[]);

      (userKeysRequiredToSign as jest.Mock)
        .mockResolvedValueOnce([1])
        .mockRejectedValueOnce(new Error('Error'));

      const result = await service.getTransactionsToSign(userWithKeys, {
        page: 1,
        limit: 10,
        size: 10,
        offset: 0,
      });

      expect(result.items).toHaveLength(1);
      expect(result.totalItems).toBe(1);
    });
  });

  const userKeys: UserKey[] = [
    {
      id: 1,
      publicKey: '61f37fc1bbf3ff4453712ee6a305c5c7255955f7889ec3bf30426f1863158ef4',
      mnemonicHash: 'hash',
      userId: 1,
      index: 1,
      user: user as User,
      createdTransactions: [],
      signedTransactions: [],
      deletedAt: null,
    },
  ];

  describe('createTransaction', () => {
    const transactionEntityManger = mockDeep<EntityManager>();
    let saveMock: jest.Mock<Promise<any>, any[]>;

    beforeEach(() => {
      jest.resetAllMocks();
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });

      saveMock = jest.fn().mockImplementation(async (entityOrTarget: any, data?: any) => {
        const items = Array.isArray(data) ? data : Array.isArray(entityOrTarget) ? entityOrTarget : [entityOrTarget];
        items.forEach((d: any, i: number) => {
          if (!d.id) d.id = i + 1;
          if (!d.validStart) d.validStart = d.validStart ?? new Date();
        });
        return Array.isArray(data) ? items : items[0];
      });
      transactionEntityManger.save = saveMock as any;
      transactionEntityManger.create = jest.fn().mockImplementation((_entity: any, data: any) => ({ ...data })) as any;

      entityManager.transaction.mockImplementation(async (arg1?: any, arg2?: any) => {
        const cb = typeof arg1 === 'function' ? arg1 : typeof arg2 === 'function' ? arg2 : undefined;
        if (!cb) throw new Error('No transaction callback provided in mock');
        return cb(transactionEntityManger);
      });
    });

    it('should return empty array if dto is empty', async () => {
      const result = await service.createTransactions([] as CreateTransactionDto[], user as User);
      expect(result).toHaveLength(0);
      expect(attachKeys).not.toHaveBeenCalled();
    });

    it('should create a transaction', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
        reminderMillisecondsBefore: 60 * 1_000,
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      transactionsRepo.create.mockImplementationOnce(
        ((input: DeepPartial<Transaction>) => ({ ...input }) as Transaction) as any,
      );
      jest.mocked(getTransactionSignReminderKey).mockReturnValueOnce('transaction:sign:1');

      await service.createTransaction(dto, user as User);

      expect(saveMock).toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{ entityId: 1 }],
      );
      expect(schedulerService.addReminder).toHaveBeenCalledWith(
        `transaction:sign:1`,
        expect.any(Date),
      );

      client.close();
    });

    it('should store the exact signed bytes as the unsigned transaction bytes', async () => {
      const client = Client.forTestnet();
      const sdkTransaction = new AccountCreateTransaction()
        .setTransactionId(
          new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
        )
        .freezeWith(client);

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      transactionsRepo.create.mockImplementationOnce(
        ((input: DeepPartial<Transaction>) => ({ ...input }) as Transaction) as any,
      );

      await service.createTransaction(dto, user as User);

      expect(transactionsRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ unsignedTransactionBytes: dto.transactionBytes }),
      );

      client.close();
    });

    it('should create a manual transaction', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
        isManual: true,
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      transactionsRepo.create.mockImplementationOnce(
        ((input: DeepPartial<Transaction>) => ({ ...input }) as Transaction) as any,
      );
      transactionsRepo.save.mockImplementationOnce((async (t: Transaction) => {
        t.id = 1;
        return t;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(transactionsRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ isManual: true }),
      );
      expect(saveMock).toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{ entityId: 1 }],
      );


      client.close();
    });

    it('should throw if transaction already exists', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);

      transactionsRepo.find.mockResolvedValueOnce([{ transactionId: '0.0.1@123' } as any]);

      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.TEX);

      client.close();
    });

    it.skip('should throw on transaction create if transaction creator not same', async () => {
      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from('as'),
        creatorKeyId: 2,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(
        "Creator key doesn't belong to the user",
      );
    });

    it('should throw on transaction create if invalid signature', async () => {
      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from('0x1234acf12e'),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(false);

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.SNMP);
    });

    it('should throw on transaction create if expired', async () => {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(oneDayAgo)),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(true);

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.TE);
    });

    it('should throw on transaction create if save fails', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      transactionsRepo.save.mockRejectedValueOnce(new Error('Failed to save'));

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.FST);

      client.close();
    });

    it('should throw on transaction create if transaction over max size', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(true);

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.TOS);

      client.close();
    });

    it('should wrap unexpected errors with annotated BadRequestException', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );

      const dto: CreateTransactionDto = {
        name: 'Transaction X',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      // ensure attachKeys populates keys so code reaches the try block
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });

      // return a valid client so the code enters the try block
      const client = Client.forTestnet();
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);

      // make signature & other validators pass so validation does not throw
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);

      // force an unexpected error inside the try by making the repo check fail
      transactionsRepo.find.mockRejectedValueOnce(new Error('unexpected failure'));

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(
        'An unexpected error occurred while creating transactions: unexpected failure',
      );

      client.close();
    });

    it('should throw if creator key not found', async () => {
      // prepare a minimal SDK transaction so validate path runs
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(TransactionId.generate('0.0.1'));
      const dto: CreateTransactionDto = {
        mirrorNetwork: 'testnet',
        creatorKeyId: 9999, // id that does not exist on the user
        transactionBytes: sdkTransaction.toBytes(),
        signature: Buffer.from('00'),
        transactionId: sdkTransaction.transactionId!.toString(),
      } as any;

      const client = Client.forTestnet();

      // ensure attachKeys leaves the user with no keys so creatorKey is not found
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = [];
      });

      // return a valid client so createTransactions proceeds to validation
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);

      await expect(service.createTransaction(dto as CreateTransactionDto, user as User)).rejects.toThrow(
        `Creator key ${dto.creatorKeyId} not found`,
      );

      client.close();
    });

    it('should set transaction status to READY_FOR_REVIEW when reviewer assignment returns true', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );
      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };
      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => { usr.keys = userKeys; });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      transactionsRepo.create.mockImplementationOnce(
        ((input: DeepPartial<Transaction>) => ({ ...input }) as Transaction) as any,
      );
      reviewerAssignmentService.assign.mockResolvedValueOnce(true);

      await service.createTransaction(dto, user as User);

      const readyForReviewSave = (saveMock.mock.calls as any[]).find(
        ([entity, data]) => entity === Transaction && data?.status === TransactionStatus.READY_FOR_REVIEW,
      );
      expect(readyForReviewSave).toBeDefined();

      client.close();
    });

    it('should fail transaction creation when reviewer assignment throws', async () => {
      const sdkTransaction = new AccountCreateTransaction().setTransactionId(
        new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())),
      );
      const dto: CreateTransactionDto = {
        name: 'Transaction 1',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };
      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => { usr.keys = userKeys; });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      transactionsRepo.create.mockImplementationOnce(
        ((input: DeepPartial<Transaction>) => ({ ...input }) as Transaction) as any,
      );
      reviewerAssignmentService.assign.mockRejectedValueOnce(new Error('assignment failure'));

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow();

      client.close();
    });

    describe('reviewer digest, ad-hoc reviewers and observers', () => {
      const makeDto = (overrides: Partial<CreateTransactionDto> = {}, accountId = '0.0.1'): CreateTransactionDto => {
        const sdkTransaction = new AccountCreateTransaction().setTransactionId(
          new TransactionId(AccountId.fromString(accountId), Timestamp.fromDate(new Date())),
        );
        return {
          name: 'Transaction 1',
          description: 'Description',
          transactionBytes: Buffer.from(sdkTransaction.toBytes()),
          creatorKeyId: 1,
          signature: Buffer.from('0xabc02'),
          mirrorNetwork: 'testnet',
          ...overrides,
        };
      };

      let client: Client;

      const arrange = () => {
        client = Client.forTestnet();
        jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => { usr.keys = userKeys; });
        jest.spyOn(PublicKey.prototype, 'verify').mockReturnValue(true);
        jest.mocked(isExpired).mockReturnValue(false);
        jest.mocked(isTransactionBodyOverMaxSize).mockReturnValue(false);
        transactionsRepo.find.mockResolvedValue([]);
        jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValue(MirrorNetworkGRPC.TESTNET);
        jest.mocked(getClientFromNetwork).mockResolvedValue(client);
        transactionsRepo.create.mockImplementation(((input: DeepPartial<Transaction>) => ({ ...input })) as any);
        reviewerAssignmentService.assign.mockResolvedValue(false);
      };

      const savedWith = (entity: unknown) =>
        (saveMock.mock.calls as any[]).filter(([e]) => e === entity);

      afterEach(() => client?.close());

      it('passes the digest to reviewer assignment', async () => {
        arrange();
        await service.createTransaction(makeDto({ reviewerDigest: 'abc' }), user as User);

        expect(reviewerAssignmentService.assign).toHaveBeenCalledWith(
          expect.any(Number), undefined, 'testnet', transactionEntityManger, 'abc',
        );
      });

      it('skips the digest check when none is sent', async () => {
        arrange();
        await service.createTransaction(makeDto(), user as User);

        expect(reviewerAssignmentService.assign).toHaveBeenCalledWith(
          expect.any(Number), undefined, 'testnet', transactionEntityManger, undefined,
        );
      });

      it('throws 409 with the current groups and digest on a digest mismatch, writing nothing further', async () => {
        arrange();
        const groups = [{ id: 1, name: 'G', description: null, threshold: 1, members: [] }];
        entityManager.find
          .mockResolvedValueOnce([{ id: 2 }, { id: 3 }] as any) // users
          .mockResolvedValueOnce([{ id: 20, userId: 2 }] as any); // keys
        reviewerAssignmentService.assign.mockRejectedValueOnce(new ReviewerDigestMismatchError(groups, 'new'));

        const error = await service
          .createTransaction(
            makeDto({
              reviewerDigest: 'old',
              reviewers: { members: [{ userId: 2, userKeyId: 20 }] },
              observerUsers: [{ userId: 3 }],
            }),
            user as User,
          )
          .catch(e => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error.getResponse()).toEqual(
          expect.objectContaining({
            statusCode: 409,
            code: 'REVIEWERS_CHANGED',
            mismatches: [{ index: 0, groups, digest: 'new' }],
          }),
        );
        expect(reviewerAssignmentService.assignAdHoc).not.toHaveBeenCalled();
        expect(savedWith(TransactionObserver)).toHaveLength(0);
        expect(
          (saveMock.mock.calls as any[]).some(([e, d]) => e === Transaction && d?.status === TransactionStatus.READY_FOR_REVIEW),
        ).toBe(false);
      });

      it('reports every stale item in a batch', async () => {
        arrange();
        reviewerAssignmentService.assign
          .mockRejectedValueOnce(new ReviewerDigestMismatchError([], 'd0'))
          .mockResolvedValueOnce(false)
          .mockRejectedValueOnce(new ReviewerDigestMismatchError([], 'd2'));

        const error = await service
          .createTransactions(
            [
              makeDto({ reviewerDigest: 'x' }, '0.0.1'),
              makeDto({ reviewerDigest: 'y' }, '0.0.2'),
              makeDto({ reviewerDigest: 'z' }, '0.0.3'),
            ],
            user as User,
          )
          .catch(e => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error.getResponse().mismatches.map((m: any) => [m.index, m.digest])).toEqual([
          [0, 'd0'],
          [2, 'd2'],
        ]);
      });

      it('applies ad-hoc reviewers and observers only to the item that sent them', async () => {
        arrange();
        entityManager.find
          .mockResolvedValueOnce([{ id: 2 }, { id: 5 }] as any) // users across the batch
          .mockResolvedValueOnce([{ id: 20, userId: 2 }] as any); // keys
        const reviewers = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };

        await service.createTransactions(
          [
            makeDto({ observerUsers: [{ userId: 5 }] }, '0.0.1'),
            makeDto({ reviewers }, '0.0.2'),
            makeDto({}, '0.0.3'),
          ],
          user as User,
        );

        // saved transactions get ids 1, 2, 3 in order
        expect(reviewerAssignmentService.assignAdHoc).toHaveBeenCalledTimes(1);
        expect(reviewerAssignmentService.assignAdHoc).toHaveBeenCalledWith(2, reviewers, transactionEntityManger);
        const observerSaves = savedWith(TransactionObserver);
        expect(observerSaves).toHaveLength(1);
        expect(observerSaves[0][1]).toEqual([expect.objectContaining({ userId: 5, transactionId: 1 })]);
        const readyForReview = (saveMock.mock.calls as any[])
          .filter(([e, d]) => e === Transaction && d?.status === TransactionStatus.READY_FOR_REVIEW)
          .map(([, d]) => d.id);
        expect(readyForReview).toEqual([2]);
      });

      it('rejects the whole batch if one item has a reviewer key that is not the user\'s', async () => {
        arrange();
        entityManager.find
          .mockResolvedValueOnce([{ id: 2 }] as any)
          .mockResolvedValueOnce([{ id: 20, userId: 99 }] as any);

        await expect(
          service.createTransactions(
            [makeDto({}, '0.0.1'), makeDto({ reviewers: { members: [{ userId: 2, userKeyId: 20 }] } }, '0.0.2')],
            user as User,
          ),
        ).rejects.toThrow(ErrorCodes.KNF);
        expect(saveMock).not.toHaveBeenCalled();
      });

      it('does not swallow other reviewer assignment errors as a 409', async () => {
        arrange();
        reviewerAssignmentService.assign.mockRejectedValueOnce(new Error('boom'));

        const error = await service.createTransaction(makeDto({ reviewerDigest: 'x' }), user as User).catch(e => e);

        expect(error).toBeInstanceOf(BadRequestException);
      });

      it('creates the ad-hoc reviewer list and moves to READY_FOR_REVIEW even with no auto-matched group', async () => {
        arrange();
        entityManager.find
          .mockResolvedValueOnce([{ id: 2 }] as any) // users
          .mockResolvedValueOnce([{ id: 20, userId: 2 }] as any); // keys
        const reviewers = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };

        await service.createTransaction(makeDto({ reviewers }), user as User);

        expect(reviewerAssignmentService.assignAdHoc).toHaveBeenCalledWith(
          expect.any(Number), reviewers, transactionEntityManger,
        );
        expect(
          (saveMock.mock.calls as any[]).some(([e, d]) => e === Transaction && d?.status === TransactionStatus.READY_FOR_REVIEW),
        ).toBe(true);
      });

      it('creates observers in the same transaction, defaulting the role to FULL', async () => {
        arrange();
        entityManager.find.mockResolvedValueOnce([{ id: 5 }, { id: 6 }] as any);

        await service.createTransaction(
          makeDto({ observerUsers: [{ userId: 5 }, { userId: 6, role: Role.STATUS }] }),
          user as User,
        );

        const [[, observers]] = savedWith(TransactionObserver);
        expect(observers).toEqual([
          expect.objectContaining({ userId: 5, role: Role.FULL }),
          expect.objectContaining({ userId: 6, role: Role.STATUS }),
        ]);
        expect(observers.every((o: any) => o.transactionId === 1)).toBe(true);
      });

      it('deduplicates an observer repeated with the same role', async () => {
        arrange();
        entityManager.find.mockResolvedValueOnce([{ id: 5 }] as any);

        await service.createTransaction(
          makeDto({ observerUsers: [{ userId: 5 }, { userId: 5, role: Role.FULL }] }),
          user as User,
        );

        const [[, observers]] = savedWith(TransactionObserver);
        expect(observers).toHaveLength(1);
      });

      it('rejects the same observer listed with different roles', async () => {
        arrange();

        await expect(
          service.createTransaction(
            makeDto({ observerUsers: [{ userId: 5, role: Role.STATUS }, { userId: 5 }] }),
            user as User,
          ),
        ).rejects.toThrow(ErrorCodes.OCR);
        expect(saveMock).not.toHaveBeenCalled();
      });

      it('writes no observers when none are sent', async () => {
        arrange();
        await service.createTransaction(makeDto(), user as User);

        expect(savedWith(TransactionObserver)).toHaveLength(0);
        expect(entityManager.find).not.toHaveBeenCalled();
      });

      it.each([
        ['duplicate reviewers', { members: [{ userId: 2, userKeyId: 20 }, { userId: 2, userKeyId: 21 }] }, 'RGDM'],
        ['a threshold above the member count', { members: [{ userId: 2, userKeyId: 20 }], threshold: 2 }, 'RGMT'],
      ])('rejects %s before writing anything', async (_label, reviewers, code) => {
        arrange();

        await expect(service.createTransaction(makeDto({ reviewers }), user as User)).rejects.toThrow(code);
        expect(saveMock).not.toHaveBeenCalled();
      });

      it('rejects a reviewer or observer user that does not exist', async () => {
        arrange();
        entityManager.find.mockResolvedValueOnce([{ id: 2 }] as any); // 3 requested, 1 found

        await expect(
          service.createTransaction(
            makeDto({ reviewers: { members: [{ userId: 2, userKeyId: 20 }] }, observerUsers: [{ userId: 3 }] }),
            user as User,
          ),
        ).rejects.toThrow('UNF');
        expect(saveMock).not.toHaveBeenCalled();
      });

      it('rejects a reviewer key that is missing or belongs to another user', async () => {
        arrange();
        entityManager.find
          .mockResolvedValueOnce([{ id: 2 }] as any)
          .mockResolvedValueOnce([{ id: 20, userId: 99 }] as any);

        await expect(
          service.createTransaction(makeDto({ reviewers: { members: [{ userId: 2, userKeyId: 20 }] } }), user as User),
        ).rejects.toThrow('KNF');
        expect(saveMock).not.toHaveBeenCalled();
      });
    });

    it('should extract publicKeys from AccountUpdateTransaction with new key', async () => {
      const newKey = PrivateKey.generateECDSA().publicKey;
      const sdkTransaction = new AccountUpdateTransaction()
        .setTransactionId(new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())))
        .setKey(newKey);

      const dto: CreateTransactionDto = {
        name: 'Account Update',
        description: 'Update account key',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(getTransactionTypeEnumValue).mockReturnValueOnce(TransactionType.ACCOUNT_UPDATE);
      jest.mocked(flattenKeyList).mockReturnValueOnce([newKey]);

      let capturedTransaction: any;
      transactionsRepo.create.mockImplementationOnce(((input: DeepPartial<Transaction>) => {
        capturedTransaction = input;
        return { ...input } as Transaction;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(capturedTransaction.publicKeys).toBeDefined();
      expect(capturedTransaction.publicKeys).toContain(newKey.toStringRaw());
      expect(capturedTransaction.publicKeys).toHaveLength(1);

      client.close();
    });

    it('should extract publicKeys from NodeUpdateTransaction with admin key', async () => {
      const adminKey = PrivateKey.generateECDSA().publicKey;
      const sdkTransaction = new NodeUpdateTransaction()
        .setTransactionId(new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())))
        .setAdminKey(adminKey)
        .setNodeId(Long.fromInt(1));

      const dto: CreateTransactionDto = {
        name: 'Node Update',
        description: 'Update node admin key',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(getTransactionTypeEnumValue).mockReturnValueOnce(TransactionType.NODE_UPDATE);
      jest.mocked(flattenKeyList).mockReturnValueOnce([adminKey]);

      let capturedTransaction: any;
      transactionsRepo.create.mockImplementationOnce(((input: DeepPartial<Transaction>) => {
        capturedTransaction = input;
        return { ...input } as Transaction;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(capturedTransaction.publicKeys).toBeDefined();
      expect(capturedTransaction.publicKeys).toContain(adminKey.toStringRaw());
      expect(capturedTransaction.publicKeys).toHaveLength(1);

      client.close();
    });

    it('should extract publicKeys from NodeCreateTransaction with admin key', async () => {
      const adminKey = PrivateKey.generateECDSA().publicKey;
      const sdkTransaction = new NodeCreateTransaction()
        .setTransactionId(new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())))
        .setAdminKey(adminKey)
        .setAccountId(AccountId.fromString('0.0.100'));

      const dto: CreateTransactionDto = {
        name: 'Node Create',
        description: 'Create node with admin key',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(getTransactionTypeEnumValue).mockReturnValueOnce(TransactionType.NODE_CREATE);
      jest.mocked(flattenKeyList).mockReturnValueOnce([adminKey]);

      let capturedTransaction: any;
      transactionsRepo.create.mockImplementationOnce(((input: DeepPartial<Transaction>) => {
        capturedTransaction = input;
        return { ...input } as Transaction;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(capturedTransaction.publicKeys).toBeDefined();
      expect(capturedTransaction.publicKeys).toContain(adminKey.toStringRaw());
      expect(capturedTransaction.publicKeys).toHaveLength(1);

      client.close();
    });

    it('should extract publicKeys from RegisteredNodeCreateTransaction with admin key', async () => {
      const adminKey = PrivateKey.generateECDSA().publicKey;
      const sdkTransaction = new RegisteredNodeCreateTransaction()
        .setTransactionId(new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())))
        .setAdminKey(adminKey);

      const dto: CreateTransactionDto = {
        name: 'Registered Node Create',
        description: 'Create registered node with admin key',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(getTransactionTypeEnumValue).mockReturnValueOnce(TransactionType.REGISTERED_NODE_CREATE);
      jest.mocked(flattenKeyList).mockReturnValueOnce([adminKey]);

      let capturedTransaction: any;
      transactionsRepo.create.mockImplementationOnce(((input: DeepPartial<Transaction>) => {
        capturedTransaction = input;
        return { ...input } as Transaction;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(capturedTransaction.publicKeys).toBeDefined();
      expect(capturedTransaction.publicKeys).toContain(adminKey.toStringRaw());
      expect(capturedTransaction.publicKeys).toHaveLength(1);

      client.close();
    });

    it('should set publicKeys to null for transactions without new keys', async () => {
      const sdkTransaction = new AccountCreateTransaction()
        .setTransactionId(new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())));

      const dto: CreateTransactionDto = {
        name: 'Transaction without new key',
        description: 'Description',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(getTransactionTypeEnumValue).mockReturnValueOnce(TransactionType.ACCOUNT_CREATE);

      let capturedTransaction: any;
      transactionsRepo.create.mockImplementationOnce(((input: DeepPartial<Transaction>) => {
        capturedTransaction = input;
        return { ...input } as Transaction;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(capturedTransaction.publicKeys).toBeNull();

      client.close();
    });

    it('should handle key extraction errors gracefully and set publicKeys to null', async () => {
      const sdkTransaction = new AccountUpdateTransaction()
        .setTransactionId(new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date())))
        .setKey(PrivateKey.generateECDSA().publicKey);

      const dto: CreateTransactionDto = {
        name: 'Account Update',
        description: 'Update with error',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      };

      const client = Client.forTestnet();

      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });
      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);
      transactionsRepo.find.mockResolvedValueOnce([]);
      jest.spyOn(MirrorNetworkGRPC, 'fromBaseURL').mockReturnValueOnce(MirrorNetworkGRPC.TESTNET);
      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(getTransactionTypeEnumValue).mockReturnValueOnce(TransactionType.ACCOUNT_UPDATE);

      // Mock console.error to avoid polluting test output
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();

      // Force flattenKeyList or key extraction to throw
      jest.spyOn(Object.getPrototypeOf(sdkTransaction), 'key', 'get').mockImplementation(() => {
        throw new Error('Key extraction failed');
      });

      let capturedTransaction: any;
      transactionsRepo.create.mockImplementationOnce(((input: DeepPartial<Transaction>) => {
        capturedTransaction = input;
        return { ...input } as Transaction;
      }) as any);

      await service.createTransaction(dto, user as User);

      expect(capturedTransaction.publicKeys).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
      client.close();
    });

    it('should throw TNVN if transaction has a single invalid node (0.0.1)', async () => {
      const client = Client.forTestnet();

      const sdkTransaction = new AccountCreateTransaction()
        .setTransactionId(TransactionId.generate('0.0.1'))
        .setNodeAccountIds([AccountId.fromString('0.0.1')]);

      const dto: CreateTransactionDto = {
        name: 'tx',
        description: 'desc',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      } as any;

      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });

      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);

      // await expect(service.createTransaction(dto as CreateTransactionDto, user as User)).rejects.toThrow(
      //   `Creator key ${dto.creatorKeyId} not found`,
      // );

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.TNVN);

      client.close();
    });

    it('should throw TNVN if transaction has any invalid nodes (0.0.1, 0.0.3)', async () => {
      const client = Client.forTestnet();

      const sdkTransaction = new AccountCreateTransaction()
        .setTransactionId(TransactionId.generate('0.0.1'))
        .setNodeAccountIds([AccountId.fromString('0.0.1'), AccountId.fromString('0.0.3')]);

      const dto: CreateTransactionDto = {
        name: 'tx',
        description: 'desc',
        transactionBytes: Buffer.from(sdkTransaction.toBytes()),
        creatorKeyId: 1,
        signature: Buffer.from('0xabc02'),
        mirrorNetwork: 'testnet',
      } as any;

      jest.mocked(getClientFromNetwork).mockResolvedValueOnce(client);
      jest.mocked(attachKeys).mockImplementationOnce(async (usr: User) => {
        usr.keys = userKeys;
      });

      jest.spyOn(PublicKey.prototype, 'verify').mockReturnValueOnce(true);
      jest.mocked(isExpired).mockReturnValueOnce(false);
      jest.mocked(isTransactionBodyOverMaxSize).mockReturnValueOnce(false);

      await expect(service.createTransaction(dto, user as User)).rejects.toThrow(ErrorCodes.TNVN);

      client.close();
    });
  });

  describe('importSignatures', () => {
    let sdkTransaction: AccountCreateTransaction;

    const transactionId = 3;
    const privateKey = PrivateKey.generateECDSA();

    const userWithKeys = {
      ...user,
      keys: [
        { id: 1, publicKey: privateKey.publicKey.toStringRaw(), mnemonicHash: 'hash' },
      ],
    } as User;

    /* Helpers that mirror the real typeorm chain calls used in importSignatures. */
    const makeFindDispatcher = (transactions: unknown[], userKeys: unknown[] = [], existingSigners: unknown[] = []) => {
      // verifyAccess requires observers and reviewerLists to be loaded; these tests
      // don't exercise observer/reviewer access, so default both to "loaded, empty"
      // rather than editing every fixture.
      const withRelationsLoaded = transactions.map(t => {
        if (!t || typeof t !== 'object') return t;
        const patch: Record<string, unknown> = {};
        if (!('observers' in t)) patch.observers = [];
        if (!('reviewerLists' in t)) patch.reviewerLists = [];
        return Object.keys(patch).length ? { ...t, ...patch } : t;
      });
      return (entity: unknown) => {
        if (entity === Transaction) return Promise.resolve(withRelationsLoaded);
        if (entity === TransactionSigner) return Promise.resolve(existingSigners);
        if (entity === UserKey) return Promise.resolve(userKeys);
        return Promise.resolve([]);
      };
    };

    type UpdateQb = {
      update: jest.Mock;
      set: jest.Mock;
      where: jest.Mock;
      setParameters: jest.Mock;
      execute: jest.Mock;
    };
    type InsertQb = {
      insert: jest.Mock;
      into: jest.Mock;
      values: jest.Mock;
      execute: jest.Mock;
    };

    const makeUpdateQb = (execute: jest.Mock = jest.fn().mockResolvedValue(undefined)): UpdateQb => ({
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      execute,
    });

    const makeInsertQb = (execute: jest.Mock = jest.fn().mockResolvedValue(undefined)): InsertQb => ({
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      execute,
    });

    type TxManager = {
      createQueryBuilder: jest.Mock;
      query: jest.Mock;
    };

    const makeTxManager = (queryResult: unknown = [[], 0]): TxManager => ({
      createQueryBuilder: jest.fn(),
      query: jest.fn().mockResolvedValue(queryResult),
    });

    const stubTransaction = (manager: TxManager) => {
      (dataSource.transaction as unknown as jest.Mock).mockImplementation(
        async (arg1: unknown, arg2?: unknown) => {
          const callback = typeof arg1 === 'function' ? arg1 : arg2;
          return (callback as (m: TxManager) => unknown)(manager);
        },
      );
    };

    const stubTransactionReject = (err: Error) => {
      (dataSource.transaction as unknown as jest.Mock).mockRejectedValue(err);
    };

    beforeEach(async () => {
      sdkTransaction = new AccountCreateTransaction()
        .setTransactionId(TransactionId.generate('0.0.2'))
        .setNodeAccountIds([AccountId.fromString('0.0.3')])
        .freeze();

      jest.resetAllMocks();
    });

    const mockValidatedKeys = (newPublicKeys: PublicKey[], allPublicKeys: PublicKey[] = newPublicKeys) => {
      jest.mocked(safe).mockReturnValue({
        data: { newPublicKeys, allPublicKeys },
      });
    };


    it('rejects unreviewable keys before signature import can persist them', async () => {
      const crafted = new AccountCreateTransaction()
        .setKey(new KeyList([privateKey.publicKey, new UnknownTestKey()], 1))
        .setTransactionId(TransactionId.generate('0.0.2'))
        .setNodeAccountIds([AccountId.fromString('0.0.3')]).freeze();
      const originalBytes = Buffer.from(crafted.toBytes());
      const transaction = { id: transactionId, transactionBytes: originalBytes, status: TransactionStatus.WAITING_FOR_SIGNATURES };
      await crafted.sign(privateKey);
      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);
      jest.spyOn(service, 'verifyAccess').mockResolvedValue(true);
      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: crafted.getSignatures() }], userWithKeys,
      );
      expect(result).toEqual([expect.objectContaining({ id: transactionId, error: expect.stringContaining('Unsupported key type') })]);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(transaction.transactionBytes).toEqual(originalBytes);
    });

    it.each([ContractId, DelegateContractId])('should import signatures with reviewable contract keys (%p)', async Type => {
      sdkTransaction = new AccountCreateTransaction()
        .setKey(new KeyList([privateKey.publicKey, Type.fromString('0.0.456')], 1))
        .setTransactionId(TransactionId.generate('0.0.2'))
        .setNodeAccountIds([AccountId.fromString('0.0.3')]).freeze();
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = {
        id: 42,
        userId: 7,
        publicKey: privateKey.publicKey.toStringRaw(),
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      /* Simulate threshold met: status flips to WAITING_FOR_EXECUTION. */
      jest
        .mocked(processTransactionStatus)
        .mockResolvedValue(new Map([[transactionId, TransactionStatus.WAITING_FOR_EXECUTION]]));

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys
      );

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(updateQb.update).toHaveBeenCalledWith(Transaction);
      expect(updateQb.set).toHaveBeenCalledWith({
        transactionBytes: expect.any(Function),
        updatedAt: expect.any(Function),
      });
      /* Invoke the SQL fragments so the arrow function bodies run and we can
         assert the CASE expression and updatedAt have the correct shape. */
      const setArg = updateQb.set.mock.calls[0][0] as {
        transactionBytes: () => string;
        updatedAt: () => string;
      };
      expect(setArg.transactionBytes()).toBe('CASE id WHEN :id0 THEN :bytes0::bytea END');
      expect(setArg.updatedAt()).toBe('NOW()');
      expect(updateQb.where).toHaveBeenCalledWith('id IN (:...ids)', { ids: [transactionId] });
      expect(updateQb.execute).toHaveBeenCalled();

      /* New signer row inserted so the key owner is recognised as a participant. */
      expect(insertQb.into).toHaveBeenCalledWith(TransactionSigner);
      expect(insertQb.values).toHaveBeenCalledWith([
        { userId: 7, transactionId, userKeyId: 42, recorderId: userWithKeys.id, tool: 'api', version: null },
      ]);
      expect(insertQb.execute).toHaveBeenCalled();

      /* Status recomputation so threshold-met transitions to WAITING_FOR_EXECUTION. */
      expect(processTransactionStatus).toHaveBeenCalledWith(
        transactionsRepo,
        transactionSignatureService,
        [expect.objectContaining({ id: transactionId })],
      );

      expect(result).toEqual([{ id: transactionId }]);
      /* Payload shape matches SignersService.updateStatusesAndNotify — no additionalData. */
      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{ entityId: transactionId }],
      );
      expect(emitTransactionUpdate).not.toHaveBeenCalled();
    });

    it('should skip inserting a signer row if one already exists for the key', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const existingSigner = { transactionId, userKeyId: 42 };
      const matchingUserKey = {
        id: 42,
        userId: 7,
        publicKey: privateKey.publicKey.toStringRaw(),
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(
        makeFindDispatcher([transaction], [matchingUserKey], [existingSigner]) as any,
      );

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(insertQb.execute).not.toHaveBeenCalled();
    });

    it('should update bytes but skip signer insert when no UserKey matches the imported public key', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      /* UserKey find returns empty — the signature is cryptographically valid but its
         public key isn't owned by anyone we know about. We still update the tx bytes. */
      entityManager.find.mockImplementation(makeFindDispatcher([transaction], []) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(updateQb.execute).toHaveBeenCalled();
      expect(insertQb.execute).not.toHaveBeenCalled();
      expect(manager.query).not.toHaveBeenCalled();
      expect(result).toEqual([{ id: transactionId }]);
    });

    it('should insert signer rows for every owner when multiple UserKeys match', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const secondKey = PrivateKey.generateECDSA();
      const userKeys = [
        { id: 42, userId: 7, publicKey: privateKey.publicKey.toStringRaw() },
        { id: 43, userId: 9, publicKey: secondKey.publicKey.toStringRaw() },
      ];
      await sdkTransaction.sign(privateKey);
      await sdkTransaction.sign(secondKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], userKeys) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey, secondKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(insertQb.values).toHaveBeenCalledWith([
        { userId: 7, transactionId, userKeyId: 42, recorderId: userWithKeys.id, tool: 'api', version: null },
        { userId: 9, transactionId, userKeyId: 43, recorderId: userWithKeys.id, tool: 'api', version: null },
      ]);
    });

    it('should insert signer rows for every UserKey when two rows share the same publicKey', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      // UserKey.publicKey is indexed but not unique; both rows must surface.
      const sharedPublicKey = privateKey.publicKey.toStringRaw();
      const userKeys = [
        { id: 42, userId: 7, publicKey: sharedPublicKey },
        { id: 43, userId: 9, publicKey: sharedPublicKey },
      ];
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], userKeys) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(insertQb.values).toHaveBeenCalledWith(
        expect.arrayContaining([
          { userId: 7, transactionId, userKeyId: 42, recorderId: userWithKeys.id, tool: 'api', version: null },
          { userId: 9, transactionId, userKeyId: 43, recorderId: userWithKeys.id, tool: 'api', version: null },
        ]),
      );
    });

    it('should issue a single UserKey lookup across multiple DTOs', async () => {
      const txA = {
        id: 10,
        transactionId: '0.0.2@111.0',
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
        observers: [],
        reviewerLists: [],
      };
      const txB = {
        id: 11,
        transactionId: '0.0.2@222.0',
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
        observers: [],
        reviewerLists: [],
      };
      const secondKey = PrivateKey.generateECDSA();
      const userKeys = [
        { id: 42, userId: 7, publicKey: privateKey.publicKey.toStringRaw() },
        { id: 43, userId: 9, publicKey: secondKey.publicKey.toStringRaw() },
      ];
      await sdkTransaction.sign(privateKey);
      await sdkTransaction.sign(secondKey);

      let userKeyFindCalls = 0;
      entityManager.find.mockImplementation(((entity: unknown) => {
        if (entity === Transaction) return Promise.resolve([txA, txB]);
        if (entity === TransactionSigner) return Promise.resolve([]);
        if (entity === UserKey) {
          userKeyFindCalls++;
          return Promise.resolve(userKeys);
        }
        return Promise.resolve([]);
      }) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey, secondKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      await service.importSignatures(
        [
          { id: txA.id, signatureMap: sdkTransaction.getSignatures() },
          { id: txB.id, signatureMap: sdkTransaction.getSignatures() },
        ],
        userWithKeys,
      );

      // One query regardless of DTO count, and both DTOs reach pass 2.
      expect(userKeyFindCalls).toBe(1);
      expect(insertQb.values).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ transactionId: txA.id }),
          expect.objectContaining({ transactionId: txB.id }),
        ]),
      );
    });

    it('should not insert a signer row when the matching UserKey is soft-deleted', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
        observers: [],
        reviewerLists: [],
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(((entity: unknown, options: unknown) => {
        if (entity === Transaction) return Promise.resolve([transaction]);
        if (entity === TransactionSigner) return Promise.resolve([]);
        if (entity === UserKey) {
          // Production must not pass withDeleted:true — would re-grant signer access to revoked keys.
          expect((options as { withDeleted?: boolean })?.withDeleted).not.toBe(true);
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      // Confirms the lookup ran, so the inner withDeleted assertion was actually exercised.
      expect(entityManager.find).toHaveBeenCalledWith(UserKey, expect.anything());
      expect(insertQb.values).not.toHaveBeenCalled();
    });

    it('should unwrap the [rows, rowCount] tuple from manager.query and emit dismissed notifications', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = {
        id: 42,
        userId: 7,
        publicKey: privateKey.publicKey.toStringRaw(),
      };
      const dismissedRows = [{ id: 101, userId: 7 }];
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      /* manager.query returns the [rows, rowCount] tuple produced by the pg driver on
         UPDATE ... RETURNING. The service must destructure the first element or it
         will send a malformed payload to the NATS consumer. */
      const manager = makeTxManager([dismissedRows, dismissedRows.length]);
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(manager.query).toHaveBeenCalled();
      expect(emitDismissedNotifications).toHaveBeenCalledWith(notificationsPublisher, dismissedRows);
    });

    it('should fail all touched ids with FST when the atomic transaction rolls back', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);
      stubTransactionReject(new Error('deadlock'));

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(result[0]).toEqual({ id: transactionId, error: ErrorCodes.FST });
      /* Status and dismissal side-effects must NOT run when the write rolled back. */
      expect(processTransactionStatus).not.toHaveBeenCalled();
      expect(emitDismissedNotifications).not.toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(emitTransactionUpdate).not.toHaveBeenCalled();
    });

    it('should still return success and emit an unchanged-status event when processTransactionStatus fails after commit', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = {
        id: 42,
        userId: 7,
        publicKey: privateKey.publicKey.toStringRaw(),
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      jest.mocked(processTransactionStatus).mockRejectedValueOnce(new Error('status boom'));

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(result).toEqual([{ id: transactionId }]);
      /* statusMap is empty on failure -> transaction is treated as unchanged. */
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(emitTransactionUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{ entityId: transactionId }],
      );
    });

    it('should be a no-op when every imported signature is already on the transaction', async () => {
      await sdkTransaction.sign(privateKey);
      /* Pre-apply the signature to the stored bytes so the import produces no change. */
      const alreadySignedBytes = Buffer.from(sdkTransaction.toBytes());
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: alreadySignedBytes,
        mirrorNetwork: 'testnet',
      };

      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);

      /* validateSignature short-circuits keys already present on the transaction. */
      mockValidatedKeys([], [privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(result).toEqual([{ id: transactionId }]);
      /* No writes, no emissions, no status recomputation — matches the normal path. */
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(processTransactionStatus).not.toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(emitTransactionUpdate).not.toHaveBeenCalled();
      expect(emitDismissedNotifications).not.toHaveBeenCalled();
    });

    it('should roll back and mark all ids FST when the signer INSERT fails inside the transaction callback', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = {
        id: 42,
        userId: 7,
        publicKey: privateKey.publicKey.toStringRaw(),
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);

      /* UPDATE succeeds; INSERT then rejects — typeorm propagates the rejection out
         of dataSource.transaction, which rolls back the already-executed UPDATE. */
      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb(jest.fn().mockRejectedValue(new Error('unique constraint')));
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      (dataSource.transaction as unknown as jest.Mock).mockImplementation(
        async (arg1: unknown, arg2?: unknown) => {
          const callback = typeof arg1 === 'function' ? arg1 : arg2;
          return (callback as (m: TxManager) => unknown)(manager);
        },
      );

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(updateQb.execute).toHaveBeenCalled();
      expect(insertQb.execute).toHaveBeenCalled();
      expect(result[0]).toEqual({ id: transactionId, error: ErrorCodes.FST });
      /* Rolled back — no NATS emissions, no status recomputation. */
      expect(processTransactionStatus).not.toHaveBeenCalled();
      expect(emitDismissedNotifications).not.toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(emitTransactionUpdate).not.toHaveBeenCalled();
    });

    it('should return error if transaction not found', async () => {
      entityManager.find.mockResolvedValue([]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: new SignatureMap() }],
        userWithKeys
      );
      expect(result[0].error).toContain(ErrorCodes.TNF);
    });

    it('should return error if transaction status is not valid', async () => {
      const transaction = {
        id: transactionId,
        status: TransactionStatus.CANCELED,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([1]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys
      );
      expect(result[0].error).toContain(ErrorCodes.TNRS);
    });

    it('should succeed for a transaction still pending review (signing is non-blocking)', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.READY_FOR_REVIEW,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], []) as any);

      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      stubTransaction(manager);

      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(result).toEqual([{ id: transactionId }]);
      expect(updateQb.execute).toHaveBeenCalled();
    });

    it('should return error if transaction is expired', async () => {
      const transaction = {
        id: transactionId,
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);

      // Any value will do here, this just shows the user has access to the transaction
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      jest.mocked(isExpired).mockReturnValue(true);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys
      );
      expect(result[0]).toMatchObject({
        id: transactionId,
        error: ErrorCodes.TE,
      });
    });

    it('should return error if signature validation fails', async () => {
      const transaction = {
        id: transactionId,
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);
      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);

      // Any value will do here, this just shows the user has access to the transaction
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      jest.mocked(safe).mockImplementationOnce(() => {
        return { error: 'error' };
      });

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys
      );
      expect(result[0]).toMatchObject({
        id: transactionId,
        error: ErrorCodes.ISNMPN,
      });
    });

    it('should return FST error when the UPDATE inside the transaction throws', async () => {
      const transaction = {
        id: transactionId,
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);
      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);

      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      mockValidatedKeys([privateKey.publicKey]);

      const updateQb = makeUpdateQb(jest.fn().mockRejectedValue(new Error('Fail')));
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder
        .mockReturnValueOnce(updateQb)
        .mockReturnValueOnce(insertQb);
      /* Real DataSource.transaction propagates callback rejections after rolling back. */
      (dataSource.transaction as unknown as jest.Mock).mockImplementation(
        async (arg1: unknown, arg2?: unknown) => {
          const callback = typeof arg1 === 'function' ? arg1 : arg2;
          return (callback as (m: TxManager) => unknown)(manager);
        },
      );

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys
      );
      expect(updateQb.execute).toHaveBeenCalled();
      expect(result[0]).toEqual({ id: transactionId, error: ErrorCodes.FST });
      expect(processTransactionStatus).not.toHaveBeenCalled();
    });

    it('should return error if user does not have verified access', async () => {
      const transaction = {
        id: transactionId,
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);

      // force verifyAccess to say the user has no access
      jest.spyOn(service, 'verifyAccess').mockResolvedValueOnce(false);

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(result[0]).toMatchObject({
        id: transactionId,
        error: expect.stringContaining(ErrorCodes.TNF),
      });
    });

    it('should return generic error if safe throws unexpectedly', async () => {
      const transaction = {
        id: transactionId,
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction]) as any);

      // user has access
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);

      // simulate unexpected throw from safe()
      jest.mocked(safe).mockImplementationOnce(() => {
        throw new Error('boom');
      });

      const result = await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(result[0]).toMatchObject({
        id: transactionId,
        error: 'An unexpected error occurred while importing the signatures',
      });
    });

    it('should set recorderId to the caller (importer) not the key owner', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = { id: 42, userId: 99, publicKey: privateKey.publicKey.toStringRaw() };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);
      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder.mockReturnValueOnce(updateQb).mockReturnValueOnce(insertQb);
      stubTransaction(manager);
      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      jest.mocked(processTransactionStatus).mockResolvedValue(new Map());

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({
          userId: 99,
          recorderId: userWithKeys.id,
        }),
      ]);
    });

    it('should propagate tool from the DTO item to the signer row', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = { id: 42, userId: 7, publicKey: privateKey.publicKey.toStringRaw() };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);
      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder.mockReturnValueOnce(updateQb).mockReturnValueOnce(insertQb);
      stubTransaction(manager);
      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      jest.mocked(processTransactionStatus).mockResolvedValue(new Map());

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures(), tool: 'v1' }],
        userWithKeys,
      );

      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({ tool: 'v1' }),
      ]);
    });

    it('should default tool to api when not present on the DTO item', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = { id: 42, userId: 7, publicKey: privateKey.publicKey.toStringRaw() };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);
      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder.mockReturnValueOnce(updateQb).mockReturnValueOnce(insertQb);
      stubTransaction(manager);
      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      jest.mocked(processTransactionStatus).mockResolvedValue(new Map());

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
      );

      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({ tool: 'api' }),
      ]);
    });

    it('should propagate version parameter to signer rows', async () => {
      const transaction = {
        id: transactionId,
        transactionId: sdkTransaction.transactionId!.toString(),
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        transactionBytes: sdkTransaction.toBytes(),
        mirrorNetwork: 'testnet',
      };
      const matchingUserKey = { id: 42, userId: 7, publicKey: privateKey.publicKey.toStringRaw() };
      await sdkTransaction.sign(privateKey);

      entityManager.find.mockImplementation(makeFindDispatcher([transaction], [matchingUserKey]) as any);
      const updateQb = makeUpdateQb();
      const insertQb = makeInsertQb();
      const manager = makeTxManager();
      manager.createQueryBuilder.mockReturnValueOnce(updateQb).mockReturnValueOnce(insertQb);
      stubTransaction(manager);
      mockValidatedKeys([privateKey.publicKey]);
      jest.mocked(userKeysRequiredToSign).mockResolvedValue([1]);
      jest.mocked(processTransactionStatus).mockResolvedValue(new Map());

      await service.importSignatures(
        [{ id: transactionId, signatureMap: sdkTransaction.getSignatures() }],
        userWithKeys,
        '0.35.0',
      );

      expect(insertQb.values).toHaveBeenCalledWith([
        expect.objectContaining({ version: '0.35.0' }),
      ]);
    });
  });

  describe('verifyAccess', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return true for EXECUTED status without user association check', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.EXECUTED };
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should return true for FAILED status without user association check', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.FAILED };
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should require user association for EXPIRED transactions', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.EXPIRED, observers: [], reviewerLists: [] };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(false);
    });

    it('should require user association for CANCELED transactions', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.CANCELED, observers: [], reviewerLists: [] };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(false);
    });

    it('should require user association for ARCHIVED transactions', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.ARCHIVED, observers: [], reviewerLists: [] };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(false);
    });

    it('should return true for EXPIRED if user is creator', async () => {
      const tx: Partial<Transaction> = {
        status: TransactionStatus.EXPIRED,
        creatorKey: { userId: user.id } as UserKey,
        observers: [],
        reviewerLists: [],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should return true if user has keys to sign', async () => {
      const tx: Partial<Transaction> = {
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        observers: [],
        reviewerLists: [],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([1]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should return true if user is creator', async () => {
      const tx: Partial<Transaction> = {
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        creatorKey: { userId: user.id } as UserKey,
        observers: [],
        reviewerLists: [],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should return true if user is observer', async () => {
      const tx: Partial<Transaction> = {
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        observers: [{ userId: user.id } as TransactionObserver],
        reviewerLists: [],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should return true if user has required keys', async () => {
      const tx: Partial<Transaction> = {
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        observers: [],
        reviewerLists: [],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([1]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should return false if user has no access', async () => {
      const tx: Partial<Transaction> = {
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        observers: [],
        reviewerLists: [],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(false);
    });

    it('should return true if user is a pending reviewer', async () => {
      const tx: Partial<Transaction> = {
        id: 1,
        status: TransactionStatus.READY_FOR_REVIEW,
        observers: [],
        reviewerLists: [{ id: 10, members: [{ userId: user.id }] } as TransactionReviewerList],
      };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).resolves.toBe(true);
    });

    it('should throw InternalServerErrorException when observers relation is not loaded', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.WAITING_FOR_SIGNATURES, reviewerLists: [] };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).rejects.toThrow(
        'verifyAccess requires the observers and reviewerLists relations to be loaded',
      );
    });

    it('should throw InternalServerErrorException when reviewerLists relation is not loaded', async () => {
      const tx: Partial<Transaction> = { status: TransactionStatus.WAITING_FOR_SIGNATURES, observers: [] };
      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      await expect(service.verifyAccess(tx as Transaction, user as User)).rejects.toThrow(
        'verifyAccess requires the observers and reviewerLists relations to be loaded',
      );
    });
  });

  describe('getTransactionSignersForTransactions', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return empty array if no transactionIds provided', async () => {
      const result = await service.getTransactionSignersForTransactions([]);
      expect(result).toEqual([]);
      expect(entityManager.find).not.toHaveBeenCalled();
    });

    it('should query TransactionSigner with correct options', async () => {
      const mockSigners = [
        { id: 1, transactionId: 10, userKey: { id: 1, publicKey: '0x' } },
        { id: 2, transactionId: 11, userKey: { id: 2, publicKey: '0y' } },
      ];

      entityManager.find.mockResolvedValue(mockSigners);

      const result = await service.getTransactionSignersForTransactions([10, 11]);

      expect(entityManager.find).toHaveBeenCalledWith(TransactionSigner, {
        where: {
          transactionId: In([10, 11]),
        },
        relations: { userKey: true },
        withDeleted: true,
      });
      expect(result).toEqual(mockSigners);
    });

    it('should include deleted signers via withDeleted', async () => {
      entityManager.find.mockResolvedValue([]);

      await service.getTransactionSignersForTransactions([1]);

      expect(entityManager.find).toHaveBeenCalledWith(
        TransactionSigner,
        expect.objectContaining({ withDeleted: true }),
      );
    });
  });

  describe('getTransactionObserversForTransactions', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should return empty array if no transactionIds provided', async () => {
      const result = await service.getTransactionObserversForTransactions([]);
      expect(result).toEqual([]);
      expect(entityManager.find).not.toHaveBeenCalled();
    });

    it('should query TransactionObserver with correct options', async () => {
      const mockObservers = [
        { id: 1, transactionId: 10, userId: 5 },
        { id: 2, transactionId: 11, userId: 6 },
      ];

      entityManager.find.mockResolvedValue(mockObservers);

      const result = await service.getTransactionObserversForTransactions([10, 11]);

      expect(entityManager.find).toHaveBeenCalledWith(TransactionObserver, {
        where: {
          transactionId: In([10, 11]),
        },
      });
      expect(result).toEqual(mockObservers);
    });

    it('should not include deleted observers', async () => {
      entityManager.find.mockResolvedValue([]);

      await service.getTransactionObserversForTransactions([1]);

      expect(entityManager.find).toHaveBeenCalledWith(
        TransactionObserver,
        expect.not.objectContaining({ withDeleted: true }),
      );
    });
  });

  describe('cancelTransaction', () => {
    const mockCancelUpdateQueryBuilder = (affected: number = 1) => {
      const queryBuilder = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected }),
      };

      transactionsRepo.createQueryBuilder.mockReturnValue(
        queryBuilder as unknown as SelectQueryBuilder<Transaction>,
      );

      return queryBuilder;
    };

    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should throw if transaction status is not cancelable', async () => {
      const transaction = {
        creatorKey: { userId: 1 },
        status: TransactionStatus.EXECUTED,
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      await expect(service.cancelTransaction(123, { id: 1 } as User)).rejects.toThrow(
        ErrorCodes.OTIP,
      );
    });

    it('should update transaction status to CANCELED and return true', async () => {
      const transaction = {
        id: 123,
        transactionId: '0.0.12345@1232351234.0123',
        creatorKey: { userId: 1 },
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        mirrorNetwork: 'testnet',
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      const queryBuilder = mockCancelUpdateQueryBuilder();
      const result = await service.cancelTransaction(123, { id: 1 } as User);

      expect(queryBuilder.update).toHaveBeenCalledWith(Transaction);
      expect(queryBuilder.set).toHaveBeenCalledWith(expect.objectContaining({ status: TransactionStatus.CANCELED, executedAt: expect.any(Date) }));
      expect(queryBuilder.where).toHaveBeenCalledWith('id = :id', { id: 123 });
      expect(result).toBe(true);
      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{
          entityId: transaction.id,
          additionalData: {
            transactionId: expect.any(String),
            network: transaction.mirrorNetwork,
          },
        }],
      );
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(123, expect.any(Date));
    });

    it('should emit notification to the notification service', async () => {
      const transaction = {
        id: 123,
        creatorKey: { userId: 1 },
        observers: [{ userId: 2 }],
        signers: [{ userId: 3 }],
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        mirrorNetwork: 'testnet',
        transactionId: '0.0.123@123134145.139840'
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      mockCancelUpdateQueryBuilder();
      await service.cancelTransaction(123, { id: 1 } as User);

      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{
          entityId: transaction.id,
          additionalData: {
            transactionId: transaction.transactionId,
            network: transaction.mirrorNetwork,
          },
        }],
      );
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(123, expect.any(Date));
    });

    it('should return true without updating when transaction is already CANCELED', async () => {
      const transaction = {
        id: 123,
        creatorKey: { userId: 1 },
        status: TransactionStatus.CANCELED,
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      const result = await service.cancelTransaction(123, { id: 1 } as User);

      expect(result).toBe(true);
      expect(transactionsRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(transactionSnapshotService.captureForTransaction).not.toHaveBeenCalled();
    });

    it('should return ALREADY_CANCELED outcome for already canceled transaction', async () => {
      const transaction = {
        id: 123,
        creatorKey: { userId: 1 },
        status: TransactionStatus.CANCELED,
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      const outcome = await service.cancelTransactionWithOutcome(123, { id: 1 } as User);

      expect(outcome).toBe(CancelTransactionOutcome.ALREADY_CANCELED);
      expect(transactionsRepo.createQueryBuilder).not.toHaveBeenCalled();
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(transactionSnapshotService.captureForTransaction).not.toHaveBeenCalled();
    });

    it('should return ALREADY_CANCELED when update affects zero rows and transaction is now canceled', async () => {
      const transaction = {
        id: 123,
        transactionId: '0.0.12345@1232351234.0123',
        creatorKey: { userId: 1, user: { id: 1 } },
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        mirrorNetwork: 'testnet',
      };
      const canceled = { ...transaction, status: TransactionStatus.CANCELED };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as unknown as Transaction)
        .mockResolvedValueOnce(canceled as unknown as Transaction);

      mockCancelUpdateQueryBuilder(0);

      const outcome = await service.cancelTransactionWithOutcome(123, { id: 1 } as User);

      expect(outcome).toBe(CancelTransactionOutcome.ALREADY_CANCELED);
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
      expect(transactionSnapshotService.captureForTransaction).not.toHaveBeenCalled();
    });

    it('should throw conflict when update affects zero rows and transaction is still cancelable', async () => {
      const transaction = {
        id: 123,
        transactionId: '0.0.12345@1232351234.0123',
        creatorKey: { userId: 1, user: { id: 1 } },
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        mirrorNetwork: 'testnet',
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as unknown as Transaction)
        .mockResolvedValueOnce(transaction as unknown as Transaction);

      mockCancelUpdateQueryBuilder(0);

      await expect(service.cancelTransactionWithOutcome(123, { id: 1 } as User)).rejects.toThrow(
        ConflictException,
      );
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException when update affects zero rows and transaction moved to non-cancelable status', async () => {
      const transaction = {
        id: 123,
        transactionId: '0.0.12345@1232351234.0123',
        creatorKey: { userId: 1, user: { id: 1 } },
        status: TransactionStatus.WAITING_FOR_SIGNATURES,
        mirrorNetwork: 'testnet',
      };
      const executed = { ...transaction, status: TransactionStatus.EXECUTED };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as unknown as Transaction)
        .mockResolvedValueOnce(executed as unknown as Transaction);

      mockCancelUpdateQueryBuilder(0);

      await expect(service.cancelTransactionWithOutcome(123, { id: 1 } as User)).rejects.toThrow(
        BadRequestException,
      );
      expect(emitTransactionStatusUpdate).not.toHaveBeenCalled();
    });
  });

  describe('archiveTransaction', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should throw if transaction status is not archiveable', async () => {
      const transaction = {
        creatorKey: { userId: 1 },
        status: TransactionStatus.CANCELED,
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      await expect(service.archiveTransaction(123, { id: 1 } as User)).rejects.toThrow(
        ErrorCodes.OMTIP,
      );
    });

    it('should update transaction status to ARCHIVED and return true', async () => {
      const transaction = {
        id: 123,
        transactionId: '0.0.12345@1232351234.0123',
        creatorKey: { userId: 1 },
        isManual: true,
        status: TransactionStatus.WAITING_FOR_EXECUTION,
        mirrorNetwork: 'testnet',
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      const result = await service.archiveTransaction(123, { id: 1 } as User);

      expect(transactionsRepo.update).toHaveBeenCalledWith(
        { id: 123 },
        expect.objectContaining({ status: TransactionStatus.ARCHIVED, executedAt: expect.any(Date) }),
      );
      expect(result).toBe(true);
      expect(emitTransactionStatusUpdate).toHaveBeenCalledWith(
        notificationsPublisher,
        [{
          entityId: transaction.id,
          additionalData: {
            transactionId: expect.any(String),
            network: transaction.mirrorNetwork,
          },
        }],
      );
      expect(transactionSnapshotService.captureForTransaction).toHaveBeenCalledWith(123, expect.any(Date));
    });
  });

  describe('executeTransaction', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should throw if transaction is not manual', async () => {
      const transaction = {
        id: 123,
        creatorKey: { userId: user.id },
        isManual: false,
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      await expect(service.executeTransaction(123, user as User)).rejects.toThrow(ErrorCodes.IO);
    });

    it('should emit execute transaction event and return true if transaction.validStart is valid and transaction is manual', async () => {
      const transaction = {
        id: 123,
        creatorKey: { userId: user.id },
        isManual: true,
        status: TransactionStatus.WAITING_FOR_EXECUTION,
        transactionBytes: Buffer.from('transactionBytes'),
        mirrorNetwork: 'testnet',
        validStart: new Date(Date.now() - 1000),
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      const result = await service.executeTransaction(123, user as User);

      expect(result).toBe(true);
      expect(executeService.executeTransaction).toHaveBeenCalledWith(transaction);
    });

    it('should update transaction.isManual to false if transaction is manual and transaction.validStart is not yet valid', async () => {
      const transaction = {
        id: 123,
        creatorKey: { userId: user.id },
        isManual: true,
        status: TransactionStatus.WAITING_FOR_EXECUTION,
        transactionBytes: Buffer.from('transactionBytes'),
        mirrorNetwork: 'testnet',
        validStart: new Date(Date.now() + 1000), // future date
      };

      jest
        .spyOn(service, 'getTransactionForCreator')
        .mockResolvedValueOnce(transaction as Transaction);

      const result = await service.executeTransaction(123, user as User);

      expect(result).toBe(true);
      expect(transactionsRepo.update).toHaveBeenCalledWith(
        { id: 123 },
        { isManual: false }
      );
    });
  });

  describe('getTransactionWithVerifiedAccess', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should throw if transaction is not found', async () => {
      transactionsRepo.find.mockResolvedValue([]);

      await expect(service.getTransactionWithVerifiedAccess(123, user as User)).rejects.toThrow(
        ErrorCodes.TNF,
      );
    });

    it('should return the transaction if the user is the creator', async () => {
      const transaction = {
        id: 123,
        creatorKey: {
          id: 1,
          userId: 1,
          user: {
            id: user.id,
            email: 'test@email.com',
          },
        },
        observers: [],
        reviewerLists: [],
      } as unknown as Transaction;

      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      transactionsRepo.find.mockResolvedValue([transaction]);

      await expect(service.getTransactionWithVerifiedAccess(123, user as User)).resolves.toEqual(
        transaction,
      );
    });

    it('should return the transaction if the user has required keys', async () => {
      const transaction = {
        id: 123,
        creatorKey: {
          id: 1,
          userId: 1,
          user: {
            id: 1,
            email: 'test@email.com',
          },
        },
        observers: [],
        reviewerLists: [],
      } as unknown as Transaction;

      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([1]);
      transactionsRepo.find.mockResolvedValue([transaction]);

      await expect(service.getTransactionWithVerifiedAccess(123, user as User)).resolves.toEqual(
        transaction,
      );
    });

    it('should return the transaction if the user is an observer', async () => {
      const transaction = {
        id: 123,
        creatorKey: {
          id: 1,
          userId: 1,
          user: {
            id: 1,
            email: 'test@email.com',
          },
        },
        observers: [{ userId: user.id }],
        reviewerLists: [],
      } as unknown as Transaction;

      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      transactionsRepo.find.mockResolvedValue([transaction]);

      await expect(service.getTransactionWithVerifiedAccess(123, user as User)).resolves.toEqual(
        transaction,
      );
    });

    it('should throw if the user does not have verified access', async () => {
      const transaction = {
        id: 123,
        creatorKey: {
          id: 1,
          userId: 2,
          user: {
            id: 2,
            email: 'test@email.com',
          },
        },
        observers: [],
        reviewerLists: [],
      };

      (userKeysRequiredToSign as jest.Mock).mockResolvedValueOnce([]);
      transactionsRepo.find.mockResolvedValue([transaction as unknown as Transaction]);

      await expect(service.getTransactionWithVerifiedAccess(123, user as User)).rejects.toThrow(
        "You don't have permission to view this transaction",
      );
    });

    it('should return EXECUTED transaction without checking user association', async () => {
      const transaction = {
        id: 123,
        creatorKey: { id: 1, userId: 99, user: { id: 99, email: 'other@email.com' } },
        status: TransactionStatus.EXECUTED,
      };

      transactionsRepo.find.mockResolvedValue([transaction as Transaction]);

      await expect(service.getTransactionWithVerifiedAccess(123, user as User)).resolves.toEqual(transaction);
      expect(userKeysRequiredToSign).not.toHaveBeenCalled();
    });

    it('should return FAILED transaction without checking user association', async () => {
      const transaction = {
        id: 456,
        creatorKey: { id: 1, userId: 99, user: { id: 99, email: 'other@email.com' } },
        status: TransactionStatus.FAILED,
      };

      transactionsRepo.find.mockResolvedValue([transaction as Transaction]);

      await expect(service.getTransactionWithVerifiedAccess(456, user as User)).resolves.toEqual(transaction);
      expect(userKeysRequiredToSign).not.toHaveBeenCalled();
    });
  });

  describe('attachTransactionSigners', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should attach the signers to the transaction', async () => {
      const transaction = {
        id: 123,
      };

      entityManager.find.mockResolvedValueOnce([]);

      await service.attachTransactionSigners(transaction as Transaction);

      expect(entityManager.find).toHaveBeenCalledWith(TransactionSigner, {
        where: {
          transaction: {
            id: transaction.id,
          },
        },
        relations: { userKey: true },
        withDeleted: true,
      });
    });
  });

  describe('getHistoryStatusBuckets (via getHistoryTransactions)', () => {
    beforeEach(() => {
      jest.resetAllMocks();
      transactionsRepo.findAndCount.mockResolvedValue([[], 0]);
    });

    const bypassStatuses = [TransactionStatus.EXECUTED, TransactionStatus.FAILED];
    const nonBypassStatuses = [TransactionStatus.EXPIRED, TransactionStatus.CANCELED, TransactionStatus.ARCHIVED];

    const expectBypassBranch = (where: FindOptionsWhere<Transaction>[]) =>
      expect(where).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: In(bypassStatuses) }),
        ]),
      );

    const expectNonBypassBranches = (where: FindOptionsWhere<Transaction>[]) =>
      expect(where).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: In(nonBypassStatuses), creatorKey: { userId: user.id } }),
          expect.objectContaining({ status: In(nonBypassStatuses), observers: { userId: user.id } }),
          expect.objectContaining({ status: In(nonBypassStatuses), signers: { userId: user.id } }),
        ]),
      );

    it('should include all history statuses if no filter provided', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      expectBypassBranch(where as FindOptionsWhere<Transaction>[]);
      expectNonBypassBranches(where as FindOptionsWhere<Transaction>[]);
    });

    it('should only include bypass branch for EQ=EXECUTED filter', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'eq', value: 'EXECUTED' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      const whereArr = where as FindOptionsWhere<Transaction>[];
      expect(whereArr).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: In([TransactionStatus.EXECUTED]) })]),
      );
      expect(whereArr.every(w => !(w as any).creatorKey)).toBe(true);
    });

    it('should fall back to all history statuses for invalid EQ filter', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'eq', value: 'WAITING FOR EXECUTION' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      expectBypassBranch(where as FindOptionsWhere<Transaction>[]);
      expectNonBypassBranches(where as FindOptionsWhere<Transaction>[]);
    });

    it('should include only valid statuses for IN filter', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'in', value: 'EXECUTED, WAITING FOR EXECUTION, WAITING FOR SIGNATURES, FAILED' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      expect(where as FindOptionsWhere<Transaction>[]).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: In([TransactionStatus.EXECUTED, TransactionStatus.FAILED]) })]),
      );
    });

    it('should return empty result for malicious IN filter with no valid statuses', async () => {
      const result = await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'in', value: 'NEW, WAITING FOR EXECUTION, WAITING FOR SIGNATURES, REJECTED' },
      ]);
      expect(result).toEqual({ totalItems: 0, items: [], page: defaultPagination.page, size: defaultPagination.size });
      expect(transactionsRepo.findAndCount).not.toHaveBeenCalled();
    });

    it('should exclude the NEQ status from both buckets', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'neq', value: 'EXECUTED' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      const whereArr = where as FindOptionsWhere<Transaction>[];
      // FAILED is still in bypass, EXPIRED/CANCELED/ARCHIVED in non-bypass
      expect(whereArr).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: In([TransactionStatus.FAILED]) })]),
      );
      expect(whereArr).toEqual(
        expect.arrayContaining([expect.objectContaining({ status: In(nonBypassStatuses), creatorKey: { userId: user.id } })]),
      );
    });

    it('should exclude NIN statuses from both buckets', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'nin', value: 'EXECUTED, FAILED, EXPIRED' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [ FindManyOptions<Transaction> ];
      const whereArr = where as FindOptionsWhere<Transaction>[];
      // Only CANCELED and ARCHIVED remain — no bypass, non-bypass is reduced
      const remaining = [TransactionStatus.CANCELED, TransactionStatus.ARCHIVED];
      expect(whereArr.some(w => !('creatorKey' in w) && (w as any).status?.value?.includes(TransactionStatus.EXECUTED))).toBe(false);
      expect(whereArr).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: In(remaining), creatorKey: { userId: user.id } }),
        ]),
      );
    });

    it('should include all history statuses for unsupported filter rule', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'status', rule: 'geteverythingpossiblerule', value: 'EXECUTED,FAILED,EXPIRED' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [ FindManyOptions<Transaction> ];
      expectBypassBranch(where as FindOptionsWhere<Transaction>[]);
      expectNonBypassBranches(where as FindOptionsWhere<Transaction>[]);
    });

    it('should include all history statuses when filter has no status property', async () => {
      await service.getHistoryTransactions(user as User, defaultPagination, [
        { property: 'name', rule: 'eq', value: 'some transaction name' },
      ]);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      expectBypassBranch(where as FindOptionsWhere<Transaction>[]);
      expectNonBypassBranches(where as FindOptionsWhere<Transaction>[]);
    });

    it('should include cached account and node branches when user has keys', async () => {
      jest.mocked(attachKeys).mockImplementationOnce(async (u: User) => {
        u.keys = [{ id: 1, publicKey: 'pub-key-1' }] as any;
      });

      await service.getHistoryTransactions(user as User, defaultPagination);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      const whereArr = where as FindOptionsWhere<Transaction>[];
      expect(whereArr).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: In(nonBypassStatuses),
            transactionCachedAccounts: { cachedAccount: { keys: { publicKey: In(['pub-key-1']) } } },
          }),
          expect.objectContaining({
            status: In(nonBypassStatuses),
            transactionCachedNodes: { cachedNode: { keys: { publicKey: In(['pub-key-1']) } } },
          }),
        ]),
      );
    });

    it('should omit cached branches when user has no keys', async () => {
      jest.mocked(attachKeys).mockImplementationOnce(async (u: User) => {
        u.keys = [];
      });
      await service.getHistoryTransactions(user as User, defaultPagination);
      const [{ where }] = transactionsRepo.findAndCount.mock.calls[0] as [FindManyOptions<Transaction>];
      const whereArr = where as FindOptionsWhere<Transaction>[];
      expect(whereArr.some(w => 'transactionCachedAccounts' in w || 'transactionCachedNodes' in w)).toBe(false);
    });
  });

  describe('getTransactionForCreator', () => {
    beforeEach(() => {
      jest.resetAllMocks();
    });

    it('should throw TNF if no transaction is found', async () => {
      transactionsRepo.find.mockResolvedValueOnce([]);

      await expect(service.getTransactionForCreator(1, user as User)).rejects.toThrow(
        ErrorCodes.TNF,
      );
    });

    it('should throw if user is not the creator', async () => {
      const transaction = { creatorKey: { userId: 231232 } };

      transactionsRepo.find.mockResolvedValueOnce([transaction as Transaction]);

      await expect(service.getTransactionForCreator(1, user as User)).rejects.toThrow(
        'Only the creator has access to this transaction',
      );
    });

    it('should return the transaction if user is the creator', async () => {
      const transaction = { creatorKey: { userId: user.id } };

      transactionsRepo.find.mockResolvedValueOnce([transaction as Transaction]);

      const result = await service.getTransactionForCreator(1, user as User);

      expect(result).toEqual(transaction);
    });
  });
});

describe('TransactionsService.extractTransactionEntities', () => {
  const NETWORK = 'testnet';
  const TX_ID = new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date()));

  let service: TransactionsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionsService,
        { provide: getRepositoryToken(Transaction), useValue: mock<Repository<Transaction>>() },
        { provide: DataSource, useValue: mock<DataSource>() },
        { provide: EntityManager, useValue: mock<EntityManager>() },
        { provide: ReviewerAssignmentService, useValue: mock<ReviewerAssignmentService>() },
        { provide: NatsPublisherService, useValue: mock<NatsPublisherService>() },
        { provide: TransactionSignatureService, useValue: mock<TransactionSignatureService>() },
        { provide: ExecuteService, useValue: mock<ExecuteService>() },
        { provide: SchedulerService, useValue: mock<SchedulerService>() },
        { provide: TransactionSnapshotService, useValue: mock<TransactionSnapshotService>() },
        { provide: SqlBuilderService, useValue: mock<SqlBuilderService>() },
      ],
    }).compile();
    service = module.get(TransactionsService);
  });

  function extract(sdkTx: any) {
    return (service as any).extractTransactionEntities(sdkTx, NETWORK);
  }

  it('extracts fee_payer from every transaction', () => {
    const tx = new AccountCreateTransaction().setTransactionId(TX_ID);
    const entities: TransactionEntity[] = extract(tx);
    expect(entities).toContainEqual(expect.objectContaining({
      hederaId: '0.0.1', network: NETWORK, entityRole: EntityRole.FEE_PAYER,
    }));
  });

  it('extracts sender and receiver from TransferTransaction', () => {
    const tx = new TransferTransaction()
      .setTransactionId(TX_ID)
      .addHbarTransfer(AccountId.fromString('0.0.2'), -1)
      .addHbarTransfer(AccountId.fromString('0.0.3'), 1);
    const entities: TransactionEntity[] = extract(tx);
    expect(entities).toContainEqual(expect.objectContaining({ hederaId: '0.0.2', entityRole: EntityRole.SENDER }));
    expect(entities).toContainEqual(expect.objectContaining({ hederaId: '0.0.3', entityRole: EntityRole.RECEIVER }));
  });

  it('extracts account role from AccountUpdateTransaction', () => {
    const tx = new AccountUpdateTransaction().setTransactionId(TX_ID).setAccountId(AccountId.fromString('0.0.5'));
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.5', entityRole: EntityRole.ACCOUNT }));
  });

  it('extracts account role from AccountDeleteTransaction', () => {
    const tx = new AccountDeleteTransaction().setTransactionId(TX_ID).setAccountId(AccountId.fromString('0.0.6'));
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.6', entityRole: EntityRole.ACCOUNT }));
  });

  it('extracts file role from FileAppendTransaction', () => {
    const tx = new FileAppendTransaction().setTransactionId(TX_ID).setFileId(FileId.fromString('0.0.100'));
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.100', entityRole: EntityRole.FILE }));
  });

  it('extracts file role from FileUpdateTransaction', () => {
    const tx = new FileUpdateTransaction().setTransactionId(TX_ID).setFileId(FileId.fromString('0.0.101'));
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.101', entityRole: EntityRole.FILE }));
  });

  it('extracts file role from FileDeleteTransaction', () => {
    const tx = new FileDeleteTransaction().setTransactionId(TX_ID).setFileId(FileId.fromString('0.0.102'));
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.102', entityRole: EntityRole.FILE }));
  });

  it('extracts node role from NodeUpdateTransaction', () => {
    const tx = Object.create(NodeUpdateTransaction.prototype) as NodeUpdateTransaction;
    Object.defineProperty(tx, 'transactionId', { get: () => TX_ID, configurable: true });
    Object.defineProperty(tx, 'nodeId', { get: () => Long.fromNumber(7), configurable: true });
    Object.defineProperty(tx, 'accountId', { get: () => null, configurable: true });
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '7', entityRole: EntityRole.NODE }));
  });

  it('extracts account role from NodeUpdateTransaction when accountId is set', () => {
    const tx = Object.create(NodeUpdateTransaction.prototype) as NodeUpdateTransaction;
    Object.defineProperty(tx, 'transactionId', { get: () => TX_ID, configurable: true });
    Object.defineProperty(tx, 'nodeId', { get: () => Long.fromNumber(7), configurable: true });
    Object.defineProperty(tx, 'accountId', { get: () => AccountId.fromString('0.0.50'), configurable: true });
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.50', entityRole: EntityRole.ACCOUNT }));
  });

  it('extracts node role from NodeDeleteTransaction', () => {
    const tx = Object.create(NodeDeleteTransaction.prototype) as NodeDeleteTransaction;
    Object.defineProperty(tx, 'transactionId', { get: () => TX_ID, configurable: true });
    Object.defineProperty(tx, 'nodeId', { get: () => Long.fromNumber(8), configurable: true });
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '8', entityRole: EntityRole.NODE }));
  });

  it('extracts node role from RegisteredNodeUpdateTransaction', () => {
    const tx = Object.create(RegisteredNodeUpdateTransaction.prototype) as RegisteredNodeUpdateTransaction;
    Object.defineProperty(tx, 'transactionId', { get: () => TX_ID, configurable: true });
    Object.defineProperty(tx, 'registeredNodeId', { get: () => Long.fromNumber(9), configurable: true });
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '9', entityRole: EntityRole.NODE }));
  });

  it('extracts node role from RegisteredNodeDeleteTransaction', () => {
    const tx = Object.create(RegisteredNodeDeleteTransaction.prototype) as RegisteredNodeDeleteTransaction;
    Object.defineProperty(tx, 'transactionId', { get: () => TX_ID, configurable: true });
    Object.defineProperty(tx, 'registeredNodeId', { get: () => Long.fromNumber(10), configurable: true });
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '10', entityRole: EntityRole.NODE }));
  });

  it('extracts account from NodeCreateTransaction', () => {
    const adminKey = PrivateKey.generateED25519().publicKey;
    const tx = new NodeCreateTransaction()
      .setTransactionId(TX_ID)
      .setAccountId(AccountId.fromString('0.0.9'))
      .setAdminKey(adminKey);
    expect(extract(tx)).toContainEqual(expect.objectContaining({ hederaId: '0.0.9', entityRole: EntityRole.ACCOUNT }));
  });

  it('stores the same entity in multiple roles as separate entries', () => {
    const tx = new TransferTransaction()
      .setTransactionId(TX_ID)
      .addHbarTransfer(AccountId.fromString('0.0.1'), -1)
      .addHbarTransfer(AccountId.fromString('0.0.3'), 1);
    const entities: TransactionEntity[] = extract(tx);
    expect(entities.filter(e => e.hederaId === '0.0.1' && e.entityRole === EntityRole.FEE_PAYER)).toHaveLength(1);
    expect(entities.filter(e => e.hederaId === '0.0.1' && e.entityRole === EntityRole.SENDER)).toHaveLength(1);
  });

  it('deduplicates identical entity+role combinations', () => {
    const tx = new TransferTransaction()
      .setTransactionId(TX_ID)
      .addHbarTransfer(AccountId.fromString('0.0.2'), -2)
      .addHbarTransfer(AccountId.fromString('0.0.3'), 1)
      .addHbarTransfer(AccountId.fromString('0.0.3'), 1);
    const entities: TransactionEntity[] = extract(tx);
    expect(entities.filter(e => e.hederaId === '0.0.3' && e.entityRole === EntityRole.RECEIVER)).toHaveLength(1);
  });
});

describe('TransactionsService.previewReviewers', () => {
  const NETWORK = 'testnet';
  const TX_ID = new TransactionId(AccountId.fromString('0.0.1'), Timestamp.fromDate(new Date()));

  let service: TransactionsService;
  const assignment = mock<ReviewerAssignmentService>();
  const entityManager = mockDeep<EntityManager>();

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.mocked(getTransactionTypeEnumValue).mockReturnValue(TransactionType.ACCOUNT_UPDATE);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TransactionsService,
        { provide: getRepositoryToken(Transaction), useValue: mock<Repository<Transaction>>() },
        { provide: DataSource, useValue: mock<DataSource>() },
        { provide: EntityManager, useValue: entityManager },
        { provide: ReviewerAssignmentService, useValue: assignment },
        { provide: NatsPublisherService, useValue: mock<NatsPublisherService>() },
        { provide: TransactionSignatureService, useValue: mock<TransactionSignatureService>() },
        { provide: ExecuteService, useValue: mock<ExecuteService>() },
        { provide: SchedulerService, useValue: mock<SchedulerService>() },
        { provide: TransactionSnapshotService, useValue: mock<TransactionSnapshotService>() },
        { provide: SqlBuilderService, useValue: mock<SqlBuilderService>() },
      ],
    }).compile();
    service = module.get(TransactionsService);
  });

  const bytesOf = () =>
    Buffer.from(
      new AccountUpdateTransaction()
        .setTransactionId(TX_ID)
        .setAccountId(AccountId.fromString('0.0.5'))
        .toBytes(),
    );

  it('matches using the decoded entities and type, and returns canonical groups with a digest', async () => {
    assignment.match.mockResolvedValueOnce([
      {
        id: 2, name: 'B', description: null, threshold: 1,
        members: [{ userId: 9, userKeyId: 3 }, { userId: 4, userKeyId: 1 }],
      },
      { id: 1, name: 'A', description: 'd', threshold: 1, members: [{ userId: 1, userKeyId: 1 }] },
    ] as any);

    const result = await service.previewReviewers({
      transactionBytes: bytesOf(),
      mirrorNetwork: '  TESTNET ',
    });

    expect(assignment.match).toHaveBeenCalledWith(
      expect.arrayContaining([
        { hederaId: '0.0.1', network: NETWORK, entityRole: EntityRole.FEE_PAYER },
        { hederaId: '0.0.5', network: NETWORK, entityRole: EntityRole.ACCOUNT },
      ]),
      TransactionType.ACCOUNT_UPDATE,
      NETWORK,
      entityManager,
    );
    expect(result.groups.map(g => g.id)).toEqual([1, 2]);
    expect(result.groups[1].members).toEqual([
      { userId: 4, userKeyId: 1 },
      { userId: 9, userKeyId: 3 },
    ]);
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns an empty list and the empty digest when nothing matches', async () => {
    assignment.match.mockResolvedValueOnce([]);

    const result = await service.previewReviewers({ transactionBytes: bytesOf(), mirrorNetwork: NETWORK });

    expect(result.groups).toEqual([]);
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('writes nothing', async () => {
    assignment.match.mockResolvedValueOnce([]);

    await service.previewReviewers({ transactionBytes: bytesOf(), mirrorNetwork: NETWORK });

    expect(entityManager.save).not.toHaveBeenCalled();
    expect(entityManager.transaction).not.toHaveBeenCalled();
  });

  it('rejects bytes that are not a transaction', async () => {
    await expect(
      service.previewReviewers({ transactionBytes: Buffer.from('not a transaction'), mirrorNetwork: NETWORK }),
    ).rejects.toThrow(BadRequestException);
    expect(assignment.match).not.toHaveBeenCalled();
  });
});
