import { ReviewerGroup } from '@entities';

import { computeReviewerDigest, toCanonicalGroups } from './reviewer-digest';

function group(overrides: Partial<ReviewerGroup> & { id: number }): ReviewerGroup {
  return {
    name: `G${overrides.id}`,
    description: null,
    threshold: 1,
    members: [{ userId: 1, userKeyId: 1 } as any],
    ...overrides,
  } as ReviewerGroup;
}

const digestOf = (groups: ReviewerGroup[]) => computeReviewerDigest(toCanonicalGroups(groups));

describe('reviewer digest', () => {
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

  it('is stable regardless of input ordering', () => {
    const a = group({ id: 1, members: [{ userId: 1, userKeyId: 1 }, { userId: 2, userKeyId: 4 }] as any });
    const b = group({ id: 2 });
    const aReordered = group({ id: 1, members: [{ userId: 2, userKeyId: 4 }, { userId: 1, userKeyId: 1 }] as any });

    expect(digestOf([a, b])).toBe(digestOf([b, aReordered]));
  });

  it('is a stable 64-char hex string for the empty set', () => {
    expect(digestOf([])).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf([])).toBe(digestOf([]));
  });

  it.each([
    ['name', { name: 'Renamed' }],
    ['description', { description: 'new' }],
    ['threshold', { threshold: 2 }],
    ['membership', { members: [{ userId: 2, userKeyId: 1 }] as any }],
    ['member key', { members: [{ userId: 1, userKeyId: 2 }] as any }],
  ])('changes when the group %s changes', (_label, change) => {
    expect(digestOf([group({ id: 1 })])).not.toBe(digestOf([group({ id: 1, ...change })]));
  });

  it('changes when a group is added or swapped', () => {
    const base = digestOf([group({ id: 1 })]);

    expect(digestOf([group({ id: 1 }), group({ id: 2 })])).not.toBe(base);
    expect(digestOf([group({ id: 2 })])).not.toBe(base);
  });

  // Pins the exact digest format. Clients that later compute the digest with shared code must
  // produce byte-identical results, so a change here is a breaking protocol change, not a refactor.
  it('produces a pinned digest for a known input (format is part of the contract)', () => {
    const groups = [
      group({
        id: 2, name: 'Ops', description: 'On call', threshold: 1,
        members: [{ userId: 4, userKeyId: 1 }] as any,
      }),
      group({
        id: 1, name: 'Finance', description: null, threshold: 2,
        members: [{ userId: 5, userKeyId: 9 }, { userId: 3, userKeyId: 7 }] as any,
      }),
    ];

    expect(digestOf(groups)).toBe('208cb1b56f3fdc8c5819c17268874cf636c3293f8cb5afd4b00c68267d3f06d5');
    expect(digestOf([])).toBe('4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
  });
});
