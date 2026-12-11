import useUserStore from '@renderer/stores/storeUser';

import { changePassword, login } from './auth';
import {
  encryptOrganizationPassword,
  updateOrganizationCredentials,
} from '../organizationCredentials';

/**
 * Changes the user's password in an organization and leaves the local session valid.
 *
 * The backend invalidates the current JWT whenever the password changes, so after the change
 * this signs in again with the new password and stores the fresh token with it. If that sign-in
 * fails, the new password is still stored before the error is rethrown.
 * Without that, the next request made with the old token gets a 401.
 *
 * Returns false when the stored credentials for the organization could not be found.
 */
export const changeOrganizationPassword = async (params: {
  serverUrl: string;
  organizationId: string;
  userId: string;
  email: string;
  currentPassword: string;
  newPassword: string;
  personalPassword: string | null;
}): Promise<boolean> => {
  const { serverUrl, organizationId, userId, email, currentPassword, newPassword } = params;
  const personalPassword = params.personalPassword || undefined;

  // Encrypt before the backend rotation so a keychain / personal-password failure aborts
  // before the backend is touched.
  const encryptedNewPassword = await encryptOrganizationPassword(newPassword, personalPassword);

  await changePassword(serverUrl, currentPassword, newPassword);

  let encryptedJwtToken: string;
  try {
    const { jwtToken } = await login(serverUrl, email, newPassword);
    encryptedJwtToken = await encryptOrganizationPassword(jwtToken, personalPassword);
  } catch (error) {
    // Signing in or encrypting the new token failed. The backend already has the new password,
    // so store it anyway so a later reconnect uses the
    // correct one, and clear the stored token, which the rotation just invalidated (an empty
    // string clears it, whereas null/undefined leave it unchanged). Surface the original error
    // rather than any failure of this fallback.
    await updateOrganizationCredentials(
      organizationId,
      userId,
      undefined,
      encryptedNewPassword,
      '',
      undefined,
      true,
    ).catch(() => undefined);
    throw error;
  }

  const isUpdated = await updateOrganizationCredentials(
    organizationId,
    userId,
    undefined,
    encryptedNewPassword,
    encryptedJwtToken,
    undefined,
    true,
  );
  if (!isUpdated) return false;

  await useUserStore().refetchOrganizationTokens();
  return true;
};
