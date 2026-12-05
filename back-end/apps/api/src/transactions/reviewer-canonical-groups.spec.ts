import { ReviewerGroup } from '@entities';

import { toCanonicalGroups } from './reviewer-canonical-groups';

function group(overrides: Partial<ReviewerGroup> & { id: number }): ReviewerGroup {
  return {
    name: `G${overrides.id}`,
    description: null,
    threshold: 1,
    members: [{ userId: 1, userKeyId: 1 } as any],
    ...overrides,
  } as ReviewerGroup;
}

describe('toCanonicalGroups', () => {
  it('orders groups by id and members by userId then userKeyId', () => {
    const result = toCanonicalGroups([
      group({
        id: 2,
        members: [
          { userId: 5, userKeyId: 9 },
          { userId: 3, userKeyId: 7 },
          { userId: 3, userKeyId: 2 },
        ] as any,
      }),
      group({ id: 1 }),
    ]);

    expect(result.map(g => g.id)).toEqual([1, 2]);
    expect(result[1].members).toEqual([
      { userId: 3, userKeyId: 2 },
      { userId: 3, userKeyId: 7 },
      { userId: 5, userKeyId: 9 },
    ]);
  });

  it('does not expose fields beyond the canonical view', () => {
    const [result] = toCanonicalGroups([
      group({ id: 1, members: [{ userId: 1, userKeyId: 2, groupId: 1, id: 50 }] as any }),
    ]);

    expect(Object.keys(result).sort()).toEqual(['description', 'id', 'members', 'name', 'threshold']);
    expect(Object.keys(result.members[0]).sort()).toEqual(['userId', 'userKeyId']);
  });
});
