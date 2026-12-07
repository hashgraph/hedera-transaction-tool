// Pure rule matching: no NestJS or TypeORM imports (see reviewer-canonical-groups.ts).

export interface RuleLike {
  hederaId: string;
  // null means the rule applies to any role
  entityRole: string | null;
}

export interface EntityLike {
  hederaId: string;
  entityRole: string;
}

/** True if any transaction entity is the rule's entity, in the rule's role (when it has one). */
export function ruleMatches(rule: RuleLike, entities: EntityLike[]): boolean {
  return entities.some(
    e => e.hederaId === rule.hederaId && (rule.entityRole === null || e.entityRole === rule.entityRole),
  );
}
