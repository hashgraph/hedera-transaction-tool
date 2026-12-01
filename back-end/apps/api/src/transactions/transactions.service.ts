import { assertTransactionKeysReviewable } from '@app/common/utils/sdk/transaction-key-review';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectDataSource, InjectEntityManager, InjectRepository } from '@nestjs/typeorm';

import {
  AccountDeleteTransaction,
  AccountUpdateTransaction,
  Client,
  FileAppendTransaction,
  FileDeleteTransaction,
  FileUpdateTransaction,
  NodeCreateTransaction,
  NodeDeleteTransaction,
  NodeUpdateTransaction,
  PublicKey,
  RegisteredNodeDeleteTransaction,
  RegisteredNodeUpdateTransaction,
  Transaction as SDKTransaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk';

import {
  ArrayOverlap,
  DataSource,
  EntityManager,
  FindManyOptions,
  FindOptionsWhere,
  In,
  Not,
  Repository,
} from 'typeorm';

import {
  type NewSignerRow,
  EntityRole,
  Role,
  Transaction,
  TransactionEntity,
  TransactionObserver,
  TransactionSigner,
  TransactionStatus,
  User,
  UserKey,
} from '@entities';

import {
  attachKeys,
  emitDismissedNotifications,
  emitTransactionStatusUpdate,
  emitTransactionUpdate,
  encodeUint8Array,
  ErrorCodes,
  ExecuteService,
  Filtering,
  getClientFromNetwork,
  getOrder,
  getTransactionSignReminderKey,
  getTransactionTypeEnumValue,
  getWhere,
  isExpired,
  isTransactionBodyOverMaxSize,
  NatsPublisherService,
  normalizeMirrorNetwork,
  TransactionSignatureService,
  PaginatedResourceDto,
  Pagination,
  processTransactionStatus,
  safe,
  SchedulerService,
  Sorting,
  userKeysRequiredToSign,
  validateSignature,
  flattenKeyList,
  getNodeAccountIdsFromClientNetwork,
  isTransactionValidForNodes,
  TransactionSnapshotService,
} from '@app/common';

import TransactionFactory from '@app/common/transaction-signature/model/transaction-factory';

import {
  CreateTransactionDto,
  ReviewerPreviewDto,
  ReviewerPreviewRequestDto,
  SignatureImportResultDto,
  UploadSignatureMapDto,
} from './dto';

import { ReviewerAssignmentService, ReviewerDigestMismatchError } from './reviewer-assignment.service';
import { CanonicalReviewerGroup, computeReviewerDigest, toCanonicalGroups } from './reviewer-digest';

export enum CancelTransactionOutcome {
  CANCELED = 'CANCELED',
  ALREADY_CANCELED = 'ALREADY_CANCELED',
}

@Injectable()
export class TransactionsService {
  private readonly logger = new Logger(TransactionsService.name);

  constructor(
    @InjectRepository(Transaction) private repo: Repository<Transaction>,
    @InjectEntityManager() private entityManager: EntityManager,
    @InjectDataSource() private dataSource: DataSource,
    private readonly transactionSignatureService: TransactionSignatureService,
    private readonly schedulerService: SchedulerService,
    private readonly executeService: ExecuteService,
    private readonly notificationsPublisher: NatsPublisherService,
    private readonly transactionSnapshotService: TransactionSnapshotService,
    private readonly reviewerAssignmentService: ReviewerAssignmentService,
  ) {
  }

  private readonly cancelableStatuses = [
    TransactionStatus.NEW,
    TransactionStatus.READY_FOR_REVIEW,
    TransactionStatus.WAITING_FOR_SIGNATURES,
    TransactionStatus.WAITING_FOR_EXECUTION,
  ];

  /* Get the transaction for the provided id in the DATABASE */

  /* id can be number (ie internal id) or string (ie payerId@timestamp) */
  async getTransactionById(id: number | TransactionId): Promise<Transaction | null> {
    if (!id) return null;

    const transactions = await this.repo.find({
      where: typeof id == 'number' ? { id } : { transactionId: id.toString() },
      relations: {
        creatorKey: {
          user: true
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

    if (!transactions.length) return null;

    const inactiveStatuses = [TransactionStatus.CANCELED, TransactionStatus.REJECTED, TransactionStatus.ARCHIVED];

    const transaction =
      transactions.find(t => !inactiveStatuses.includes(t.status)) ??
      transactions[0]; // most recent, since ordered by id DESC

    transaction.signers = await this.entityManager.find(TransactionSigner, {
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

    return transaction;
  }

  /* Get the transactions visible by the user */
  async getTransactions(
    user: User,
    { page, limit, size, offset }: Pagination,
    sort?: Sorting[],
    filter?: Filtering[],
  ): Promise<PaginatedResourceDto<Transaction>> {
    const where = getWhere<Transaction>(filter);
    const order = getOrder(sort);

    const whereForUser = [
      { ...where, signers: { userId: user.id } },
      {
        ...where,
        observers: {
          userId: user.id,
        },
      },
      {
        ...where,
        creatorKey: {
          userId: user.id,
        },
      },
    ];

    const findOptions: FindManyOptions<Transaction> = {
      where: whereForUser,
      order,
      relations: {
        creatorKey: true,
        groupItem: {
          group: true
        }
      },
      skip: offset,
      take: limit,
    };

    const [transactions, total] = await this.repo
      .createQueryBuilder()
      .setFindOptions(findOptions)
      .getManyAndCount();

    return {
      totalItems: total,
      items: transactions,
      page,
      size,
    };
  }

  /* Get the transactions visible by the user */
  async getHistoryTransactions(
    user: User,
    { page, limit, size, offset }: Pagination,
    filter: Filtering[] = [],
    sort: Sorting[] = [],
  ): Promise<PaginatedResourceDto<Transaction>> {
    const order = getOrder(sort);

    await attachKeys(user, this.entityManager);

    const { bypassStatuses, nonBypassStatuses } = this.getHistoryStatusBuckets(filter);

    // Strip status from baseWhere — each branch sets its own status condition.
    const baseWhere = getWhere<Transaction>(filter.filter(f => f.property !== 'status'));

    const whereArray: FindOptionsWhere<Transaction>[] = [];

    // EXECUTED and FAILED: submitted to the network, visible to everyone.
    if (bypassStatuses.length > 0) {
      whereArray.push({ ...baseWhere, status: In(bypassStatuses) });
    }

    // EXPIRED, CANCELED, ARCHIVED: require user association.
    if (nonBypassStatuses.length > 0) {
      const statusClause = In(nonBypassStatuses);
      const userPublicKeys = user.keys?.map(k => k.publicKey) ?? [];

      whereArray.push(
        { ...baseWhere, status: statusClause, creatorKey: { userId: user.id } },
        { ...baseWhere, status: statusClause, observers: { userId: user.id } },
        { ...baseWhere, status: statusClause, signers: { userId: user.id } },
      );

      if (userPublicKeys.length > 0) {
        whereArray.push(
          {
            ...baseWhere,
            status: statusClause,
            transactionCachedAccounts: { cachedAccount: { keys: { publicKey: In(userPublicKeys) } } },
          },
          {
            ...baseWhere,
            status: statusClause,
            transactionCachedNodes: { cachedNode: { keys: { publicKey: In(userPublicKeys) } } },
          },
          // Branch 3: user's key is directly listed in the transaction's publicKeys array
          {
            ...baseWhere,
            status: statusClause,
            publicKeys: ArrayOverlap(userPublicKeys),
          },
        );
      }
    }

    if (whereArray.length === 0) {
      return { totalItems: 0, items: [], page, size };
    }

    const [transactions, total] = await this.repo.findAndCount({
      where: whereArray,
      order,
      relations: {
        groupItem: {
          group: true
        }
      },
      skip: offset,
      take: limit,
    });

    return {
      totalItems: total,
      items: transactions,
      page,
      size,
    };
  }

  /* Get the transactions that a user needs to sign */
  /** @deprecated use transaction-nodes' getTransactionNodes instead */
  async getTransactionsToSign(
    user: User,
    { page, limit, size, offset }: Pagination,
    sort?: Sorting[],
    filter?: Filtering[],
  ): Promise<
    PaginatedResourceDto<{
      transaction: Transaction;
      keysToSign: number[];
    }>
  > {
    const where = getWhere<Transaction>(filter);
    const order = getOrder(sort);

    const whereForUser: FindOptionsWhere<Transaction> = {
      ...where,
      status: Not(
        In([
          TransactionStatus.EXECUTED,
          TransactionStatus.FAILED,
          TransactionStatus.EXPIRED,
          TransactionStatus.CANCELED,
          TransactionStatus.ARCHIVED,
        ]),
      ),
    };

    const result: {
      transaction: Transaction;
      keysToSign: number[];
    }[] = [];

    /* Ensures the user keys are passed */
    await attachKeys(user, this.entityManager);
    if (user.keys.length === 0) {
      return {
        totalItems: 0,
        items: [],
        page,
        size,
      };
    }

    const transactions = await this.repo.find({
      where: whereForUser,
      relations: {
        groupItem: true
      },
      order,
    });

    for (const transaction of transactions) {
      /* Check if the user should sign the transaction */
      try {
        const keysToSign = await this.getUserKeysToSign(transaction, user);
        if (keysToSign.length > 0) result.push({ transaction, keysToSign });
      } catch (error) {
        console.log(error);
      }
    }

    return {
      totalItems: result.length,
      items: result.slice(offset, offset + limit),
      page,
      size,
    };
  }

  /* Create a new transaction with the provided information */
  async createTransaction(dto: CreateTransactionDto, user: User): Promise<Transaction> {
    const [transaction] = await this.createTransactions([dto], user);

    emitTransactionStatusUpdate(
      this.notificationsPublisher,
      [{ entityId: transaction.id }],
    );

    return transaction;
  }

  /* Previews which reviewer groups create would auto-assign. Uses the same decode and rule-match
   * path as create (extractTransactionEntities + ReviewerAssignmentService.match) and writes nothing. */
  async previewReviewers(dto: ReviewerPreviewRequestDto): Promise<ReviewerPreviewDto> {
    const network = normalizeMirrorNetwork(dto.mirrorNetwork);

    let sdkTransaction: SDKTransaction;
    try {
      sdkTransaction = SDKTransaction.fromBytes(dto.transactionBytes);
    } catch {
      throw new BadRequestException('Invalid transaction bytes');
    }

    const entities = this.extractTransactionEntities(sdkTransaction, network);
    const type = getTransactionTypeEnumValue(sdkTransaction);

    const matched = await this.reviewerAssignmentService.match(
      entities,
      type,
      network,
      this.entityManager,
    );

    const groups = toCanonicalGroups(matched);
    return { groups, digest: computeReviewerDigest(groups) };
  }

  async createTransactions(dtos: CreateTransactionDto[], user: User): Promise<Transaction[]> {
    if (dtos.length === 0) return [];

    await attachKeys(user, this.entityManager);

    // Canonicalize network identifiers before any work (even if case-insensitive for SDK resolution).
    const normalizedDtos = dtos.map(dto => ({
      ...dto,
      mirrorNetwork: normalizeMirrorNetwork(dto.mirrorNetwork),
    }));
    const client = await getClientFromNetwork(normalizedDtos[0].mirrorNetwork);

    try {
      // Validate all DTOs upfront
      const validatedData = await Promise.all(
        normalizedDtos.map(dto => this.validateAndPrepareTransaction(dto, user, client)),
      );

      await this.validateReviewersAndObservers(normalizedDtos);

      // Batch check for existing transactions
      const transactionIds = validatedData.map(v => v.transactionId);
      const existing = await this.repo.find({
        where: {
          transactionId: In(transactionIds),
          status: Not(
            In([
              TransactionStatus.CANCELED,
              TransactionStatus.REJECTED,
              TransactionStatus.ARCHIVED,
            ]),
          ),
        },
        select: {
          transactionId: true
        },
      });

      if (existing.length > 0) {
        this.logger.warn(
          `Duplicate transaction IDs rejected: ${existing.map(t => t.transactionId).join(', ')}`,
        );
        throw new BadRequestException(ErrorCodes.TEX);
      }

      // Wrap database operations in transaction
      const savedTransactions = await this.entityManager.transaction(async (entityManager) => {
        const transactions = validatedData.map(data =>
          this.repo.create({
            name: data.name,
            type: data.type,
            description: data.description,
            transactionId: data.transactionId,
            transactionHash: data.transactionHash,
            transactionBytes: data.transactionBytes,
            unsignedTransactionBytes: data.unsignedTransactionBytes,
            status: TransactionStatus.WAITING_FOR_SIGNATURES,
            creatorKey: { id: data.creatorKeyId },
            signature: data.signature,
            mirrorNetwork: data.mirrorNetwork,
            validStart: data.validStart,
            isManual: data.isManual,
            cutoffAt: data.cutoffAt,
            publicKeys: data.publicKeys,
          }),
        );

        const digestMismatches: { index: number; groups: CanonicalReviewerGroup[]; digest: string }[] = [];

        let saved: Transaction[];
        try {
          saved = await entityManager.save(Transaction, transactions);
        } catch (error) {
          const errorStack = error instanceof Error ? error.stack : null;
          const errorMessage = error instanceof Error ? error.message : String(error);
          this.logger.error('Failed to save transactions', errorStack ?? errorMessage);
          throw new BadRequestException(ErrorCodes.FST);
        }

        // Extract entities and assign reviewers for each saved transaction
        for (let i = 0; i < saved.length; i++) {
          const tx = saved[i];
          const data = validatedData[i];
          const entityRows = this.extractTransactionEntities(data.sdkTransaction, data.mirrorNetwork);
          if (entityRows.length > 0) {
            await entityManager.save(
              TransactionEntity,
              entityRows.map(e => entityManager.create(TransactionEntity, { transactionId: tx.id, ...e })),
            );
          }

          let hasReviewers: boolean;
          try {
            hasReviewers = await this.reviewerAssignmentService.assign(
              tx.id,
              data.type,
              data.mirrorNetwork,
              entityManager,
              normalizedDtos[i].reviewerDigest,
            );
          } catch (error) {
            if (!(error instanceof ReviewerDigestMismatchError)) throw error;
            // Keep checking the remaining items so the client sees every stale preview at once.
            digestMismatches.push({ index: i, groups: error.groups, digest: error.digest });
            continue;
          }

          const { reviewers, observerUsers } = normalizedDtos[i];
          if (reviewers) {
            await this.reviewerAssignmentService.assignAdHoc(tx.id, reviewers, entityManager);
            hasReviewers = true;
          }

          const observerRoles = new Map((observerUsers ?? []).map(o => [o.userId, o.role ?? Role.FULL]));
          if (observerRoles.size > 0) {
            await entityManager.save(
              TransactionObserver,
              [...observerRoles].map(([userId, role]) =>
                entityManager.create(TransactionObserver, { userId, transactionId: tx.id, role }),
              ),
            );
          }

          if (hasReviewers) {
            tx.status = TransactionStatus.READY_FOR_REVIEW;
            await entityManager.save(Transaction, tx);
          }
        }

        if (digestMismatches.length > 0) {
          // Throwing inside the DB transaction rolls everything back: nothing was written.
          throw new ConflictException({
            statusCode: 409,
            message: 'Reviewers changed since the preview. Review the updated lists and confirm.',
            code: 'REVIEWERS_CHANGED',
            mismatches: digestMismatches,
          });
        }

        return saved;
      });

      // Batch schedule reminders
      const reminderPromises = savedTransactions
        .map((tx, index) => {
          const dto = dtos[index];
          if (!dto.reminderMillisecondsBefore) return null;

          const remindAt = new Date(tx.validStart.getTime() - dto.reminderMillisecondsBefore);
          return this.schedulerService.addReminder(
            getTransactionSignReminderKey(tx.id),
            remindAt,
          );
        })
        .filter(Boolean);

      await Promise.all(reminderPromises);

      return savedTransactions;
    } catch (err) {
      // Preserve explicit BadRequestException, but annotate unexpected errors
      if (err instanceof BadRequestException || err instanceof ConflictException) throw err;

      const errorStack = err instanceof Error ? err.stack : null;
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to create transactions: ${errorMessage}`, errorStack ?? undefined);

      const PREFIX = 'An unexpected error occurred while creating transactions';
      const message = err instanceof Error && err.message ? `${PREFIX}: ${err.message}` : PREFIX;
      throw new BadRequestException(message);
    } finally {
      client.close();
    }
  }

  async importSignatures(
    dto: UploadSignatureMapDto[],
    user: User,
    version: string | null = null,
  ): Promise<SignatureImportResultDto[]> {
    type UpdateRecord = {
      id: number;
      transactionBytes: Buffer;
    };

    const ids = dto.map(d => d.id);

    // Single batch query for all transactions
    const transactions = await this.entityManager.find(Transaction, {
      where: { id: In(ids) },
      relations: {
        creatorKey: true,
        signers: true,
        observers: true,
        reviewerLists: {
          members: true,
        },
      },
    });

    if (transactions.length === 0) {
      return ids.map(id => ({
        id,
        error: new BadRequestException(ErrorCodes.TNF).message,
      }));
    }

    const transactionMap = new Map(transactions.map(t => [t.id, t]));

    const existingSigners = await this.entityManager.find(TransactionSigner, {
      where: { transactionId: In(ids) },
      select: {
        transactionId: true,
        userKeyId: true,
      },
    });
    const signersByTransaction = new Map<number, Set<number>>();
    for (const s of existingSigners) {
      let set = signersByTransaction.get(s.transactionId);
      if (!set) {
        set = new Set<number>();
        signersByTransaction.set(s.transactionId, set);
      }
      set.add(s.userKeyId);
    }

    const results = new Map<number, SignatureImportResultDto>();
    const updates = new Map<number, UpdateRecord>();
    const newSignerRows: NewSignerRow[] = [];
    const notificationDismissals: { userId: number; transactionId: number }[] = [];
    // Dedups (userId, txId) so one user with multiple keys produces one UNNEST row.
    const notificationDismissalKeys = new Set<string>();
    // DTOs with persistable side-effects; drives status recompute + NATS emission.
    const transactionsToProcess = new Map<number, Transaction>();

    type DtoIntermediate = {
      transaction: Transaction;
      publicKeys: PublicKey[];
      newBytes: Buffer;
      isSameBytes: boolean;
      tool: string | null;
    };
    const intermediate = new Map<number, DtoIntermediate>();
    const allPubKeyStrings = new Set<string>();

    // Two-pass: defer UserKey resolution to a single bulk find below (was N+1).
    for (const { id, signatureMap: map, tool } of dto) {
      const transaction = transactionMap.get(id)!;

      try {
        if (!(await this.verifyAccess(transaction, user))) {
          throw new BadRequestException(ErrorCodes.TNF);
        }

        if (
          transaction.status !== TransactionStatus.WAITING_FOR_SIGNATURES &&
          transaction.status !== TransactionStatus.WAITING_FOR_EXECUTION &&
          transaction.status !== TransactionStatus.READY_FOR_REVIEW
        )
          throw new BadRequestException(ErrorCodes.TNRS);

        try {
          assertTransactionKeysReviewable(transaction.transactionBytes);
        } catch (error) {
          throw new BadRequestException(error instanceof Error ? error.message : 'Invalid transaction keys');
        }
        const sdkTransaction = SDKTransaction.fromBytes(transaction.transactionBytes);
        if (isExpired(sdkTransaction)) throw new BadRequestException(ErrorCodes.TE);

        // Verify ALL signatures (including already-signed keys); returns only (deduped) keys
        // not already on the transaction. Throws if any signature is invalid.
        const { data: validResult, error } = safe<ReturnType<typeof validateSignature>>(
          validateSignature.bind(this, sdkTransaction, map),
        );
        const validNewKeys = validResult?.newPublicKeys ?? [];
        if (error) throw new BadRequestException(ErrorCodes.ISNMPN);

        for (const publicKey of validNewKeys) {
          sdkTransaction.addSignature(publicKey, map);
        }

        const originalBytes = transaction.transactionBytes;
        const newBytes = Buffer.from(sdkTransaction.toBytes());
        const isSameBytes = newBytes.equals(originalBytes);

        for (const pk of validNewKeys) {
          allPubKeyStrings.add(pk.toStringRaw());
          allPubKeyStrings.add(pk.toStringDer());
        }

        intermediate.set(id, { transaction, publicKeys: validNewKeys, newBytes, isSameBytes, tool: tool ?? 'api' });
      } catch (error) {
        if (!(error instanceof BadRequestException)) {
          const errorStack = error instanceof Error ? error.stack : null;
          const errorMessage = error instanceof Error ? error.message : String(error);
          this.logger.error(
            `[TX ${id}] Unexpected error during signature import`,
            errorStack ?? errorMessage,
          );
        }
        results.set(id, {
          id,
          error:
            (error instanceof BadRequestException)
              ? error.message
              : 'An unexpected error occurred while importing the signatures',
        });
      }
    }

    // Soft-deleted UserKeys excluded by default — a revoked key must not regain
    // signer access via a historical import. Buckets are arrays because
    // UserKey.publicKey is indexed but not unique (users can share a key).
    const userKeysByPublicKey = new Map<string, UserKey[]>();
    if (allPubKeyStrings.size > 0) {
      const userKeys = await this.entityManager.find(UserKey, {
        where: { publicKey: In([...allPubKeyStrings]) },
      });
      for (const uk of userKeys) {
        const bucket = userKeysByPublicKey.get(uk.publicKey);
        if (bucket) bucket.push(uk);
        else userKeysByPublicKey.set(uk.publicKey, [uk]);
      }
    }

    for (const [id, { transaction, publicKeys, newBytes, isSameBytes, tool }] of intermediate) {
      // Create TransactionSigner rows for any keys found in the imported signatures (issue #2552).
      const newSignersForDto: NewSignerRow[] = [];
      if (publicKeys.length > 0) {
        let txExistingSigners = signersByTransaction.get(id);
        if (!txExistingSigners) {
          txExistingSigners = new Set<number>();
          signersByTransaction.set(id, txExistingSigners);
        }
        for (const pk of publicKeys) {
          const matches = [
            ...(userKeysByPublicKey.get(pk.toStringRaw()) ?? []),
            ...(userKeysByPublicKey.get(pk.toStringDer()) ?? []),
          ];
          for (const uk of matches) {
            if (txExistingSigners.has(uk.id)) continue;
            txExistingSigners.add(uk.id);
            newSignersForDto.push({ userId: uk.userId, transactionId: id, userKeyId: uk.id, recorderId: user.id, tool, version });
          }
        }
      }

      // Skip duplicate imports so we don't emit spurious status-update events.
      if (isSameBytes && newSignersForDto.length === 0) {
        results.set(id, { id });
        continue;
      }

      if (!isSameBytes) {
        transaction.transactionBytes = newBytes;
        updates.set(id, {
          id,
          transactionBytes: newBytes,
        });
      }

      for (const row of newSignersForDto) {
        newSignerRows.push(row);
        const dismissalKey = `${row.userId}:${id}`;
        if (!notificationDismissalKeys.has(dismissalKey)) {
          notificationDismissalKeys.add(dismissalKey);
          notificationDismissals.push({ userId: row.userId, transactionId: id });
        }
      }

      transactionsToProcess.set(id, transaction);
    }

    const BATCH_SIZE = 500;
    const updateArray = Array.from(updates.values());
    let dismissedRows: Array<{ id: number; userId: number }> = [];
    let committed = false;

    // Bytes + signer rows + dismissals must commit together atomically.
    if (updateArray.length > 0 || newSignerRows.length > 0) {
      try {
        await this.dataSource.transaction(async manager => {
          if (updateArray.length > 0) {
            for (let i = 0; i < updateArray.length; i += BATCH_SIZE) {
              const batch = updateArray.slice(i, i + BATCH_SIZE);

              let caseSQL = 'CASE id ';
              const params: Record<string, unknown> = {};

              batch.forEach((update, idx) => {
                caseSQL += `WHEN :id${idx} THEN :bytes${idx}::bytea `;
                params[`id${idx}`] = update.id;
                params[`bytes${idx}`] = update.transactionBytes;
              });
              caseSQL += 'END';

              await manager
                .createQueryBuilder()
                .update(Transaction)
                .set({ transactionBytes: () => caseSQL, updatedAt: () => 'NOW()' })
                .where('id IN (:...ids)', { ids: batch.map(u => u.id) })
                .setParameters(params)
                .execute();
            }
          }

          if (newSignerRows.length > 0) {
            await manager
              .createQueryBuilder()
              .insert()
              .into(TransactionSigner)
              .values(newSignerRows)
              .execute();
          }

          if (notificationDismissals.length > 0) {
            const userIds = notificationDismissals.map(n => n.userId);
            const txIds = notificationDismissals.map(n => n.transactionId);
            const [rows] = await manager.query(
              `
              WITH input(user_id, tx_id) AS (
                SELECT * FROM UNNEST($1::int[], $2::int[])
              )
              UPDATE notification_receiver nr
              SET "isRead" = true,
                  "updatedAt" = NOW()
              FROM notification n, input i
              WHERE nr."notificationId" = n.id
                AND n.type = 'TRANSACTION_INDICATOR_SIGN'
                AND i.tx_id = n."entityId"
                AND i.user_id = nr."userId"
                AND nr."isRead" = false
              RETURNING nr.id, nr."userId"
              `,
              [userIds, txIds],
            );
            if (Array.isArray(rows)) {
              dismissedRows = rows;
            }
          }
        });
        committed = true;

        for (const id of transactionsToProcess.keys()) {
          results.set(id, { id });
        }
      } catch (err) {
        this.logger.error(
          'Failed to persist imported signatures atomically',
          err instanceof Error ? err.stack : String(err),
        );
        const message = ErrorCodes.FST;
        for (const id of transactionsToProcess.keys()) {
          results.set(id, { id, error: message });
        }
        transactionsToProcess.clear();
        dismissedRows = [];
      }
    }

    if (dismissedRows.length > 0) {
      emitDismissedNotifications(this.notificationsPublisher, dismissedRows);
    }

    // Status recompute runs only after commit; rollback path clears transactionsToProcess.
    if (committed && transactionsToProcess.size > 0) {
      let statusMap = new Map<number, TransactionStatus>();
      try {
        const result = await processTransactionStatus(
          this.repo,
          this.transactionSignatureService,
          Array.from(transactionsToProcess.values()),
        );
        if (result) statusMap = result;
      } catch (err) {
        this.logger.error(
          'processTransactionStatus failed on import',
          err instanceof Error ? err.stack : String(err),
        );
      }

      // Payload shape mirrors SignersService.updateStatusesAndNotify for NATS consumers.
      const changed: number[] = [];
      const unchanged: number[] = [];
      for (const id of transactionsToProcess.keys()) {
        if (statusMap.has(id)) {
          changed.push(id);
        } else {
          unchanged.push(id);
        }
      }

      if (changed.length > 0) {
        emitTransactionStatusUpdate(
          this.notificationsPublisher,
          changed.map(id => ({ entityId: id })),
        );
      }
      if (unchanged.length > 0) {
        emitTransactionUpdate(
          this.notificationsPublisher,
          unchanged.map(id => ({ entityId: id })),
        );
      }
    }

    return Array.from(results.values());
  }

  /* Cancel the transaction if the valid start has not come yet. */
  async cancelTransaction(id: number, user: User): Promise<boolean> {
    await this.cancelTransactionWithOutcome(id, user);
    return true;
  }

  async cancelTransactionWithOutcome(
    id: number,
    user: User,
  ): Promise<CancelTransactionOutcome> {
    const transaction = await this.getTransactionForCreator(id, user);

    if (transaction.status === TransactionStatus.CANCELED) {
      return CancelTransactionOutcome.ALREADY_CANCELED;
    }

    if (!this.cancelableStatuses.includes(transaction.status)) {
      throw new BadRequestException(ErrorCodes.OTIP);
    }

    const executedAt = new Date();
    const updateResult = await this.repo
      .createQueryBuilder()
      .update(Transaction)
      .set({ status: TransactionStatus.CANCELED, executedAt })
      .where('id = :id', { id })
      .andWhere('status IN (:...statuses)', { statuses: this.cancelableStatuses })
      .execute();

    if (updateResult.affected && updateResult.affected > 0) {
      emitTransactionStatusUpdate(
        this.notificationsPublisher,
        [{
          entityId: id,
          additionalData: {
            transactionId: transaction.transactionId,
            network: transaction.mirrorNetwork,
          },
        }],
      );
      await this.transactionSnapshotService.captureForTransaction(id, executedAt);

      return CancelTransactionOutcome.CANCELED;
    }

    // Race-safe fallback: state changed between read and update, so re-check current status.
    const latestTransaction = await this.getTransactionForCreator(id, user);
    if (latestTransaction.status === TransactionStatus.CANCELED) {
      return CancelTransactionOutcome.ALREADY_CANCELED;
    }
    if (!this.cancelableStatuses.includes(latestTransaction.status)) {
      throw new BadRequestException(ErrorCodes.OTIP);
    }
    throw new ConflictException('Cancellation conflict');
  }

  /* Archive the transaction if the transaction is sign only. */
  async archiveTransaction(id: number, user: User): Promise<boolean> {
    const transaction = await this.getTransactionForCreator(id, user);

    if (
      ![TransactionStatus.READY_FOR_REVIEW, TransactionStatus.WAITING_FOR_SIGNATURES, TransactionStatus.WAITING_FOR_EXECUTION].includes(
        transaction.status,
      ) &&
      !transaction.isManual
    ) {
      throw new BadRequestException(ErrorCodes.OMTIP);
    }

    const executedAt = new Date();
    await this.repo.update({ id }, { status: TransactionStatus.ARCHIVED, executedAt });
    await this.transactionSnapshotService.captureForTransaction(id, executedAt);
    emitTransactionStatusUpdate(
      this.notificationsPublisher,
      [{
        entityId: transaction.id,
        additionalData: {
          transactionId: transaction.transactionId,
          network: transaction.mirrorNetwork,
        },
      }],
    );

    return true;
  }

  /* Sends, or prepares, the transaction for execution if the transaction is manual. */
  async executeTransaction(id: number, user: User): Promise<boolean> {
    const transaction = await this.getTransactionForCreator(id, user);

    if (!transaction.isManual) {
      throw new BadRequestException(ErrorCodes.IO);
    }

    if (transaction.validStart.getTime() > Date.now()) {
      await this.repo.update({ id }, { isManual: false });
      emitTransactionUpdate(this.notificationsPublisher, [{ entityId: transaction.id }]);
    } else {
      await this.executeService.executeTransaction(transaction);
    }

    return true;
  }

  /* Get the transaction with the provided id if user has access */
  async getTransactionWithVerifiedAccess(transactionId: number | TransactionId, user: User) {
    const transaction = await this.getTransactionById(transactionId);
    if (transaction === null) {
      throw new BadRequestException(ErrorCodes.TNF);
    }

    if (!(await this.verifyAccess(transaction, user))) {
      throw new ForbiddenException("You don't have permission to view this transaction");
    }
    return transaction;
  }

  async attachTransactionSigners(transaction: Transaction) {
    if (!transaction) throw new BadRequestException(ErrorCodes.TNF);

    transaction.signers = await this.entityManager.find(TransactionSigner, {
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
  }

  async verifyAccess(transaction: Transaction, user: User): Promise<boolean> {
    if (!transaction) throw new BadRequestException(ErrorCodes.TNF);

    if (
      [
        TransactionStatus.EXECUTED,
        TransactionStatus.FAILED,
      ].includes(transaction.status)
    )
      return true;

    const requiredKeyIds = await this.getUserKeysToSign(transaction, user, true);

    if (transaction.observers === undefined || transaction.reviewerLists === undefined) {
      // Every caller of verifyAccess must eager-load `observers` and
      // `reviewerLists: { members: true }` together. An unloaded relation here would
      // silently read as "not an observer/reviewer" (transaction.observers?.some(...)
      // or transaction.reviewerLists?.some(...) on undefined resolves to false) rather
      // than erroring, which is a much worse failure mode than this loud one.
      throw new InternalServerErrorException(
        'verifyAccess requires the observers and reviewerLists relations to be loaded',
      );
    }

    return (
      requiredKeyIds.length !== 0 ||
      transaction.creatorKey?.userId === user.id ||
      transaction.observers.some(o => o.userId === user.id) ||
      transaction.reviewerLists.some(list =>
        list.members.some(m => m.userId === user.id),
      )
    );
  }

  async getTransactionSignersForTransactions(
    transactionIds: number[]
  ): Promise<TransactionSigner[]> {
    if (!transactionIds.length) return [];

    return this.entityManager.find(TransactionSigner, {
      where: {
        transactionId: In(transactionIds),
      },
      relations: {
        userKey: true,
      },
      withDeleted: true,
    });
  }

  async getTransactionObserversForTransactions(
    transactionIds: number[],
  ): Promise<TransactionObserver[]> {
    if (!transactionIds.length) {
      return [];
    }

    return this.entityManager.find(TransactionObserver, {
      where: {
        transactionId: In(transactionIds),
      },
    });
  }

  /* Get the user keys that are required for a given transaction */
  async getUserKeysToSign(transaction: Transaction, user: User, showAll: boolean = false): Promise<number[]> {
    return userKeysRequiredToSign(transaction, user, this.transactionSignatureService, this.entityManager, showAll);
  }

  async getTransactionForCreator(id: number, user: User) {
    const transaction = await this.getTransactionById(id);

    if (!transaction) {
      throw new BadRequestException(ErrorCodes.TNF);
    }

    if (transaction.creatorKey?.userId !== user.id) {
      throw new ForbiddenException('Only the creator has access to this transaction');
    }

    return transaction;
  }

  private extractTransactionEntities(
    sdkTx: SDKTransaction,
    network: string,
  ): Pick<TransactionEntity, 'hederaId' | 'network' | 'entityRole'>[] {
    const raw: Pick<TransactionEntity, 'hederaId' | 'network' | 'entityRole'>[] = [];

    const feePayerId = sdkTx.transactionId?.accountId;
    if (feePayerId) {
      raw.push({ hederaId: feePayerId.toString(), network, entityRole: EntityRole.FEE_PAYER });
    }

    if (sdkTx instanceof TransferTransaction) {
      for (const transfer of sdkTx.hbarTransfersList) {
        raw.push({
          hederaId: transfer.accountId.toString(),
          network,
          entityRole: transfer.amount.isNegative() ? EntityRole.SENDER : EntityRole.RECEIVER,
        });
      }
    }

    if (sdkTx instanceof AccountUpdateTransaction && sdkTx.accountId) {
      raw.push({ hederaId: sdkTx.accountId.toString(), network, entityRole: EntityRole.ACCOUNT });
    }
    if (sdkTx instanceof AccountDeleteTransaction && sdkTx.accountId) {
      raw.push({ hederaId: sdkTx.accountId.toString(), network, entityRole: EntityRole.ACCOUNT });
    }
    if (sdkTx instanceof NodeCreateTransaction && sdkTx.accountId) {
      raw.push({ hederaId: sdkTx.accountId.toString(), network, entityRole: EntityRole.ACCOUNT });
    }
    if (sdkTx instanceof NodeUpdateTransaction && sdkTx.accountId) {
      raw.push({ hederaId: sdkTx.accountId.toString(), network, entityRole: EntityRole.ACCOUNT });
    }

    if (sdkTx instanceof FileAppendTransaction && sdkTx.fileId) {
      raw.push({ hederaId: sdkTx.fileId.toString(), network, entityRole: EntityRole.FILE });
    }
    if (sdkTx instanceof FileUpdateTransaction && sdkTx.fileId) {
      raw.push({ hederaId: sdkTx.fileId.toString(), network, entityRole: EntityRole.FILE });
    }
    if (sdkTx instanceof FileDeleteTransaction && sdkTx.fileId) {
      raw.push({ hederaId: sdkTx.fileId.toString(), network, entityRole: EntityRole.FILE });
    }

    if (sdkTx instanceof NodeUpdateTransaction && sdkTx.nodeId) {
      raw.push({ hederaId: sdkTx.nodeId.toString(), network, entityRole: EntityRole.NODE });
    }
    if (sdkTx instanceof NodeDeleteTransaction && sdkTx.nodeId) {
      raw.push({ hederaId: sdkTx.nodeId.toString(), network, entityRole: EntityRole.NODE });
    }
    if (sdkTx instanceof RegisteredNodeUpdateTransaction && sdkTx.registeredNodeId) {
      raw.push({ hederaId: sdkTx.registeredNodeId.toString(), network, entityRole: EntityRole.NODE });
    }
    if (sdkTx instanceof RegisteredNodeDeleteTransaction && sdkTx.registeredNodeId) {
      raw.push({ hederaId: sdkTx.registeredNodeId.toString(), network, entityRole: EntityRole.NODE });
    }

    const seen = new Set<string>();
    return raw.filter(e => {
      const key = `${e.hederaId}|${e.network}|${e.entityRole}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /**
   * Validates the ad-hoc reviewers and observers sent with create: no duplicate reviewers,
   * threshold within the member count, every user exists, and every reviewer key is an
   * active key of that same user (it signs their review attestation later).
   *
   * Duplicate reviewers are rejected (they would break the threshold semantics and the
   * unique member index). An observer repeated with the same role is harmless and is
   * deduplicated when created in createTransactions, as the old endpoint did; the same
   * observer with different roles is ambiguous and rejected.
   */
  private async validateReviewersAndObservers(
    dtos: Pick<CreateTransactionDto, 'reviewers' | 'observerUsers'>[],
  ): Promise<void> {
    const userIds = new Set<number>();
    const keyIds = new Set<number>();

    for (const { reviewers, observerUsers } of dtos) {
      const observerRoles = new Map<number, Role>();
      for (const { userId, role } of observerUsers ?? []) {
        const resolved = role ?? Role.FULL;
        const previous = observerRoles.get(userId);
        if (previous !== undefined && previous !== resolved) {
          throw new BadRequestException(ErrorCodes.OCR);
        }
        observerRoles.set(userId, resolved);
        userIds.add(userId);
      }
      if (!reviewers) continue;

      const reviewerIds = reviewers.members.map(m => m.userId);
      if (new Set(reviewerIds).size !== reviewerIds.length) {
        throw new BadRequestException(ErrorCodes.RGDM);
      }
      if (reviewers.threshold !== undefined && reviewers.threshold > reviewers.members.length) {
        throw new BadRequestException(ErrorCodes.RGMT);
      }
      reviewers.members.forEach(m => {
        userIds.add(m.userId);
        keyIds.add(m.userKeyId);
      });
    }

    if (userIds.size === 0) return;

    const users = await this.entityManager.find(User, {
      where: { id: In([...userIds]) },
      select: { id: true },
    });
    if (users.length !== userIds.size) throw new BadRequestException(ErrorCodes.UNF);

    if (keyIds.size === 0) return;

    const keys = await this.entityManager.find(UserKey, {
      where: { id: In([...keyIds]) },
      select: { id: true, userId: true },
    });
    const ownerByKey = new Map(keys.map(k => [k.id, k.userId]));
    for (const { reviewers } of dtos) {
      for (const m of reviewers?.members ?? []) {
        if (ownerByKey.get(m.userKeyId) !== m.userId) throw new BadRequestException(ErrorCodes.KNF);
      }
    }
  }

  /**
   * Validate and prepare a single transaction
   */
  private async validateAndPrepareTransaction(
    dto: CreateTransactionDto,
    user: User,
    client: Client,
  ) {
    const creatorKey = user.keys.find(key => key.id === dto.creatorKeyId);

    if (!creatorKey) {
      throw new BadRequestException(`Creator key ${dto.creatorKeyId} not found`);
    }

    const publicKey = PublicKey.fromString(creatorKey.publicKey);

    // Verify signature
    const validSignature = publicKey.verify(dto.transactionBytes, dto.signature);
    if (!validSignature) {
      throw new BadRequestException(ErrorCodes.SNMP);
    }

    // Parse SDK transaction
    const sdkTransaction = SDKTransaction.fromBytes(dto.transactionBytes);

    // Check the transaction is frozen, cannot require it to be frozen, breaks backwards compatibility
    if (!sdkTransaction.isFrozen()) {
      sdkTransaction.freezeWith(client);
    }
    const transactionId = sdkTransaction.transactionId!;
    const validStart = transactionId.validStart!;

    // Check if expired
    if (isExpired(sdkTransaction)) {
      throw new BadRequestException(ErrorCodes.TE);
    }

    // Check size
    if (isTransactionBodyOverMaxSize(sdkTransaction)) {
      throw new BadRequestException(ErrorCodes.TOS);
    }

    // Check nodes
    const allowedNodes = getNodeAccountIdsFromClientNetwork(client);
    if (!isTransactionValidForNodes(sdkTransaction, allowedNodes)) {
      throw new BadRequestException(ErrorCodes.TNVN);
    }

    const transactionHash = await sdkTransaction.getTransactionHash();
    const transactionType = getTransactionTypeEnumValue(sdkTransaction);

    // Extract the public keys of any "new key" the transaction is introducing
    // (e.g. the new account/admin key) so the notification subsystem can route
    // sign requests to the right users. The rule for what counts as a new key
    // is owned by each transaction model's `getNewKeys()` — adding a new type
    // therefore only requires registering a model in TransactionFactory, not
    // editing this service.
    let publicKeys: string[] | null = null;
    try {
      const newKeys = TransactionFactory.fromTransaction(sdkTransaction).getNewKeys();
      if (newKeys.length > 0) {
        publicKeys = newKeys.flatMap(k => flattenKeyList(k).map(pk => pk.toStringRaw()));
      }
    } catch (error) {
      // Log but don't fail - publicKeys will remain null
      console.error(`Failed to extract public keys from transaction ${sdkTransaction.transactionId}:`, error);
    }

    return {
      name: dto.name,
      type: transactionType,
      description: dto.description,
      transactionId: transactionId.toString(),
      transactionHash: encodeUint8Array(transactionHash),
      transactionBytes: sdkTransaction.toBytes(),
      // The exact bytes the creator signed (possibly unfrozen, from older clients), so clients
      // can verify the signature against them
      unsignedTransactionBytes: dto.transactionBytes,
      creatorKeyId: dto.creatorKeyId,
      signature: dto.signature,
      mirrorNetwork: dto.mirrorNetwork,
      validStart: validStart.toDate(),
      isManual: dto.isManual,
      cutoffAt: dto.cutoffAt,
      publicKeys,
      sdkTransaction,
    };
  }

  /* Splits the status filter into bypass (EXECUTED/FAILED) and non-bypass buckets. */
  private getHistoryStatusBuckets(filtering: Filtering[]): {
    bypassStatuses: TransactionStatus[];
    nonBypassStatuses: TransactionStatus[];
  } {
    const bypassGroup = [TransactionStatus.EXECUTED, TransactionStatus.FAILED];
    const nonBypassGroup = [TransactionStatus.EXPIRED, TransactionStatus.CANCELED, TransactionStatus.ARCHIVED];
    const allHistoryStatuses = [...bypassGroup, ...nonBypassGroup];

    const statusFilter = filtering?.find(f => f.property === 'status');

    let allowed = allHistoryStatuses;

    if (statusFilter) {
      const values = statusFilter.value.split(',').map(v => v.trim()) as TransactionStatus[];
      const validValues = values.filter(s => allHistoryStatuses.includes(s));

      switch (statusFilter.rule) {
        case 'eq':
          allowed = allHistoryStatuses.includes(values[0]) ? [values[0]] : allHistoryStatuses;
          break;
        case 'in':
          allowed = validValues;
          break;
        case 'neq':
          allowed = allHistoryStatuses.filter(s => !values.includes(s));
          break;
        case 'nin':
          allowed = allHistoryStatuses.filter(s => !validValues.includes(s));
          break;
        default:
          // keep all
      }
    }

    return {
      bypassStatuses: allowed.filter(s => bypassGroup.includes(s)),
      nonBypassStatuses: allowed.filter(s => nonBypassGroup.includes(s)),
    };
  }
}
