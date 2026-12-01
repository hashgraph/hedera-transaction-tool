import { DataSource } from 'typeorm';

import {
  EntityRole,
  ReviewerGroup,
  ReviewerGroupMember,
  ReviewerRule,
  Transaction,
  TransactionEntity,
  TransactionReviewerList,
  TransactionReviewerListMember,
  TransactionStatus,
  TransactionType,
  User,
  UserKey,
  UserStatus,
} from '@entities';
import { createTestPostgresDataSource } from '../../../../test-utils/postgres-test-db';

import { ReviewerAssignmentService, ReviewerDigestMismatchError } from './reviewer-assignment.service';
import { computeReviewerDigest, toCanonicalGroups } from './reviewer-digest';

/**
 * Integration tests for ReviewerAssignmentService against a real Postgres container.
 *
 * The unit spec mocks the EntityManager, so it never runs the real rule query
 * (hederaId IN, transactionType NULL-or-equal), soft-delete filtering, the members
 * relation load, or a rollback after a digest mismatch.
 */
describe('ReviewerAssignmentService - Integration', () => {
  const NETWORK = 'testnet';

  let dataSource: DataSource;
  let cleanup: () => Promise<void>;
  let service: ReviewerAssignmentService;

  beforeAll(async () => {
    const testDb = await createTestPostgresDataSource();
    dataSource = testDb.dataSource;
    cleanup = testDb.cleanup;
  }, 120_000);

  afterAll(async () => {
    await cleanup();
  });

  beforeEach(async () => {
    service = new ReviewerAssignmentService();
    for (const entity of [
      TransactionReviewerListMember,
      TransactionReviewerList,
      TransactionEntity,
      Transaction,
      ReviewerRule,
      ReviewerGroupMember,
      ReviewerGroup,
      UserKey,
      User,
    ]) {
      await dataSource.getRepository(entity).createQueryBuilder().delete().execute();
    }
  });

  let counter = 0;
  const createUserWithKey = async () => {
    counter += 1;
    const user = await dataSource.getRepository(User).save({
      email: `user${counter}@test.com`,
      password: 'hashed',
      status: UserStatus.NONE,
      admin: false,
    });
    const key = await dataSource.getRepository(UserKey).save({ userId: user.id, publicKey: `pub-key-${counter}` });
    return { user, key };
  };

  const createGroup = async (name: string, threshold: number, memberCount: number) => {
    const group = await dataSource.getRepository(ReviewerGroup).save({ name, description: null, threshold });
    const members: { userId: number; userKeyId: number }[] = [];
    for (let i = 0; i < memberCount; i++) {
      const { user, key } = await createUserWithKey();
      await dataSource
        .getRepository(ReviewerGroupMember)
        .save({ groupId: group.id, userId: user.id, userKeyId: key.id });
      members.push({ userId: user.id, userKeyId: key.id });
    }
    return { group, members };
  };

  const createRule = (groupId: number, overrides: Partial<ReviewerRule> = {}) =>
    dataSource.getRepository(ReviewerRule).save({
      groupId,
      hederaId: '0.0.1',
      network: NETWORK,
      entityRole: null,
      transactionType: null,
      ...overrides,
    });

  const createTransaction = async () => {
    const { key } = await createUserWithKey();
    const tx = await dataSource.getRepository(Transaction).save({
      name: 'Test Transaction',
      type: TransactionType.ACCOUNT_CREATE,
      description: 'Test Transaction',
      transactionId: `0.0.1@${Date.now()}.${counter}`,
      transactionHash: `hash-${counter}`,
      transactionBytes: Buffer.from('tx-bytes'),
      unsignedTransactionBytes: Buffer.from('unsigned'),
      status: TransactionStatus.WAITING_FOR_SIGNATURES,
      creatorKeyId: key.id,
      signature: Buffer.from('signature'),
      validStart: new Date(),
      mirrorNetwork: NETWORK,
    });
    await dataSource
      .getRepository(TransactionEntity)
      .save({ transactionId: tx.id, hederaId: '0.0.1', network: NETWORK, entityRole: EntityRole.FEE_PAYER });
    return { tx, key };
  };

  const entities = [{ hederaId: '0.0.1', entityRole: EntityRole.FEE_PAYER }];

  describe('match', () => {
    it('returns the group with its members for a matching rule', async () => {
      const { group, members } = await createGroup('Finance', 1, 2);
      await createRule(group.id);

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe(group.id);
      expect(result[0].members.map(m => m.userId).sort()).toEqual(members.map(m => m.userId).sort());
    });

    it('applies the transaction type filter: null matches any, otherwise must be equal', async () => {
      const anyType = await createGroup('Any type', 1, 1);
      const sameType = await createGroup('Same type', 1, 1);
      const otherType = await createGroup('Other type', 1, 1);
      await createRule(anyType.group.id);
      await createRule(sameType.group.id, { transactionType: TransactionType.ACCOUNT_CREATE });
      await createRule(otherType.group.id, { transactionType: TransactionType.FILE_UPDATE });

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);

      expect(result.map(g => g.id).sort()).toEqual([anyType.group.id, sameType.group.id].sort());
    });

    it('applies the entity role filter and the network filter', async () => {
      const wrongRole = await createGroup('Wrong role', 1, 1);
      const wrongNetwork = await createGroup('Wrong network', 1, 1);
      const rightRole = await createGroup('Right role', 1, 1);
      await createRule(wrongRole.group.id, { entityRole: EntityRole.SENDER });
      await createRule(wrongNetwork.group.id, { network: 'mainnet' });
      await createRule(rightRole.group.id, { entityRole: EntityRole.FEE_PAYER });

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);

      expect(result.map(g => g.id)).toEqual([rightRole.group.id]);
    });

    it('ignores soft-deleted rules and soft-deleted groups', async () => {
      const deletedRule = await createGroup('Deleted rule', 1, 1);
      const deletedGroup = await createGroup('Deleted group', 1, 1);
      const rule = await createRule(deletedRule.group.id);
      await createRule(deletedGroup.group.id);
      await dataSource.getRepository(ReviewerRule).softDelete(rule.id);
      await dataSource.getRepository(ReviewerGroup).softDelete(deletedGroup.group.id);

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);

      expect(result).toEqual([]);
    });

    it('omits a matched group that has no members', async () => {
      const { group } = await createGroup('Empty', 1, 0);
      await createRule(group.id);

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);

      expect(result).toEqual([]);
    });

    it('returns each group once even when several rules match', async () => {
      const { group } = await createGroup('Many rules', 1, 1);
      await createRule(group.id);
      await createRule(group.id, { entityRole: EntityRole.FEE_PAYER });

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);

      expect(result).toHaveLength(1);
    });
  });

  describe('assign', () => {
    it('snapshots matched groups into reviewer lists when the digest matches the preview', async () => {
      const { group, members } = await createGroup('Finance', 2, 2);
      await createRule(group.id);
      const { tx } = await createTransaction();

      // What the preview endpoint would have returned.
      const previewed = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, dataSource.manager);
      const digest = computeReviewerDigest(toCanonicalGroups(previewed));

      const assigned = await dataSource.transaction(em =>
        service.assign(tx.id, TransactionType.ACCOUNT_CREATE, NETWORK, em, digest),
      );

      expect(assigned).toBe(true);
      const lists = await dataSource
        .getRepository(TransactionReviewerList)
        .find({ where: { transactionId: tx.id }, relations: { members: true } });
      expect(lists).toHaveLength(1);
      expect(lists[0]).toEqual(expect.objectContaining({ name: 'Finance', threshold: 2 }));
      expect(lists[0].members.map(m => m.userKeyId).sort()).toEqual(members.map(m => m.userKeyId).sort());
    });

    it('writes nothing and reports the new digest when the groups changed after the preview', async () => {
      const { group } = await createGroup('Finance', 1, 1);
      await createRule(group.id);
      const { tx } = await createTransaction();
      const stale = computeReviewerDigest([]); // preview happened before the rule existed

      const error = await dataSource
        .transaction(em => service.assign(tx.id, TransactionType.ACCOUNT_CREATE, NETWORK, em, stale))
        .catch(e => e);

      expect(error).toBeInstanceOf(ReviewerDigestMismatchError);
      expect(error.groups.map((g: any) => g.id)).toEqual([group.id]);
      expect(await dataSource.getRepository(TransactionReviewerList).count()).toBe(0);
      expect(await dataSource.getRepository(TransactionReviewerListMember).count()).toBe(0);
    });

    it('is skipped (no check) when no digest is given', async () => {
      const { group } = await createGroup('Finance', 1, 1);
      await createRule(group.id);
      const { tx } = await createTransaction();

      const assigned = await dataSource.transaction(em =>
        service.assign(tx.id, TransactionType.ACCOUNT_CREATE, NETWORK, em),
      );

      expect(assigned).toBe(true);
    });
  });

  describe('assignAdHoc', () => {
    it('stores an unnamed list next to auto-matched ones with real foreign keys', async () => {
      const { group } = await createGroup('Finance', 1, 1);
      await createRule(group.id);
      const { tx } = await createTransaction();
      const a = await createUserWithKey();
      const b = await createUserWithKey();

      await dataSource.transaction(async em => {
        await service.assign(tx.id, TransactionType.ACCOUNT_CREATE, NETWORK, em);
        await service.assignAdHoc(
          tx.id,
          {
            members: [
              { userId: a.user.id, userKeyId: a.key.id },
              { userId: b.user.id, userKeyId: b.key.id },
            ],
          },
          em,
        );
      });

      const lists = await dataSource
        .getRepository(TransactionReviewerList)
        .find({ where: { transactionId: tx.id }, relations: { members: true }, order: { id: 'ASC' } });
      expect(lists.map(l => [l.name, l.threshold, l.members.length])).toEqual([
        ['Finance', 1, 1],
        [null, 2, 2], // ad-hoc: unnamed, threshold defaults to every member
      ]);
    });

    it('rejects a member whose key does not exist (foreign key)', async () => {
      const { tx } = await createTransaction();
      const a = await createUserWithKey();

      await expect(
        dataSource.transaction(em =>
          service.assignAdHoc(tx.id, { members: [{ userId: a.user.id, userKeyId: 999_999 }] }, em),
        ),
      ).rejects.toThrow();
      expect(await dataSource.getRepository(TransactionReviewerList).count()).toBe(0);
    });
  });
});
