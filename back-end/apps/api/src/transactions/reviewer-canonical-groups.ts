// Pure helpers: no NestJS, TypeORM or DTO imports.

export interface ReviewerMemberLike {
  userId: number;
  userKeyId: number;
}

export interface ReviewerGroupLike {
  id: number;
  name: string;
  description?: string | null;
  threshold: number;
  members: ReviewerMemberLike[];
}

export interface CanonicalReviewerGroup {
  id: number;
  name: string;
  description: string | null;
  threshold: number;
  members: ReviewerMemberLike[];
}

/**
 * Canonical, client-facing view of the auto-matched reviewer groups: groups ordered by
 * id, members ordered by userId then userKeyId.
 */
export function toCanonicalGroups(groups: ReviewerGroupLike[]): CanonicalReviewerGroup[] {
  return [...groups]
    .sort((a, b) => a.id - b.id)
    .map(group => ({
      id: group.id,
      name: group.name,
      description: group.description ?? null,
      threshold: group.threshold,
      members: group.members
        .map(m => ({ userId: m.userId, userKeyId: m.userKeyId }))
        .sort((a, b) => a.userId - b.userId || a.userKeyId - b.userKeyId),
    }));
}
