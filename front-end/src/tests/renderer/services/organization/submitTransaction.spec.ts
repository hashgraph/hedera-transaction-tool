// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { submitTransaction } from '@renderer/services/organization/transaction';
import { axiosWithCredentials } from '@renderer/utils';

vi.mock('@renderer/utils', () => ({
  axiosWithCredentials: { post: vi.fn() },
  commonRequestHandler: vi.fn(async <T>(callback: () => Promise<T>): Promise<T> => callback()),
  formatSignatureMap: vi.fn(),
  getPrivateKey: vi.fn(),
  getSignatureMapForPublicKeys: vi.fn(),
}));
vi.mock('@renderer/services/keyPairService', () => ({ decryptPrivateKey: vi.fn() }));
vi.mock('@renderer/utils/transactionKeyReview', () => ({ assertTransactionKeysReviewable: vi.fn() }));

const SERVER = 'https://org.example.com';

describe('submitTransaction', () => {
  beforeEach(() => {
    vi.mocked(axiosWithCredentials.post).mockReset();
    vi.mocked(axiosWithCredentials.post).mockResolvedValue({
      data: { id: 7, transactionBytes: 'bytes' },
    } as never);
  });

  const submit = (...reviewerArgs: [
    reviewerDigest?: string,
    reviewers?: Parameters<typeof submitTransaction>[10],
    observerUsers?: Parameters<typeof submitTransaction>[11],
  ]) => submitTransaction(SERVER, 'name', 'desc', 'aabb', 'testnet', 'sig', 3, false, null, ...reviewerArgs);
  const body = () => vi.mocked(axiosWithCredentials.post).mock.calls[0][1] as Record<string, unknown>;

  test('posts to the transactions endpoint and returns the created id and bytes', async () => {
    await expect(submit()).resolves.toEqual({ id: 7, transactionBytes: 'bytes' });
    expect(vi.mocked(axiosWithCredentials.post).mock.calls[0][0]).toBe(`${SERVER}/transactions`);
  });

  test('sends no reviewer fields when none are given (older back-ends and the feature off)', async () => {
    await submit();

    expect(body().reviewerDigest).toBeUndefined();
    expect(body().reviewers).toBeUndefined();
    expect(body().observerUsers).toBeUndefined();
  });

  test('sends the digest, ad-hoc reviewers with an explicit threshold, and observers in the create request', async () => {
    const reviewers = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };

    await submit('digest-1', reviewers, [{ userId: 5 }]);

    expect(body()).toEqual(
      expect.objectContaining({
        reviewerDigest: 'digest-1',
        reviewers,
        observerUsers: [{ userId: 5 }],
      }),
    );
  });
});
