import { describe, expect, test } from 'vitest';

import type { ConnectedOrganization } from '@renderer/types';
import { getOrganizationUserId } from '@renderer/utils/userStoreHelpers';

describe('getOrganizationUserId', () => {
  test('is null when no organization is selected', () => {
    expect(getOrganizationUserId(null)).toBeNull();
  });

  test('is null for an organization the user has not logged in to (no userId on it)', () => {
    expect(
      getOrganizationUserId({ id: 'o1', loginRequired: true } as unknown as ConnectedOrganization),
    ).toBeNull();
  });

  test('is the user id once logged in', () => {
    expect(
      getOrganizationUserId({ id: 'o1', userId: 42 } as unknown as ConnectedOrganization),
    ).toBe(42);
  });

  test('keeps a user id of 0 rather than treating it as missing', () => {
    expect(getOrganizationUserId({ id: 'o1', userId: 0 } as unknown as ConnectedOrganization)).toBe(
      0,
    );
  });
});
