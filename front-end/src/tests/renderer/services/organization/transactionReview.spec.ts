// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { axiosWithCredentials } from '@renderer/utils';
import { submitTransactionReview } from '@renderer/services/organization/transaction';

vi.mock('@renderer/utils', () => ({
  axiosWithCredentials: { post: vi.fn() },
  commonRequestHandler: vi.fn(
    async <T>(callback: () => Promise<T>, defaultMessage: string): Promise<T> => {
      try {
        return await callback();
      } catch {
        throw new Error(defaultMessage);
      }
    },
  ),
}));
vi.mock('@renderer/utils/transactionKeyReview', () => ({ assertTransactionKeysReviewable: vi.fn() }));

describe('submitTransactionReview', () => {
  const signatures = [{ userKeyId: 3, signature: 'aa' }];

  beforeEach(() => {
    vi.mocked(axiosWithCredentials.post).mockReset().mockResolvedValue({} as never);
  });

  test('posts an accept without a note field', async () => {
    await submitTransactionReview('http://org', 5, true, null, signatures);

    expect(axiosWithCredentials.post).toHaveBeenCalledWith('http://org/transactions/5/review', {
      accepted: true,
      signatures,
    });
  });

  test('posts a reject with its note', async () => {
    await submitTransactionReview('http://org', 5, false, 'too risky', signatures);

    expect(axiosWithCredentials.post).toHaveBeenCalledWith('http://org/transactions/5/review', {
      accepted: false,
      note: 'too risky',
      signatures,
    });
  });

  test('reports a failure with the default message', async () => {
    vi.mocked(axiosWithCredentials.post).mockRejectedValue(new Error('403'));
    await expect(submitTransactionReview('http://org', 5, true, null, signatures)).rejects.toThrow(
      'Failed to submit review',
    );
  });
});
