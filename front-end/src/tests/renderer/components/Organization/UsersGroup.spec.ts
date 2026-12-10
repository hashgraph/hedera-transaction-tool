// @vitest-environment happy-dom
import { describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const contactsStore = vi.hoisted(() => ({
  contacts: [
    { user: { id: 1, email: 'alice@org.com' }, nickname: 'Alice' },
    { user: { id: 2, email: 'bob@org.com' }, nickname: '' },
  ],
  getContact: (id: number) => contactsStore.contacts.find(c => c.user.id === id),
}));

vi.mock('@renderer/stores/storeContacts', () => ({ default: vi.fn(() => contactsStore) }));
vi.mock('@renderer/stores/storeUser', () => ({
  default: vi.fn(() => ({ selectedOrganization: { userId: 99, email: 'me@org.com' } })),
}));
vi.mock('@renderer/components/Organization/UserSelectModal.vue', () => ({
  default: { template: '<div />' },
}));

import UsersGroup from '@renderer/components/Organization/UsersGroup.vue';

describe('UsersGroup.vue', () => {
  test('shows the nickname when there is one, otherwise the email', () => {
    const wrapper = mount(UsersGroup, {
      props: { addable: false, editable: false, userIds: [1, 2] },
    });

    expect(wrapper.find('[data-testid="span-group-email-0"]').text()).toBe('Alice');
    expect(wrapper.find('[data-testid="span-group-email-1"]').text()).toBe('bob@org.com');
  });
});
