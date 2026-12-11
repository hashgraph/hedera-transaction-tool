import { expect, vi } from 'vitest';

import { Organization, OrganizationCredentials } from '@prisma/client';

import prisma from '@main/db/__mocks__/prisma';

import {
  addOrganizationCredentials,
  deleteOrganizationCredentials,
  encryptOrganizationPassword,
  getAccessToken,
  getOrganizationTokens,
  getCurrentUser,
  getOrganizationCredentials,
  organizationCredentialsExists,
  organizationsToSignIn,
  shouldSignInOrganization,
  tryAutoSignIn,
  updateOrganizationCredentials,
  decryptMigratePassword,
  organizationCredentialsInvalid,
  decryptMigrateJwtToken,
  prepareCredentialsReencryption,
} from '@main/services/localUser/organizationCredentials';

import { safeStorage } from 'electron';
import { KEYCHAIN_UNAVAILABLE_MESSAGE } from '@shared/constants';
import { KeychainUnavailableError } from '@main/utils/keychain';
import { jwtDecode } from 'jwt-decode';
import { decrypt, encrypt, isClearTextToken, isLegacyBlob } from '@main/utils/crypto';
import { login } from '@main/services/organization';
import { getUseKeychainClaim } from '@main/services/localUser/claim';

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('@main/modules/logger', () => ({
  default: vi.fn(),
  createLogger: () => loggerMock,
  getAppUpdateLogger: () => loggerMock,
  getDatabaseLogger: () => loggerMock,
  getLogsDirectoryPath: () => '/tmp/test-logs',
  getLogFilePath: () => '/tmp/test-logs/app.log',
  getLoggerSettings: () => ({
    archiveCount: 5,
    directory: '/tmp/test-logs',
    fileName: 'app.log',
    level: 'info',
    maxSizeBytes: 5 * 1024 * 1024,
  }),
  logRendererMessage: vi.fn(),
}));

vi.mock('@main/db/prisma');
vi.mock('electron', () => ({
  session: { fromPartition: vi.fn() },
  safeStorage: { encryptString: vi.fn(), decryptString: vi.fn() },
}));
vi.mock('jwt-decode', () => ({ jwtDecode: vi.fn() }));
vi.mock('@main/utils/crypto');
vi.mock('@main/services/organization/auth', () => ({ login: vi.fn() }));
vi.mock('@main/services/localUser/claim', () => ({ getUseKeychainClaim: vi.fn() }));

