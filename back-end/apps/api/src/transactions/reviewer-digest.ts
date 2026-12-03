// Pure helpers: no NestJS, TypeORM or DTO imports, so they can move to a package shared with
// the front-end later. The only platform dependency is node's createHash (swap for a sync
// SHA-256 if this ever runs in a browser).
import { createHash } from 'crypto';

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
 * id, members ordered by userId then userKeyId. The digest below is computed from this
 * view only.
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

/**
 * Digest of what create would snapshot: group id, name, description, threshold and
 * members. Anything that changes the resulting reviewer lists changes the digest.
 * Ad-hoc reviewers are deliberately not part of it.
 */
export function computeReviewerDigest(groups: CanonicalReviewerGroup[]): string {
  const payload = groups.map(g => [
    g.id,
    g.name,
    g.description,
    g.threshold,
    g.members.map(m => [m.userId, m.userKeyId]),
  ]);
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
