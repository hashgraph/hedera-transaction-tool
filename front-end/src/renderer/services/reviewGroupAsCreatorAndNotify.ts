import type { ToastManager } from '@renderer/utils/ToastManager';
import type useUserStore from '@renderer/stores/storeUser';

import { reviewGroupAsCreator } from '@renderer/services/reviewGroupAsCreator';
import { assertIsLoggedInOrganization, assertUserLoggedIn } from '@renderer/utils';

/**
 * Runs {@link reviewGroupAsCreator} for the logged in user and shows any problem as an error toast.
 */
export async function reviewGroupAsCreatorAndNotify(params: {
  user: ReturnType<typeof useUserStore>;
  toastManager: ToastManager;
  groupId: number;
  personalPassword: string | null;
  sentBytes: Uint8Array[];
}): Promise<void> {
  const { user, toastManager } = params;
  assertUserLoggedIn(user.personal);
  assertIsLoggedInOrganization(user.selectedOrganization);

  const problem = await reviewGroupAsCreator({
    serverUrl: user.selectedOrganization.serverUrl,
    groupId: params.groupId,
    organizationUserId: user.selectedOrganization.userId,
    personalUserId: user.personal.id,
    personalPassword: params.personalPassword,
    keyPairs: user.keyPairs,
    sentBytes: params.sentBytes,
  });
  if (problem) toastManager.error(problem);
}
