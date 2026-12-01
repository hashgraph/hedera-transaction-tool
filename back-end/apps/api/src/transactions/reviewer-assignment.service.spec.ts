import { mockDeep } from 'jest-mock-extended';
import { EntityManager } from 'typeorm';

import {
  EntityRole,
  ReviewerGroup,
  ReviewerRule,
  TransactionEntity,
  TransactionReviewerList,
  TransactionType,
} from '@entities';

import { ReviewerAssignmentService, ReviewerDigestMismatchError } from './reviewer-assignment.service';
import { computeReviewerDigest, toCanonicalGroups } from './reviewer-digest';

const NETWORK = 'testnet';

function makeRule(overrides: Partial<ReviewerRule> = {}): ReviewerRule {
  return {
    id: 1,
    groupId: 10,
    hederaId: '0.0.1',
    network: NETWORK,
    entityRole: null,
    transactionType: null,
    createdAt: new Date(),
    deletedAt: null as any,
    changeRecords: [],
    group: null as any,
    ...overrides,
  };
}

function makeEntity(overrides: Partial<TransactionEntity> = {}): TransactionEntity {
  return {
    id: 1,
    transactionId: 1,
    hederaId: '0.0.1',
    network: NETWORK,
    entityRole: EntityRole.FEE_PAYER,
    createdAt: new Date(),
    transaction: null as any,
    ...overrides,
  };
}

