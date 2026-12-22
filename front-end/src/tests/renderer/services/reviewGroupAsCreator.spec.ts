// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { reviewGroupAsCreator } from '@renderer/services/reviewGroupAsCreator';
import {
  getTransactionById,
  getTransactionGroupById,
  submitTransactionReview,
} from '@renderer/services/organization';
import { signReviewAttestations } from '@renderer/services/reviewerReviewService';
import { computeTransactionHash } from '@renderer/utils/sdk';

vi.mock('@renderer/services/organization', () => ({
  getTransactionById: vi.fn(),
  getTransactionGroupById: vi.fn(),
  submitTransactionReview: vi.fn(),
}));

vi.mock('@renderer/services/reviewerReviewService', async importOriginal => {
  const actual = await importOriginal<typeof import('@renderer/services/reviewerReviewService')>();
  return {
    ...actual,
    signReviewAttestations: vi.fn(async () => [{ userKeyId: 7, signature: 's' }]),
  };
});

vi.mock('@renderer/utils/sdk', () => ({ computeTransactionHash: vi.fn() }));

const USER_ID = 5;
const params = (sentBytes: Uint8Array[]) => ({
  serverUrl: 'https://org',
  groupId: 1,
  organizationUserId: USER_ID,
  personalUserId: 'p',
  personalPassword: 'pw',
  keyPairs: [{ public_key: 'pk' }],
  sentBytes,
});

const member = (userId: number, accepted: boolean | null = null) => ({
  userId,
  accepted,
  userKey: { id: 7, publicKey: 'pk' },
});
const full = (id: number, userId: number, hash = `h${id}`, accepted: boolean | null = null) => ({
  id,
  transactionHash: hash,
  reviewerLists: [{ members: [member(userId, accepted)] }],
});

describe('reviewGroupAsCreator', () => {
  const bytes = [new Uint8Array([10]), new Uint8Array([11]), new Uint8Array([12])];

  // Items of the group as returned by the single group lookup, each carrying its transaction
  const setGroup = (txFor: (id: number) => unknown) =>
    vi.mocked(getTransactionGroupById).mockResolvedValue({
      groupItems: [10, 11, 12].map((id, seq) => ({
        seq,
        transactionId: id,
        transaction: txFor(id),
      })),
    } as any);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(computeTransactionHash).mockImplementation(async (b: Uint8Array) => `h${b[0]}`);
  });

  test('returns a message instead of throwing when the group cannot be fetched', async () => {
    vi.mocked(getTransactionGroupById).mockRejectedValue(new Error('network'));

    const result = await reviewGroupAsCreator(params(bytes));

    expect(result).toMatch(/Could not load the new group/);
    expect(submitTransactionReview).not.toHaveBeenCalled();
  });

  test('accepts every item where the creator is a pending reviewer, from a single lookup', async () => {
    setGroup(id => full(id, USER_ID));

    expect(await reviewGroupAsCreator(params(bytes))).toBeNull();

    expect(getTransactionGroupById).toHaveBeenCalledTimes(1);
    expect(getTransactionGroupById).toHaveBeenCalledWith('https://org', 1, true);
    expect(getTransactionById).not.toHaveBeenCalled();
    expect(submitTransactionReview).toHaveBeenCalledTimes(3);
    expect(submitTransactionReview).toHaveBeenCalledWith('https://org', 10, true, null, [
      { userKeyId: 7, signature: 's' },
    ]);
  });

  test('skips items the creator is not a pending reviewer of, without reporting a problem', async () => {
    setGroup(id => (id === 11 ? full(11, USER_ID, 'h11', true) : full(id, 99)));

    expect(await reviewGroupAsCreator(params(bytes))).toBeNull();
    expect(submitTransactionReview).not.toHaveBeenCalled();
  });

  test('does not attest when the server hash differs from the bytes that were sent', async () => {
    setGroup(id => full(id, USER_ID, id === 11 ? 'tampered' : `h${id}`));

    expect(await reviewGroupAsCreator(params(bytes))).toContain('1 transaction in the group');
    expect(submitTransactionReview).toHaveBeenCalledTimes(2);
    expect(submitTransactionReview).not.toHaveBeenCalledWith(
      'https://org',
      11,
      true,
      null,
      expect.anything(),
    );
  });

  test('does not attest an item whose sent bytes are missing', async () => {
    setGroup(id => full(id, USER_ID));

    expect(await reviewGroupAsCreator(params([bytes[0], bytes[1]]))).toContain(
      '1 transaction in the group',
    );
    expect(submitTransactionReview).toHaveBeenCalledTimes(2);
  });

  test('counts failing items and still reviews the others', async () => {
    setGroup(id => full(id, USER_ID));
    vi.mocked(signReviewAttestations)
      .mockRejectedValueOnce(new Error('bad password'))
      .mockRejectedValueOnce(new Error('bad password'));

    expect(await reviewGroupAsCreator(params(bytes))).toContain('2 transactions in the group');
    expect(submitTransactionReview).toHaveBeenCalledTimes(1);
  });
});
