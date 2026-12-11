import useUserStore from '@renderer/stores/storeUser';
import useContactsStore from '@renderer/stores/storeContacts';

import { getOrganizationUserId } from '@renderer/utils';

/* Display name for an organization user: contact nickname, then email. The current user isn't one
 * of their own contacts, so theirs comes from the organization session. */
export default function useMemberName() {
  const user = useUserStore();
  const contacts = useContactsStore();

  return (userId: number): string => {
    const contact = contacts.getContact(userId);
    const ownEmail =
      userId === getOrganizationUserId(user.selectedOrganization) &&
      user.selectedOrganization &&
      'email' in user.selectedOrganization
        ? user.selectedOrganization.email
        : undefined;
    return contact?.nickname?.trim() || contact?.user.email || ownEmail || `User ${userId}`;
  };
}