describe('ReviewerAssignmentService', () => {
  let service: ReviewerAssignmentService;
  let em: ReturnType<typeof mockDeep<EntityManager>>;

  beforeEach(() => {
    service = new ReviewerAssignmentService();
    em = mockDeep<EntityManager>();
    em.create.mockImplementation((_entity: any, data: any) => ({ ...data }));
    em.save.mockImplementation(async (_entity: any, data: any) => {
      if (Array.isArray(data)) {
        data.forEach((d: any, i: number) => { if (!d.id) d.id = i + 1; });
        return data;
      }
      if (!data.id) data.id = 1;
      return data;
    });
    em.find.mockResolvedValue([]);
    em.findOne.mockResolvedValue(null);
  });

  describe('assign', () => {
    it('returns false and skips snapshots when no rules match', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]); // entities
      em.find.mockResolvedValueOnce([]);             // no rules

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(false);
      expect(em.find).toHaveBeenCalledTimes(2); // entities + rules, no group lookup
    });

    it('normalizes case and whitespace before looking up reviewer rules', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([]);

      await service.assign(1, TransactionType.ACCOUNT_CREATE, '  TESTNET  '.toUpperCase(), em);

      expect(em.find).toHaveBeenNthCalledWith(
        2,
        ReviewerRule,
        expect.objectContaining({
          where: expect.objectContaining({ network: NETWORK }),
        }),
      );
    });

    it('returns false when rules exist but none match the transaction', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]); // entity is 0.0.1; rule targets 0.0.999
      em.find.mockResolvedValueOnce([makeRule({ hederaId: '0.0.999' })]);

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(false);
    });

    it('matches a rule with no filters beyond hederaId', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([makeRule({ hederaId: '0.0.1', entityRole: null, transactionType: null })]);

      const group: Partial<ReviewerGroup> = {
        id: 10, name: 'Approvers', description: null, threshold: 1,
        members: [{ userId: 2, userKeyId: 5, groupId: 10 } as any],
      };
      em.find.mockResolvedValueOnce([group as ReviewerGroup]);

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(true);
      expect(em.save).toHaveBeenCalledWith(
        TransactionReviewerList,
        expect.objectContaining({ transactionId: 1, name: 'Approvers', threshold: 1 }),
      );
    });

    it('filters by entity_role when set', async () => {
      // entity is FEE_PAYER; rule requires SENDER
      em.find.mockResolvedValueOnce([makeEntity({ entityRole: EntityRole.FEE_PAYER })]);
      em.find.mockResolvedValueOnce([makeRule({ hederaId: '0.0.1', entityRole: EntityRole.SENDER })]);

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(false);
    });

    it('deduplicates groups matched by multiple rules', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([
        makeRule({ id: 1, groupId: 10, hederaId: '0.0.1' }),
        makeRule({ id: 2, groupId: 10, hederaId: '0.0.1', entityRole: EntityRole.FEE_PAYER }),
      ]);

      const group: Partial<ReviewerGroup> = {
        id: 10, name: 'G', description: null, threshold: 1,
        members: [{ userId: 7, userKeyId: 1, groupId: 10 } as any],
      };
      em.find.mockResolvedValueOnce([group as ReviewerGroup]);

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(true);
      expect(em.find).toHaveBeenCalledTimes(3); // entities + rules + one group lookup
      expect(em.find).toHaveBeenNthCalledWith(3, ReviewerGroup, expect.objectContaining({ where: { id: expect.anything() } }));
      expect(em.save).toHaveBeenCalledWith(TransactionReviewerList, expect.anything());
    });

    it('snapshots all group members including the transaction creator', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([makeRule()]);

      const group: Partial<ReviewerGroup> = {
        id: 10, name: 'G', description: null, threshold: 2,
        members: [
          { userId: 42, userKeyId: 1, groupId: 10 } as any,
          { userId: 99, userKeyId: 2, groupId: 10 } as any,
        ],
      };
      em.find.mockResolvedValueOnce([group as ReviewerGroup]);

      await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      const savedMembers = (em.save as jest.Mock).mock.calls.find(
        ([, data]) => Array.isArray(data),
      )?.[1] as any[];
      expect(savedMembers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ userId: 42 }),
          expect.objectContaining({ userId: 99 }),
        ]),
      );
    });

    it('gracefully skips a group with no members', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([makeRule()]);
      em.find.mockResolvedValueOnce([{ id: 10, name: 'G', description: null, threshold: 1, members: [] }]);

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(false);
      expect(em.save).not.toHaveBeenCalledWith(TransactionReviewerList, expect.anything());
    });

    it('gracefully skips a group when it no longer exists', async () => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([makeRule()]);
      em.find.mockResolvedValueOnce([]); // group deleted

      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toBe(false);
    });
  });

  describe('assign with an expected digest', () => {
    const group = {
      id: 10, name: 'G', description: null, threshold: 1,
      members: [{ userId: 7, userKeyId: 1, groupId: 10 }],
    } as unknown as ReviewerGroup;
    const digest = computeReviewerDigest(toCanonicalGroups([group]));

    beforeEach(() => {
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([makeRule()]);
      em.find.mockResolvedValueOnce([group]);
    });

    it('snapshots when the digest matches', async () => {
      const result = await service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em, digest);

      expect(result).toBe(true);
      expect(em.save).toHaveBeenCalledWith(TransactionReviewerList, expect.anything());
    });

    it('writes nothing and throws with the current groups and digest on mismatch', async () => {
      const error = await service
        .assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em, 'stale')
        .catch(e => e);

      expect(error).toBeInstanceOf(ReviewerDigestMismatchError);
      expect(error.digest).toBe(digest);
      expect(error.groups).toEqual(toCanonicalGroups([group]));
      expect(em.save).not.toHaveBeenCalled();
    });

    it('treats "no groups" as a mismatch when the preview had groups', async () => {
      em.find.mockReset();
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([]);

      await expect(
        service.assign(1, TransactionType.ACCOUNT_CREATE, NETWORK, em, digest),
      ).rejects.toBeInstanceOf(ReviewerDigestMismatchError);
    });

    it('accepts the empty digest when nothing matches and the preview had nothing', async () => {
      em.find.mockReset();
      em.find.mockResolvedValueOnce([makeEntity()]);
      em.find.mockResolvedValueOnce([]);

      const result = await service.assign(
        1, TransactionType.ACCOUNT_CREATE, NETWORK, em, computeReviewerDigest([]),
      );

      expect(result).toBe(false);
    });
  });

  describe('assignAdHoc', () => {
    it('creates one unnamed list with the given threshold and members', async () => {
      await service.assignAdHoc(
        5,
        { members: [{ userId: 2, userKeyId: 20 }, { userId: 3, userKeyId: 30 }], threshold: 1 },
        em,
      );

      expect(em.save).toHaveBeenCalledWith(
        TransactionReviewerList,
        expect.objectContaining({ transactionId: 5, name: null, description: null, threshold: 1 }),
      );
      const members = (em.save as jest.Mock).mock.calls.find(([, d]) => Array.isArray(d))?.[1];
      expect(members).toEqual([
        expect.objectContaining({ listId: 1, userId: 2, userKeyId: 20 }),
        expect.objectContaining({ listId: 1, userId: 3, userKeyId: 30 }),
      ]);
    });

    it('defaults the threshold to every member', async () => {
      await service.assignAdHoc(
        5,
        { members: [{ userId: 2, userKeyId: 20 }, { userId: 3, userKeyId: 30 }] },
        em,
      );

      expect(em.save).toHaveBeenCalledWith(
        TransactionReviewerList,
        expect.objectContaining({ threshold: 2 }),
      );
    });
  });

  describe('match', () => {
    const entities = [{ hederaId: '0.0.1', entityRole: EntityRole.FEE_PAYER }];

    it('returns [] without querying when there are no entities', async () => {
      const result = await service.match([], TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toEqual([]);
      expect(em.find).not.toHaveBeenCalled();
    });

    it('returns matched groups with members and writes nothing', async () => {
      const group = {
        id: 10, name: 'G', description: null, threshold: 1,
        members: [{ userId: 7, userKeyId: 1, groupId: 10 }],
      } as unknown as ReviewerGroup;
      em.find.mockResolvedValueOnce([makeRule()]);
      em.find.mockResolvedValueOnce([group]);

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toEqual([group]);
      expect(em.save).not.toHaveBeenCalled();
      expect(em.create).not.toHaveBeenCalled();
    });

    it('omits groups that have no members or no longer exist', async () => {
      const empty = { id: 10, name: 'E', description: null, threshold: 1, members: [] } as unknown as ReviewerGroup;
      em.find.mockResolvedValueOnce([makeRule({ groupId: 10 }), makeRule({ id: 2, groupId: 11 })]);
      em.find.mockResolvedValueOnce([empty]); // group 11 missing

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result).toEqual([]);
    });

    it('returns groups in matched-rule order, deduplicated', async () => {
      const g = (id: number) => ({
        id, name: `G${id}`, description: null, threshold: 1,
        members: [{ userId: id, userKeyId: 1, groupId: id }],
      }) as unknown as ReviewerGroup;
      em.find.mockResolvedValueOnce([
        makeRule({ id: 1, groupId: 12 }),
        makeRule({ id: 2, groupId: 10 }),
        makeRule({ id: 3, groupId: 12 }),
      ]);
      em.find.mockResolvedValueOnce([g(10), g(12)]); // DB order differs from rule order

      const result = await service.match(entities, TransactionType.ACCOUNT_CREATE, NETWORK, em);

      expect(result.map(x => x.id)).toEqual([12, 10]);
    });
  });
});
