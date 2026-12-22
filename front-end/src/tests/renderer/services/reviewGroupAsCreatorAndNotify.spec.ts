import { describe, expect, test, vi, beforeEach } from 'vitest';

import { reviewGroupAsCreatorAndNotify } from '@renderer/services/reviewGroupAsCreatorAndNotify';
import { reviewGroupAsCreator } from '@renderer/services/reviewGroupAsCreator';

vi.mock('@renderer/services/reviewGroupAsCreator');

const user = {
  personal: { isLoggedIn: true, id: 'personal-1' },
  selectedOrganization: {
    serverUrl: 'https://org',
    userId: 7,
    isLoading: false,
    isServerActive: true,
    loginRequired: false,
  },
  keyPairs: [{ public_key: 'pk' }],
} as never;

describe('reviewGroupAsCreatorAndNotify', () => {
  const toastManager = { error: vi.fn() } as never as { error: ReturnType<typeof vi.fn> };
  const bytes = [new Uint8Array([1])];

  beforeEach(() => {
    vi.resetAllMocks();
  });

  const run = (u = user) =>
    reviewGroupAsCreatorAndNotify({
      user: u,
      toastManager: toastManager as never,
      groupId: 3,
      personalPassword: 'pw',
      sentBytes: bytes,
    });

  test('passes the user context through and stays silent without problems', async () => {
    vi.mocked(reviewGroupAsCreator).mockResolvedValue(null);
    await run();
    expect(reviewGroupAsCreator).toHaveBeenCalledWith({
      serverUrl: 'https://org',
      groupId: 3,
      organizationUserId: 7,
      personalUserId: 'personal-1',
      personalPassword: 'pw',
      keyPairs: [{ public_key: 'pk' }],
      sentBytes: bytes,
    });
    expect(toastManager.error).not.toHaveBeenCalled();
  });

  test('shows the problem as an error toast', async () => {
    vi.mocked(reviewGroupAsCreator).mockResolvedValue('Skipped 1');
    await run();
    expect(toastManager.error).toHaveBeenCalledWith('Skipped 1');
  });

  test('throws when the user is not logged in', async () => {
    await expect(run({ ...(user as object), personal: null } as never)).rejects.toThrow(
      'User is not logged in',
    );
    expect(reviewGroupAsCreator).not.toHaveBeenCalled();
  });
});
