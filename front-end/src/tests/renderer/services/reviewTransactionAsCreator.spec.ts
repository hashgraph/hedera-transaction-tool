// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { reviewTransactionAsCreator } from '@renderer/services/reviewTransactionAsCreator';
import { submitTransactionReview } from '@renderer/services/organization';
import { signReviewAttestations } from '@renderer/services/reviewerReviewService';
import { computeTransactionHash } from '@renderer/utils/sdk';

vi.mock('@renderer/services/organization', () => ({ submitTransactionReview: vi.fn() }));

vi.mock('@renderer/services/reviewerReviewService', async importOriginal => {
  const actual = await importOriginal<typeof import('@renderer/services/reviewerReviewService')>();
  return { ...actual, signReviewAttestations: vi.fn() };
});

vi.mock('@renderer/utils/sdk', () => ({ computeTransactionHash: vi.fn() }));

const params = () => ({
  serverUrl: 'https://org',
  transaction: {
    id: 1,
    transactionHash: 'h',
    reviewerLists: [
      { members: [{ userId: 5, accepted: null, userKey: { id: 7, publicKey: 'pk' } }] },
    ],
  } as any,
  organizationUserId: 5,
  personalUserId: 'p',
  personalPassword: 'pw',
  keyPairs: [{ public_key: 'pk' }],
  sentBytes: new Uint8Array([1]),
});

describe('reviewTransactionAsCreator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(computeTransactionHash).mockResolvedValue('h');
  });

  test('returns the error message when signing fails with an Error', async () => {
    vi.mocked(signReviewAttestations).mockRejectedValue(new Error('bad password'));
    expect(await reviewTransactionAsCreator(params())).toBe('bad password');
  });

  test('returns a generic message when something other than an Error is thrown', async () => {
    vi.mocked(signReviewAttestations).mockRejectedValue('nope');
    expect(await reviewTransactionAsCreator(params())).toBe(
      'Skipped your review: unexpected error',
    );
    expect(submitTransactionReview).not.toHaveBeenCalled();
  });
});
