import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  changePassword: vi.fn(),
  login: vi.fn(),
  encryptOrganizationPassword: vi.fn(),
  updateOrganizationCredentials: vi.fn(),
  refetchOrganizationTokens: vi.fn(),
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: () => ({ refetchOrganizationTokens: mocks.refetchOrganizationTokens }),
}));
vi.mock('@renderer/services/organization/auth', () => ({
  changePassword: mocks.changePassword,
  login: mocks.login,
}));
vi.mock('@renderer/services/organizationCredentials', () => ({
  encryptOrganizationPassword: mocks.encryptOrganizationPassword,
  updateOrganizationCredentials: mocks.updateOrganizationCredentials,
}));

import { changeOrganizationPassword } from '@renderer/services/organization/passwordChange';

const params = {
  serverUrl: 'http://org',
  organizationId: 'org-1',
  userId: 'user-1',
  email: 'a@b.com',
  currentPassword: 'old-pass',
  newPassword: 'new-pass',
  personalPassword: 'personal-pass',
};

describe('changeOrganizationPassword', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.encryptOrganizationPassword.mockImplementation(async (v: string) => `enc:${v}`);
    mocks.changePassword.mockResolvedValue(undefined);
    mocks.login.mockResolvedValue({ id: 1, jwtToken: 'new-jwt' });
    mocks.updateOrganizationCredentials.mockResolvedValue(true);
  });

  test('encrypts, changes the password, signs in again, stores both and refreshes tokens in order', async () => {
    const order: string[] = [];
    mocks.encryptOrganizationPassword.mockImplementation(async (v: string) => {
      order.push(`encrypt:${v}`);
      return `enc:${v}`;
    });
    mocks.changePassword.mockImplementation(async () => void order.push('change'));
    mocks.login.mockImplementation(async () => {
      order.push('login');
      return { id: 1, jwtToken: 'new-jwt' };
    });
    mocks.updateOrganizationCredentials.mockImplementation(async () => {
      order.push('store');
      return true;
    });
    mocks.refetchOrganizationTokens.mockImplementation(async () => void order.push('tokens'));

    await expect(changeOrganizationPassword(params)).resolves.toBe(true);

    expect(order).toEqual([
      'encrypt:new-pass',
      'change',
      'login',
      'encrypt:new-jwt',
      'store',
      'tokens',
    ]);
    expect(mocks.changePassword).toHaveBeenCalledWith('http://org', 'old-pass', 'new-pass');
    expect(mocks.login).toHaveBeenCalledWith('http://org', 'a@b.com', 'new-pass');
    expect(mocks.encryptOrganizationPassword).toHaveBeenCalledWith('new-pass', 'personal-pass');
    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      undefined,
      'enc:new-pass',
      'enc:new-jwt',
      undefined,
      true,
    );
  });

  test('passes no encryption key when there is no personal password (keychain)', async () => {
    await changeOrganizationPassword({ ...params, personalPassword: null });

    expect(mocks.encryptOrganizationPassword).toHaveBeenCalledWith('new-pass', undefined);
    expect(mocks.encryptOrganizationPassword).toHaveBeenCalledWith('new-jwt', undefined);
  });

  test('aborts before touching the backend when encryption fails', async () => {
    mocks.encryptOrganizationPassword.mockRejectedValue(new Error('Keychain unavailable'));

    await expect(changeOrganizationPassword(params)).rejects.toThrow('Keychain unavailable');

    expect(mocks.changePassword).not.toHaveBeenCalled();
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
  });

  test('does not sign in or store anything when the backend rejects the change', async () => {
    mocks.changePassword.mockRejectedValue(new Error('Invalid old password'));

    await expect(changeOrganizationPassword(params)).rejects.toThrow('Invalid old password');

    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
    expect(mocks.refetchOrganizationTokens).not.toHaveBeenCalled();
  });

  test('stores the new password, clears the stale token, then rethrows, when signing in with it fails', async () => {
    mocks.login.mockRejectedValue(new Error('Login failed'));

    await expect(changeOrganizationPassword(params)).rejects.toThrow('Login failed');

    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      undefined,
      'enc:new-pass',
      null,
      undefined,
      true,
    );
    expect(mocks.refetchOrganizationTokens).not.toHaveBeenCalled();
  });

  test('returns false and skips the token refresh when the stored credentials are not found', async () => {
    mocks.updateOrganizationCredentials.mockResolvedValue(false);

    await expect(changeOrganizationPassword(params)).resolves.toBe(false);

    expect(mocks.refetchOrganizationTokens).not.toHaveBeenCalled();
  });

  test('stores the new password and clears the token when encrypting the new token fails', async () => {
    mocks.encryptOrganizationPassword
      .mockResolvedValueOnce('enc:new-pass')
      .mockRejectedValueOnce(new Error('Keychain unavailable'));

    await expect(changeOrganizationPassword(params)).rejects.toThrow('Keychain unavailable');

    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledTimes(1);
    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      undefined,
      'enc:new-pass',
      null,
      undefined,
      true,
    );
    expect(mocks.refetchOrganizationTokens).not.toHaveBeenCalled();
  });

  test('rethrows the login error even when the fallback password store also fails', async () => {
    mocks.login.mockRejectedValue(new Error('Login failed'));
    mocks.updateOrganizationCredentials.mockRejectedValue(new Error('DB write failed'));

    await expect(changeOrganizationPassword(params)).rejects.toThrow('Login failed');

    expect(mocks.refetchOrganizationTokens).not.toHaveBeenCalled();
  });
});
