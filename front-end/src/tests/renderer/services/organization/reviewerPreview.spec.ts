// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { getReviewerPreview } from '@renderer/services/organization/reviewerPreview';
import { axiosWithCredentials } from '@renderer/utils';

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

const SERVER = 'https://org.example.com';

describe('getReviewerPreview', () => {
  beforeEach(() => {
    vi.mocked(axiosWithCredentials.post).mockReset();
  });

  test('asks the back-end about the transaction bytes on the selected network and returns the answer', async () => {
    const preview = {
      groups: [{ id: 1, name: 'Finance', description: null, threshold: 1, members: [] }],
      digest: 'abc',
    };
    vi.mocked(axiosWithCredentials.post).mockResolvedValue({ data: preview } as never);

    const result = await getReviewerPreview(SERVER, 'deadbeef', 'testnet');

    expect(result).toEqual(preview);
    expect(axiosWithCredentials.post).toHaveBeenCalledWith(
      `${SERVER}/transactions/reviewer-preview`,
      { transactionBytes: 'deadbeef', mirrorNetwork: 'testnet' },
      { signal: undefined },
    );
  });

  test('passes the abort signal so a superseded request can be cancelled', async () => {
    vi.mocked(axiosWithCredentials.post).mockResolvedValue({ data: { groups: [], digest: 'd' } } as never);
    const controller = new AbortController();

    await getReviewerPreview(SERVER, 'aa', 'mainnet', controller.signal);

    expect(vi.mocked(axiosWithCredentials.post).mock.calls[0][2]).toEqual({ signal: controller.signal });
  });

  test('fails with a readable message when the request fails', async () => {
    vi.mocked(axiosWithCredentials.post).mockRejectedValue(new Error('boom'));

    await expect(getReviewerPreview(SERVER, 'aa', 'testnet')).rejects.toThrow(
      'Failed to preview reviewers',
    );
  });
});
