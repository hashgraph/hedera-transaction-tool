import { Injectable, Logger } from '@nestjs/common';
import { EntityManager, Equal, In, IsNull, Or } from 'typeorm';

import {
  ReviewerGroup,
  ReviewerRule,
  TransactionEntity,
  TransactionReviewerList,
  TransactionReviewerListMember,
  TransactionType,
} from '@entities';
import { normalizeMirrorNetwork } from '@app/common';

import { CreateTransactionReviewersDto } from './dto/create-transaction-reviewers.dto';
import { ruleMatches } from './reviewer-rule-matching';

@Injectable()
export class ReviewerAssignmentService {
  private readonly logger = new Logger(ReviewerAssignmentService.name);

  // Resolves the reviewer groups a transaction with these entities would be assigned.
  // Read-only: shared by create (via assign) and the creation-time preview so both
  // use the exact same rule-match path. Groups that no longer exist or have no members
  // are omitted, matching what assign() would snapshot.
  async match(
    entities: Pick<TransactionEntity, 'hederaId' | 'entityRole'>[],
    transactionType: TransactionType,
    network: string,
    em: EntityManager,
  ): Promise<ReviewerGroup[]> {
    network = normalizeMirrorNetwork(network);

    const entityIds = [...new Set(entities.map(e => e.hederaId))];
    if (entityIds.length === 0) return [];

    const rules = await em.find(ReviewerRule, {
      where: {
        network,
        hederaId: In(entityIds),
        transactionType: Or(IsNull(), Equal(transactionType)),
      },
    });

    const matchedGroupIds = [
      ...new Set(
        rules
          .filter(rule => ruleMatches(rule, entities))
          .map(rule => rule.groupId),
      ),
    ];
    if (matchedGroupIds.length === 0) return [];

    const groups = await em.find(ReviewerGroup, {
      where: { id: In(matchedGroupIds) },
      relations: { members: true },
    });

    return matchedGroupIds.flatMap(groupId => {
      const group = groups.find(g => g.id === groupId);
      if (!group) {
        this.logger.warn(`Reviewer group ${groupId} not found during match; skipping`);
        return [];
      }
      if (group.members.length === 0) {
        this.logger.warn(`Reviewer group ${groupId} has no members; skipping`);
        return [];
      }
      return [group];
    });
  }

  // Matches rules against already-persisted transaction entities and snapshots reviewer groups.
  // Returns true if any reviewer lists were created (caller should set status to READY_FOR_REVIEW).
  // All DB operations use the provided EntityManager so they join the caller's transaction.
  async assign(
    transactionId: number,
    transactionType: TransactionType,
    network: string,
    em: EntityManager,
  ): Promise<boolean> {
    const entities = await em.find(TransactionEntity, { where: { transactionId } });

    const groups = await this.match(entities, transactionType, network, em);

    for (const group of groups) {
      await this.snapshotGroup(transactionId, group, em);
    }
    return groups.length > 0;
  }

  // Adds the creator's ad-hoc reviewers as one extra, independently required reviewer list.
  // Unnamed lists are ad-hoc; auto-matched ones carry their group's name. Callers must have
  // validated the members (see TransactionsService); threshold defaults to "everyone".
  // Call after assign(): users already in an auto-matched list are dropped, since they are
  // already required reviewers. The threshold is capped to the remaining members, and no list
  // is created if none remain. Returns whether a list was created.
  async assignAdHoc(
    transactionId: number,
    reviewers: CreateTransactionReviewersDto,
    em: EntityManager,
  ): Promise<boolean> {
    const existing = await em.find(TransactionReviewerListMember, {
      where: { list: { transactionId } },
      select: { userId: true },
    });
    const alreadyReviewing = new Set(existing.map(m => m.userId));

    const members = reviewers.members.filter(m => !alreadyReviewing.has(m.userId));
    if (members.length === 0) return false;

    const list = await em.save(
      TransactionReviewerList,
      em.create(TransactionReviewerList, {
        transactionId,
        name: null,
        description: null,
        threshold: Math.min(reviewers.threshold ?? members.length, members.length),
      }),
    );

    await em.save(
      TransactionReviewerListMember,
      members.map(m =>
        em.create(TransactionReviewerListMember, {
          listId: list.id,
          userId: m.userId,
          userKeyId: m.userKeyId,
        }),
      ),
    );

    return true;
  }

  private async snapshotGroup(
    transactionId: number,
    group: ReviewerGroup,
    em: EntityManager,
  ): Promise<void> {
    const list = await em.save(
      TransactionReviewerList,
      em.create(TransactionReviewerList, {
        transactionId,
        name: group.name,
        description: group.description,
        threshold: group.threshold,
      }),
    );

    const memberRows = group.members.map(m =>
      em.create(TransactionReviewerListMember, {
        listId: list.id,
        userId: m.userId,
        userKeyId: m.userKeyId,
      }),
    );

    await em.save(TransactionReviewerListMember, memberRows);
  }
}