describe('Services Local User Organization Credentials', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const organizationCredentials: OrganizationCredentials = {
    id: '1',
    user_id: '123',
    organization_id: '321',
    organization_user_id: 1,
    email: 'email',
    password: 'encryptedPassword',
    updated_at: new Date(),
    jwtToken: null,
  };

  const organization: Organization = {
    id: '321',
    nickname: 'organization',
    serverUrl: 'http://localhost:3000',
    key: 'key',
  };

  describe('getOrganizationTokens', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return the organizations that the user is connected to', async () => {
      const records = [
        {
          organization_id: organization.id,
          jwtToken: 'encryptedToken',
        },
      ] as OrganizationCredentials[];

      prisma.organizationCredentials.findMany.mockResolvedValue(records);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve('decryptedToken'));

      const result = await getOrganizationTokens('123', 'dummy');

      expect(result).toEqual([
        {
          organization_id: organization.id,
          jwtToken: 'decryptedToken',
        },
      ]);
    });

    test('Should return empty array if organizations are null', async () => {
      prisma.organizationCredentials.findMany.mockResolvedValue(
        null as unknown as OrganizationCredentials[],
      );

      const result = await getOrganizationTokens('123', null);

      expect(result).toEqual([]);
    });

    test('Should return empty array on prisma error', async () => {
      prisma.organizationCredentials.findMany.mockRejectedValue('Database error');

      const result = await getOrganizationTokens('123', null);

      expect(result).toEqual([]);
    });
  });

  describe('organizationsToSignIn', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    const urlHost = 'localhost';
    const serverUrl = `http://${urlHost}:3000`;
    const credentials = [
      {
        ...organizationCredentials,
        organization: {
          serverUrl,
        },
      },
    ];

    test('Should add organization to the result if there is no password', async () => {
      const credentials = [{ ...organizationCredentials, password: '' }];

      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);

      const result = await organizationsToSignIn('123', null);

      expect(result).toEqual(credentials);
    });

    test('Should add organization to the result if there is no access token', async () => {
      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);

      const result = await organizationsToSignIn('123', null);

      expect(result).toEqual(credentials);
    });

    test('Should add organization to the result if there invalid token', async () => {
      vi.mocked(jwtDecode).mockImplementation(() => {
        throw new Error('Invalid token');
      });

      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);

      const result = await organizationsToSignIn('123', "dummy");

      expect(result).toEqual(credentials);
    });

    test('Should add organization to the result if there is token but is expired', async () => {
      vi.mocked(jwtDecode).mockReturnValue({ exp: 1 });

      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);

      const result = await organizationsToSignIn('123', 'dummy');

      expect(result).toEqual(credentials);
    });

    test('Should add organization to the result if there is a valid token', async () => {
      vi.mocked(jwtDecode).mockReturnValue({ exp: Date.now() + 2 * 1000 });

      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);

      const result = await organizationsToSignIn('123', null);

      expect(result).toEqual([
        {
          ...organizationCredentials,
          organization: {
            serverUrl,
          },
        },
      ]);
    });

    test('Should return empty array if there is database error', async () => {
      prisma.organizationCredentials.findMany.mockRejectedValue('Database error');

      const result = await organizationsToSignIn('123', null);

      expect(result).toEqual([]);
    });
  });

  describe('shouldSignInOrganization', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return true if the credentials are invalid', async () => {
      const credentials = { ...organizationCredentials, password: '' };

      prisma.organizationCredentials.findFirst.mockResolvedValue(credentials);

      const result = await shouldSignInOrganization('123', '321', null);

      expect(result).toEqual(true);
    });

    test('Should return true if there is a database error', async () => {
      prisma.organizationCredentials.findFirst.mockRejectedValue('Database error');

      const result = await shouldSignInOrganization('123', '321', null);

      expect(result).toEqual(true);
    });

    test('Should return false if there is no credentials', async () => {
      prisma.organizationCredentials.findFirst.mockResolvedValue(null);

      const result = await shouldSignInOrganization('123', '321', null);

      expect(result).toEqual(true);
    });
  });

  describe('getAccessToken', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return token for the required domain', async () => {
      const urlHost = 'localhost';
      const serverUrl = `http://${urlHost}:3000`;
      const encryptedToken = 'encryptedToken';
      const decryptedToken = 'decryptedToken';

      prisma.organizationCredentials.findFirst.mockResolvedValue({
        ...organizationCredentials,
        jwtToken: encryptedToken,
      });

      vi.mocked(decrypt).mockResolvedValue(decryptedToken);
      const result = await getAccessToken(serverUrl, 'dummy');

      expect(result).toEqual(decryptedToken);
    });

    test('Should return null if error occurs', async () => {
      const result = await getAccessToken('some-server', 'dummy');

      expect(result).toEqual(null);
    });
  });

  describe('getCurrentUser', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return token payload if there is token', async () => {
      const urlHost = 'localhost';
      const serverUrl = `http://${urlHost}:3000`;
      const payload = { token: 'payload' };

      prisma.organizationCredentials.findFirst.mockResolvedValue({
        ...organizationCredentials,
        jwtToken: 'encryptedToken',
      });
      vi.mocked(decrypt).mockResolvedValue('decryptedToken');
      vi.mocked(jwtDecode).mockReturnValue(payload);

      const result = await getCurrentUser(serverUrl, 'dummy');

      expect(result).toEqual(payload);
    });

    test('Should return null if there is not token', async () => {
      const urlHost = 'localhost';
      const serverUrl = `http://${urlHost}:3000`;

      prisma.organizationCredentials.findFirst.mockResolvedValue(null);

      const result = await getCurrentUser(serverUrl, null);

      expect(result).toEqual(null);
    });

    test('Should return null if an error occur', async () => {
      const urlHost = 'localhost';
      const serverUrl = `http://${urlHost}:3000`;

      prisma.organizationCredentials.findFirst.mockResolvedValue({
        ...organizationCredentials,
        jwtToken: 'encryptedToken',
      });
      vi.mocked(isClearTextToken).mockReturnValue(true);
      vi.mocked(jwtDecode).mockImplementation(() => {
        throw new Error('Invalid token');
      });

      const result = await getCurrentUser(serverUrl, null);

      expect(result).toEqual(null);
    });

    test('Should return null if an error occur in get access token', async () => {
      const urlHost = 'localhost';
      const serverUrl = `http://${urlHost}:3000`;

      prisma.organizationCredentials.findFirst.mockRejectedValueOnce({
        ...organizationCredentials,
        jwtToken: 'token',
      });
      vi.mocked(jwtDecode).mockImplementation(() => {
        throw new Error('Invalid token');
      });

      const result = await getCurrentUser(serverUrl, null);

      expect(result).toEqual(null);
    });

    test('Should return null if jwt is null', async () => {
      const urlHost = 'localhost';
      const serverUrl = `http://${urlHost}:3000`;

      prisma.organizationCredentials.findFirst.mockResolvedValueOnce({
        ...organizationCredentials,
        jwtToken: null,
      });
      vi.mocked(jwtDecode).mockImplementation(() => {
        throw new Error('Invalid token');
      });

      const result = await getCurrentUser(serverUrl, null);

      expect(result).toEqual(null);
    });
  });

  describe('getOrganizationCredentials', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return organization credentials with decrypted password using decrypt password', async () => {
      const decryptPassword = 'decryptPassword';
      const decryptedPassword = 'decryptedPassword';

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve(decryptedPassword));
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      const result = await getOrganizationCredentials('123', '321', decryptPassword);

      expect(prisma.organizationCredentials.findFirst).toHaveBeenCalledWith({
        where: { user_id: '321', organization_id: '123' },
      });
      expect(decrypt).toHaveBeenCalledWith(organizationCredentials.password, decryptPassword);
      expect(result).toEqual({
        ...organizationCredentials,
        password: decryptedPassword,
      });
    });

    test('Should return organization credentials with decrypted password using keychain', async () => {
      const decryptedPassword = 'decryptedPassword';
      const buffer = Buffer.from(organizationCredentials.password, 'base64');

      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.decryptString).mockReturnValue(decryptedPassword);
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      const result = await getOrganizationCredentials('123', '321', null);

      expect(prisma.organizationCredentials.findFirst).toHaveBeenCalledWith({
        where: { user_id: '321', organization_id: '123' },
      });
      expect(safeStorage.decryptString).toHaveBeenCalledWith(buffer);
      expect(result).toEqual({
        ...organizationCredentials,
        password: decryptedPassword,
      });
    });

    test('Should return null if decryptPassword is null and keychain is not used', async () => {
      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      const result = await getOrganizationCredentials('123', '321', null);

      expect(result).toEqual(null);
    });

    test('Should return null if database error occurs', async () => {
      prisma.organizationCredentials.findFirst.mockRejectedValue('Database error');

      const result = await getOrganizationCredentials('123', '321', 'password');

      expect(result).toEqual(null);
    });

    test('Should return null if decryption fails', async () => {
      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(decrypt).mockImplementation(() => {
        throw new Error('Decryption failed');
      });
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      const result = await getOrganizationCredentials('123', '321', 'wrongPassword');

      expect(result).toEqual(null);
    });
  });

  describe('organizationCredentialsExists', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return true if organization credentials exists', async () => {
      prisma.organizationCredentials.count.mockResolvedValue(1);

      const exists = await organizationCredentialsExists('123', '321');

      expect(exists).toEqual(true);
      expect(prisma.organizationCredentials.count).toHaveBeenCalledWith({
        where: { user_id: '321', organization_id: '123' },
      });
    });

    test('Should return false if organization credentials does not exists', async () => {
      prisma.organizationCredentials.count.mockResolvedValue(0);

      const exists = await organizationCredentialsExists('123', '321');

      expect(exists).toEqual(false);
      expect(prisma.organizationCredentials.count).toHaveBeenCalledWith({
        where: { user_id: '321', organization_id: '123' },
      });
    });

    test('Should return false if database error occur', async () => {
      prisma.organizationCredentials.count.mockRejectedValue('Database error');

      const result = await organizationCredentialsExists('123', '321');

      expect(result).toEqual(false);
    });
  });

  describe('updateOrganizationCredentials', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should update organization credentials with encryption without keychain', async () => {
      const email = 'email';
      const password = 'password';
      const encryptPassword = 'password for encryption';
      const encryptedPassword = `the encrption of password with encryptPassword`;

      vi.mocked(encrypt).mockReturnValue(Promise.resolve(encryptedPassword));
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      await updateOrganizationCredentials(
        '123',
        '321',
        email,
        password,
        undefined,
        encryptPassword,
      );

      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: { email, password: encryptedPassword, jwtToken: organizationCredentials.jwtToken },
      });
    });

    test('Should update organization credentials with encryption with keychain', async () => {
      const email = 'email';
      const password = 'password';
      const encryptedPassword = Buffer.from('the encrption of password with encryptPassword');

      vi.mocked(getUseKeychainClaim).mockResolvedValueOnce(true);
      vi.mocked(safeStorage.encryptString).mockReturnValue(encryptedPassword);
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      await updateOrganizationCredentials('123', '321', email, password, undefined, null);

      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: {
          email,
          password: encryptedPassword.toString('base64'),
          jwtToken: organizationCredentials.jwtToken,
        },
      });
    });

    test('Should clear the stored JWT token when null is passed', async () => {
      prisma.organizationCredentials.findFirst.mockResolvedValue({
        ...organizationCredentials,
        jwtToken: 'stored-token',
      });

      await updateOrganizationCredentials('123', '321', undefined, undefined, null);

      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: {
          email: organizationCredentials.email,
          password: organizationCredentials.password,
          jwtToken: null,
        },
      });
    });

    test('Should update only email', async () => {
      const email = 'email';

      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      await updateOrganizationCredentials('123', '321', email);

      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: {
          email,
          password: organizationCredentials.password,
          jwtToken: organizationCredentials.jwtToken,
        },
      });
    });

    test('Should update only password', async () => {
      const password = 'password';
      const encryptPassword = 'password for encryption';
      const encryptedPassword = `the encrption of password with encryptPassword`;

      vi.mocked(encrypt).mockReturnValue(Promise.resolve(encryptedPassword));
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      await updateOrganizationCredentials(
        '123',
        '321',
        undefined,
        password,
        undefined,
        encryptPassword,
      );

      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: {
          email: organizationCredentials.email,
          password: encryptedPassword,
          jwtToken: organizationCredentials.jwtToken,
        },
      });
    });

    test('Should return false if credentials are not found', async () => {
      const email = 'email';
      const password = 'password';
      const encryptPassword = 'password for encryption';

      const result = await updateOrganizationCredentials(
        '123',
        '321',
        email,
        password,
        undefined,
        encryptPassword,
      );

      expect(result).toBe(false);
    });

    test('Should throw error if encrypt password is not provided', async () => {
      const email = 'email';
      const password = 'password';

      prisma.organizationCredentials.findFirst.mockResolvedValue(null);

      await expect(() => updateOrganizationCredentials('123', '321', email, password)).rejects.toThrow(
        'Failed to update organization credentials',
      );
    });

    test('Should write the password as-is when passwordIsEncrypted is true (skips encryption)', async () => {
      const email = 'email';
      const alreadyEncryptedPassword = 'already-encrypted-blob';

      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      const result = await updateOrganizationCredentials(
        '123',
        '321',
        email,
        alreadyEncryptedPassword,
        undefined,
        undefined,
        true,
      );

      expect(result).toBe(true);
      expect(getUseKeychainClaim).not.toHaveBeenCalled();
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: {
          email,
          password: alreadyEncryptedPassword,
          jwtToken: organizationCredentials.jwtToken,
        },
      });
    });

    test('Should still encrypt when passwordIsEncrypted is explicitly false', async () => {
      const email = 'email';
      const password = 'password';
      const encryptPassword = 'password for encryption';
      const encryptedPassword = 'the encryption of password with encryptPassword';

      vi.mocked(encrypt).mockReturnValue(Promise.resolve(encryptedPassword));
      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      await updateOrganizationCredentials(
        '123',
        '321',
        email,
        password,
        undefined,
        encryptPassword,
        false,
      );

      expect(encrypt).toHaveBeenCalledWith(password, encryptPassword);
      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: { email, password: encryptedPassword, jwtToken: organizationCredentials.jwtToken },
      });
    });

    test('Should not run the encrypt branch when password is empty even with passwordIsEncrypted=true', async () => {
      const email = 'email';

      prisma.organizationCredentials.findFirst.mockResolvedValue(organizationCredentials);

      // An empty password string is the "clear stored credential" signal used by logout — it must
      // bypass the encryption branches and write through as-is.
      await updateOrganizationCredentials('123', '321', email, '', undefined, undefined, true);

      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: {
          email,
          password: '',
          jwtToken: organizationCredentials.jwtToken,
        },
      });
    });
  });

  describe('encryptOrganizationPassword', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should encrypt with keychain when useKeychain claim is true', async () => {
      const password = 'newPassword';
      const encryptedBuffer = Buffer.from('keychain-encrypted-blob');

      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.encryptString).mockReturnValue(encryptedBuffer);

      const result = await encryptOrganizationPassword(password, undefined);

      expect(safeStorage.encryptString).toHaveBeenCalledWith(password);
      expect(encrypt).not.toHaveBeenCalled();
      expect(result).toEqual(encryptedBuffer.toString('base64'));
    });

    test('Should encrypt with the personal password when useKeychain claim is false', async () => {
      const password = 'newPassword';
      const personalPassword = 'personal-password';
      const encryptedPassword = 'aes-encrypted-blob';

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(encrypt).mockReturnValue(Promise.resolve(encryptedPassword));

      const result = await encryptOrganizationPassword(password, personalPassword);

      expect(encrypt).toHaveBeenCalledWith(password, personalPassword);
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(result).toEqual(encryptedPassword);
      expect(getUseKeychainClaim).toHaveBeenCalledTimes(1);
    });

    test('Should reject empty password without invoking encryption side effects', async () => {
      const err = await encryptOrganizationPassword('', 'anything').catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Password is required to encrypt');
      expect(err).not.toHaveProperty('cause');
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
    });

    test('Should rethrow as the keychain-specific message when getUseKeychainClaim itself throws', async () => {
      const underlying = new Error('Keychain mode not initialized');
      vi.mocked(getUseKeychainClaim).mockRejectedValue(underlying);

      const err = await encryptOrganizationPassword('newPassword', null).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('Keychain access denied or unavailable');
      // toBe uses Object.is — locks in that the original reference is preserved on `cause`.
      expect((err as Error).cause).toBe(underlying);
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
    });

    test('Should rethrow the typed keychain-unavailable error when keychain encrypt throws (Deny scenario)', async () => {
      const underlying = new Error(
        'Error while encrypting the text provided to safeStorage.encryptString. Encryption is not available.',
      );

      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.encryptString).mockImplementation(() => {
        throw underlying;
      });

      const err = await encryptOrganizationPassword('newPassword', null).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(KeychainUnavailableError);
      expect((err as Error).message).toBe(KEYCHAIN_UNAVAILABLE_MESSAGE);
      expect((err as Error).cause).toBe(underlying);
    });

    test('Should wrap AES encrypt failures with the application password message and cause', async () => {
      const underlying = new Error('AES failure');

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(encrypt).mockImplementation(() => {
        throw underlying;
      });

      const err = await encryptOrganizationPassword('newPassword', 'personal-password').catch(
        (e: unknown) => e,
      );

      expect((err as Error).message).toBe('Failed to encrypt with application password');
      expect((err as Error).cause).toBe(underlying);
    });

    test('Should reject with the no-method-available message before any encrypt call (no cause) and emit a warn for observability', async () => {
      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);

      const err = await encryptOrganizationPassword('newPassword', null).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('No encryption method available');
      expect(err).not.toHaveProperty('cause');
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'encryptOrganizationPassword called without a viable encryption method',
        { useKeychain: false },
      );
    });

    test('Should call getUseKeychainClaim exactly once on the success path (no duplicate DB hit) and not emit the no-method warn', async () => {
      const buffer = Buffer.from('encrypted');
      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.encryptString).mockReturnValue(buffer);

      await encryptOrganizationPassword('newPassword', null);

      expect(getUseKeychainClaim).toHaveBeenCalledTimes(1);
      expect(loggerMock.warn).not.toHaveBeenCalled();
    });
  });

  describe('addOrganizationCredentials', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should add organization credentials that does not exist without keychain', async () => {
      const email = 'email';
      const password = 'password';
      const jwtToken = 'jwtToken';
      const encryptPassword = 'password for encryption';
      const encryptedPassword = `the encryption of password with encryptPassword`;
      const encryptedJwtToken = `the encryption of jwtToken with encryptPassword`;

      vi.mocked(encrypt).mockImplementation(async (data: string) => {
        if (data === password) {
          return encryptedPassword;
        } else if (data === jwtToken) {
          return encryptedJwtToken;
        } else {
          throw new Error(`Unexpected data: ${data}`);
        }
      })
      prisma.organizationCredentials.create.mockResolvedValue({
        id: '1',
        user_id: '123',
        organization_id: '321',
        organization_user_id: 1,
        email: email,
        password: encryptedPassword,
        updated_at: new Date(),
        jwtToken: encryptedJwtToken,
      });

      const result = await addOrganizationCredentials(
        email,
        password,
        '123',
        '321',
        jwtToken,
        encryptPassword,
      );

      expect(result).toEqual(true);
      expect(prisma.organizationCredentials.create).toHaveBeenCalledWith({
        data: {
          email,
          password: encryptedPassword,
          jwtToken: encryptedJwtToken,
          organization_id: '123',
          user_id: '321',
        },
      });
    });

    test('Should add organization credentials that does not exist with keychain', async () => {
      const email = 'email';
      const password = 'password';
      const jwtToken = 'token';
      const encryptedPassword = 'the encryption of password with keychain';
      const encryptedJwtToken = 'the encryption of jwtToken with keychain';

      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.encryptString).mockImplementation((plainText: string) => {
        if (plainText === password) {
          return Buffer.from(encryptedPassword);
        } else if (plainText === jwtToken) {
          return Buffer.from(encryptedJwtToken);
        } else {
          throw new Error(`Unexpected plainText: ${plainText}`);
        }
      })
      prisma.organizationCredentials.create.mockResolvedValue({
        id: '1',
        user_id: '123',
        organization_id: '321',
        organization_user_id: 1,
        email,
        password: encryptedPassword,
        updated_at: new Date(),
        jwtToken: encryptedJwtToken,
      });

      const result = await addOrganizationCredentials(email, password, '123', '321', 'token', null);

      expect(result).toEqual(true);
      expect(prisma.organizationCredentials.create).toHaveBeenCalledWith({
        data: {
          email,
          password: Buffer.from(encryptedPassword).toString('base64'),
          jwtToken: Buffer.from(encryptedJwtToken).toString('base64'),
          organization_id: '123',
          user_id: '321',
        },
      });
    });

    test('Should update organization credentials if it exists', async () => {
      const email = 'email';
      const password = 'password';
      const jwtToken = 'jwtToken';
      const encryptPassword = 'password for encryption';
      const encryptedPassword = `the encryption of password with encryptPassword`;
      const encryptedJwtToken = `the encryption of jwtToken with encryptPassword`;

      vi.mocked(encrypt).mockImplementation(async (data: string) => {
        if (data === password) {
          return encryptedPassword;
        } else if (data === jwtToken) {
          return encryptedJwtToken;
        } else {
          throw 'Unexpected data:' + data;
        }
      });

      prisma.organizationCredentials.count.mockResolvedValue(1);
      prisma.organizationCredentials.findFirst.mockResolvedValue({
        id: '1',
        user_id: '123',
        organization_id: '321',
        organization_user_id: 1,
        email,
        password: encryptedPassword,
        updated_at: new Date(),
        jwtToken: encryptedJwtToken,
      });

      const result = await addOrganizationCredentials(
        email,
        password,
        '123',
        '321',
        jwtToken,
        encryptPassword,
        true,
      );

      expect(result).toEqual(undefined);
      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: organizationCredentials.id },
        data: { email, password: encryptedPassword, jwtToken: encryptedJwtToken },
      });
    });

    test('Should throw error if organization credentials exists', async () => {
      const email = 'email';
      const password = 'password';
      const encryptPassword = 'password for encryption';

      prisma.organizationCredentials.create.mockRejectedValue('Database Error');

      await expect(() =>
        addOrganizationCredentials(email, password, '123', '321', 'token', encryptPassword, true),
      ).rejects.toThrow('Failed to add organization credentials');
    });

    test('Should throw error if no encrypt password is provided and keychain is not used', async () => {
      const email = 'email';
      const password = 'password';

      vi.mocked(getUseKeychainClaim).mockResolvedValueOnce(false);
      prisma.organizationCredentials.create.mockResolvedValue(organizationCredentials);

      await expect(
        addOrganizationCredentials(email, password, '123', '321', 'token', null),
      ).rejects.toThrow('Failed to add organization credentials');
    });
  });

  describe('deleteOrganizationCredentials', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('Should return true if the credentials are deleted', async () => {
      const result = await deleteOrganizationCredentials('123', '321');

      expect(result).toEqual(true);
      expect(prisma.organizationCredentials.deleteMany).toHaveBeenCalledWith({
        where: { user_id: '321', organization_id: '123' },
      });
    });

    test('Should throw error if there is a database error', async () => {
      prisma.organizationCredentials.deleteMany.mockRejectedValue('Database error');

      await expect(() => deleteOrganizationCredentials('123', '321')).rejects.toThrow(
        'Failed to delete organization credentials',
      );
    });
  });

  describe('tryAutoSignIn', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    const urlHost = 'localhost';
    const serverUrl = `http://${urlHost}:3000`;
    const credentials = [
      {
        ...organizationCredentials,
        organization: {
          serverUrl,
        },
      },
    ];

    test('Should return empty array when successfully signed in in all organizations that requires sign in', async () => {
      const decryptedPassword = 'password';

      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve(decryptedPassword));
      vi.mocked(login).mockResolvedValue({ id: 2, accessToken: 'token' });

      const result = await tryAutoSignIn('123', '321');

      expect(result).toEqual([]);
    });

    test('Should return NON empty array when there are organizations that requires sign in', async () => {
      const decryptedPassword = 'password';

      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve(decryptedPassword));
      vi.mocked(login).mockRejectedValue('Failed login in server');

      const result = await tryAutoSignIn('123', '321');

      expect(result.length).toBeGreaterThan(0);
    });

    test('Should return NON empty array when failed to decrypt user credentials', async () => {
      prisma.organizationCredentials.findMany.mockResolvedValue(credentials);
      vi.mocked(decrypt).mockImplementation(() => {
        throw new Error('Incorrect decryption password');
      });
      vi.mocked(login).mockRejectedValue('Failed login in server');

      await expect(() => tryAutoSignIn('123', '321')).rejects.toThrow('Incorrect decryption password');
    });
  });

  describe('prepareCredentialsReencryption', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('re-encrypts password and jwt token with the new password', async () => {
      prisma.organizationCredentials.findMany.mockResolvedValue([
        { ...organizationCredentials, jwtToken: 'encryptedJwt' },
      ]);
      vi.mocked(isClearTextToken).mockReturnValue(false);
      vi.mocked(decrypt).mockImplementation(async v => `plain:${v}`);
      vi.mocked(encrypt).mockImplementation(async v => `new:${v}`);

      const updates = await prepareCredentialsReencryption('123', 'old', 'new');

      expect(decrypt).toHaveBeenCalledWith('encryptedPassword', 'old');
      expect(updates).toEqual([
        {
          where: { id: '1' },
          data: { password: 'new:plain:encryptedPassword', jwtToken: 'new:plain:encryptedJwt' },
        },
      ]);
    });

    test('skips empty and clear text values', async () => {
      prisma.organizationCredentials.findMany.mockResolvedValue([
        { ...organizationCredentials, password: '', jwtToken: 'a.b.c' },
        { ...organizationCredentials, id: '2', password: null, jwtToken: null },
      ]);
      vi.mocked(isClearTextToken).mockImplementation(v => v === 'a.b.c');

      const updates = await prepareCredentialsReencryption('123', 'old', 'new');

      expect(updates).toEqual([]);
      expect(decrypt).not.toHaveBeenCalled();
      expect(encrypt).not.toHaveBeenCalled();
    });

    test('propagates decrypt failures so nothing is committed', async () => {
      prisma.organizationCredentials.findMany.mockResolvedValue([
        { ...organizationCredentials, jwtToken: 'encryptedJwt' },
      ]);
      vi.mocked(isClearTextToken).mockReturnValue(false);
      vi.mocked(decrypt).mockImplementation(async v => {
        if (v === 'encryptedJwt') throw new Error('bad decrypt');
        return 'plain';
      });
      vi.mocked(encrypt).mockResolvedValue('new');

      await expect(prepareCredentialsReencryption('123', 'old', 'new')).rejects.toThrow(
        'bad decrypt',
      );
    });

    test('limits concurrency across individual values', async () => {
      const many = Array.from({ length: 6 }, (_, i) => ({
        ...organizationCredentials,
        id: String(i),
        jwtToken: 'encryptedJwt',
      }));
      prisma.organizationCredentials.findMany.mockResolvedValue(many);
      vi.mocked(isClearTextToken).mockReturnValue(false);
      let inFlight = 0;
      let max = 0;
      vi.mocked(decrypt).mockImplementation(async () => {
        max = Math.max(max, ++inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight--;
        return 'plain';
      });
      vi.mocked(encrypt).mockResolvedValue('new');

      const updates = await prepareCredentialsReencryption('123', 'old', 'new');

      expect(updates).toHaveLength(6);
      expect(max).toBeLessThanOrEqual(4);
    });
  });

  describe('decryptMigratePassword', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('returns empty string when password is empty and does not attempt decryption', async () => {
      const credentials = { id: '0', password: '' };
      const result = await decryptMigratePassword(credentials, null);

      expect(result).toBe('');
      expect(getUseKeychainClaim).not.toHaveBeenCalled();
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
    });

    test('Should decrypt data using keychain', async () => {
      const encryptedData = 'encryptedData';
      const decryptedData = 'decryptedData';
      const buffer = Buffer.from(encryptedData, 'base64');

      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.decryptString).mockReturnValue(decryptedData);

      const credentials = { id: '0', password: encryptedData };
      const result = await decryptMigratePassword(credentials, null);

      expect(safeStorage.decryptString).toHaveBeenCalledWith(buffer);
      expect(result).toEqual(decryptedData);
    });

    test('Should decrypt data using decryption password', async () => {
      const encryptedData = 'encryptedData';
      const decryptedData = 'decryptedData';
      const decryptPassword = 'password';

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve(decryptedData));

      const credentials = { id: '0', password: encryptedData };
      const result = await decryptMigratePassword(credentials, decryptPassword);

      expect(decrypt).toHaveBeenCalledWith(encryptedData, decryptPassword);
      expect(result).toEqual(decryptedData);
    });

    test('Should throw error if no decryption method is available', async () => {

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);

      const credentials = { id: '0', password: 'encryptedData' };
      await expect(decryptMigratePassword(credentials, null)).rejects.toThrow(
        'Password is required to decrypt sensitive',
      );
    });

    test('Should re-encrypt and save when decrypting a legacy blob with credentialId', async () => {
      const encryptedData = 'encryptedData';
      const decryptedData = 'decryptedData';
      const decryptPassword = 'password';

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve(decryptedData));
      vi.mocked(encrypt).mockReturnValue(Promise.resolve('v2:reEncrypted'));
      vi.mocked(isLegacyBlob).mockReturnValue(true);

      const credentials = { id: '0', password: encryptedData };
      const result = await decryptMigratePassword(credentials, decryptPassword);

      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: credentials.id },
        data: { password: 'v2:reEncrypted' },
      });
      expect(result).toBe(decryptedData);
    });

    test('Should still return decrypted data if migration save fails', async () => {
      const encryptedData = 'encryptedData';
      const decryptedData = 'decryptedData';
      const decryptPassword = 'password';

      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(decrypt).mockReturnValue(Promise.resolve(decryptedData));
      vi.mocked(encrypt).mockReturnValue(Promise.resolve('v2:reEncrypted'));
      vi.mocked(isLegacyBlob).mockReturnValue(true);
      prisma.organizationCredentials.update.mockRejectedValueOnce(new Error('DB error'));

      const credentials = { id: '0', password: encryptedData };
      const result = await decryptMigratePassword(credentials, decryptPassword);

      expect(result).toBe(decryptedData);
    });

  });

  describe('decryptMigrateJwtToken', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    test('returns null when jwt token is null and does not attempt decryption', async () => {
      const credentials = { id: '0', jwtToken: null };
      const result = await decryptMigrateJwtToken(credentials, null);

      expect(result).toBe(null);
      expect(getUseKeychainClaim).not.toHaveBeenCalled();
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
    });

    test('Should encrypt clear text jwt token (useKeychain === true)', async () => {
      const clearTextToken = 'token';
      const encryptedToken = 'keychain encryption of token';

      vi.mocked(isClearTextToken).mockReturnValue(true);
      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.encryptString).mockReturnValue(Buffer.from(encryptedToken));

      const credentials = { id: '0', jwtToken: clearTextToken };
      const result = await decryptMigrateJwtToken(credentials, null);

      expect(result).toBe(clearTextToken);
      expect(getUseKeychainClaim).toHaveBeenCalled();
      expect(safeStorage.encryptString).toHaveBeenCalledWith(clearTextToken);
      expect(decrypt).not.toHaveBeenCalled();
      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: credentials.id },
        data: { jwtToken: Buffer.from(encryptedToken).toString('base64') },
      });
    });

    test('Should encrypt clear text jwt token (useKeychain === false)', async () => {
      const clearTextToken = 'token';
      const encryptedToken = 'keychain encryption of token';
      const decryptPassword = 'password';

      vi.mocked(isClearTextToken).mockReturnValue(true);
      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(encrypt).mockResolvedValue(encryptedToken);

      const credentials = { id: '0', jwtToken: clearTextToken };
      const result = await decryptMigrateJwtToken(credentials, decryptPassword);

      expect(result).toBe(clearTextToken);
      expect(getUseKeychainClaim).toHaveBeenCalled();
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(encrypt).toHaveBeenCalledWith(clearTextToken, decryptPassword);
      expect(prisma.organizationCredentials.update).toHaveBeenCalledWith({
        where: { id: credentials.id },
        data: { jwtToken: 'keychain encryption of token' },
      });
    });

    test('Should decrypt jwt token (useKeychain === true)', async () => {
      const clearTextToken = 'token';
      const encryptedToken = 'keychain encryption of token';

      vi.mocked(isClearTextToken).mockReturnValue(false);
      vi.mocked(getUseKeychainClaim).mockResolvedValue(true);
      vi.mocked(safeStorage.decryptString).mockReturnValue(clearTextToken);

      const credentials = { id: '0', jwtToken: encryptedToken };
      const result = await decryptMigrateJwtToken(credentials, null);

      expect(result).toBe(clearTextToken);
      expect(getUseKeychainClaim).toHaveBeenCalled();
      expect(safeStorage.decryptString).toHaveBeenCalledWith(Buffer.from(encryptedToken, 'base64'));
      expect(decrypt).not.toHaveBeenCalled();
      expect(prisma.organizationCredentials.update).not.toHaveBeenCalled();
    });

    test('Should decrypt jwt token (useKeychain === false)', async () => {
      const clearTextToken = 'token';
      const encryptedToken = 'keychain encryption of token';
      const decryptPassword = 'password';

      vi.mocked(isClearTextToken).mockReturnValue(false);
      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);
      vi.mocked(decrypt).mockResolvedValue(clearTextToken);

      const credentials = { id: '0', jwtToken: encryptedToken };
      const result = await decryptMigrateJwtToken(credentials, decryptPassword);

      expect(result).toBe(clearTextToken);
      expect(getUseKeychainClaim).toHaveBeenCalled();
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(decrypt).toHaveBeenCalledWith(encryptedToken, decryptPassword);
      expect(prisma.organizationCredentials.update).not.toHaveBeenCalled();
    });

    test('Should return empty string when jwt token is empty and not migrate it', async () => {
      vi.mocked(isClearTextToken).mockReturnValue(false);

      const credentials = { id: '0', jwtToken: '' };
      const result = await decryptMigrateJwtToken(credentials, null);

      expect(result).toBe('');
      expect(getUseKeychainClaim).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      expect(prisma.organizationCredentials.update).not.toHaveBeenCalled();
    });

    test('Should throw when no keychain and no decrypt password is provided', async () => {
      const encryptedToken = 'keychain encryption of token';

      vi.mocked(isClearTextToken).mockReturnValue(false);
      vi.mocked(getUseKeychainClaim).mockResolvedValue(false);

      const credentials = { id: '0', jwtToken: encryptedToken };

      await expect(decryptMigrateJwtToken(credentials, null)).rejects.toThrow(
        'Password is required to decrypt sensitive',
      );
      expect(decrypt).not.toHaveBeenCalled();
      expect(prisma.organizationCredentials.update).not.toHaveBeenCalled();
    });

  });

  describe('organizationCredentialsInvalid', () => {
    beforeEach(() => {
      vi.resetAllMocks();
    });

    const organization = {
      id: '321',
      nickname: 'organization',
      serverUrl: 'http://localhost:3000',
      key: 'key',
    };

    const validCredentials = {
      id: '1',
      user_id: '123',
      organization_id: '321',
      organization_user_id: 1,
      email: 'email',
      password: 'password',
      updated_at: new Date(),
      jwtToken: 'validToken',
      organization,
    };

    test('Should return true if credentials are missing', async () => {
      const result = await organizationCredentialsInvalid(null, null);
      expect(result).toBe(true);
    });

    test('Should return true if password is missing', async () => {
      const credentials = { ...validCredentials, password: '' };
      const result = await organizationCredentialsInvalid(credentials, null);
      expect(result).toBe(true);
    });

    test('Should return true if email is missing', async () => {
      const credentials = { ...validCredentials, email: '' };
      const result = await organizationCredentialsInvalid(credentials, null);
      expect(result).toBe(true);
    });

    test('Should return true if access token is missing', async () => {
      prisma.organizationCredentials.findFirst.mockResolvedValue(null);
      const result = await organizationCredentialsInvalid(validCredentials, null);
      expect(result).toBe(true);
    });

    test('Should return true if access token is expired', async () => {
      prisma.organizationCredentials.findFirst.mockResolvedValue({
        jwtToken: 'encrypted',
      } as unknown as OrganizationCredentials);
      vi.mocked(isClearTextToken).mockReturnValue(true);
      vi.mocked(jwtDecode).mockReturnValue({ exp: Date.now() / 1000 - 1000 });
      const result = await organizationCredentialsInvalid(validCredentials, null);
      expect(result).toBe(true);
    });

    test('Should return true if jwt decode throws', async () => {
      prisma.organizationCredentials.findFirst.mockResolvedValue({
        jwtToken: 'expired',
      } as unknown as OrganizationCredentials);
      vi.mocked(isClearTextToken).mockReturnValue(true);
      vi.mocked(jwtDecode).mockImplementationOnce(() => {
        throw new Error('Invalid token');
      });
      const result = await organizationCredentialsInvalid(validCredentials, null);
      expect(result).toBe(true);
    });

    test('Should return false if credentials are valid', async () => {
      prisma.organizationCredentials.findFirst.mockResolvedValue({
        jwtToken: 'encryptedToken',
      } as unknown as OrganizationCredentials);
      vi.mocked(decrypt).mockResolvedValue('decryptedToken')
      vi.mocked(jwtDecode).mockReturnValue({ exp: Date.now() / 1000 + 1000 });
      const result = await organizationCredentialsInvalid(validCredentials, 'dummy');
      expect(result).toBe(false);
    });
  });
});
