import { beforeEach, describe, expect, test, vi } from 'vitest';

const userStore = vi.hoisted(() => ({
  selectedOrganization: null as null | Record<string, unknown>,
}));
const contacts = vi.hoisted(() => ({
  list: [] as { user: { id: number; email: string }; nickname: string }[],
}));

vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => ({
    getContact: (id: number) => contacts.list.find(c => c.user.id === id),
  })),
}));

import useMemberName from '@renderer/composables/useMemberName';

describe('useMemberName', () => {
  beforeEach(() => {
    userStore.selectedOrganization = { userId: 1, email: 'me@org.com' };
    contacts.list = [
      { user: { id: 2, email: 'alice@org.com' }, nickname: 'Alice' },
      { user: { id: 3, email: 'bob@org.com' }, nickname: '' },
      { user: { id: 4, email: 'carol@org.com' }, nickname: '   ' },
    ];
  });

  test('prefers the contact nickname', () => {
    expect(useMemberName()(2)).toBe('Alice');
  });

  test('falls back to the contact email when there is no (or only a blank) nickname', () => {
    const name = useMemberName();
    expect(name(3)).toBe('bob@org.com');
    expect(name(4)).toBe('carol@org.com');
  });

  test('names the current user by their own email, since they are not their own contact', () => {
    expect(useMemberName()(1)).toBe('me@org.com');
  });

  test('a contact entry for the current user still wins over their own email', () => {
    contacts.list.push({ user: { id: 1, email: 'me+contact@org.com' }, nickname: 'Me' });
    expect(useMemberName()(1)).toBe('Me');
  });

  test('uses the user id when nothing else is known', () => {
    expect(useMemberName()(99)).toBe('User 99');
  });

  test("does not borrow the current user's email for anyone else", () => {
    expect(useMemberName()(5)).toBe('User 5');
  });

  test('has only the id to go on when the user is not in an organization', () => {
    userStore.selectedOrganization = null;
    expect(useMemberName()(1)).toBe('User 1');
  });

  test('has only the id to go on when the organization session has no email yet', () => {
    userStore.selectedOrganization = { userId: 1 };
    expect(useMemberName()(1)).toBe('User 1');
  });
});
