<script setup lang="ts">
import type { ITransactionFull } from '@shared/interfaces';
import type { ReviewHashStatus } from '@renderer/services/reviewerReviewService';

import { computed } from 'vue';

import useMemberName from '@renderer/composables/useMemberName';

import { verifyReviewSignature } from '@renderer/utils/reviewerReviewVerification';

/* Props */
const props = defineProps<{
  transaction: ITransactionFull;
  // Whether the stored hash was checked against the transaction bytes. Records are only trusted
  // against a hash that was; otherwise they are unverifiable. 'checking' shows no verdicts yet.
  hashStatus: ReviewHashStatus;
}>();

/* Composables */
const memberName = useMemberName();

/* Computed */
const lists = computed(() => props.transaction.reviewerLists ?? []);

/* Functions */
type List = ITransactionFull['reviewerLists'] extends (infer L)[] | undefined ? L : never;
type Member = List['members'][number];

// Each member's signature is checked once per transaction change, not per render
const statuses = computed(
  () =>
    new Map(
      lists.value.flatMap(list =>
        list.members.map(
          member =>
            [
              member,
              props.hashStatus === 'consistent'
                ? verifyReviewSignature(
                    props.transaction.id,
                    props.transaction.transactionHash,
                    member,
                  )
                : props.hashStatus === 'checking' || member.signature === null
                  ? null
                  : ('unverifiable' as const),
            ] as const,
        ),
      ),
    ),
);

const statusOf = (_list: List, member: Member) => statuses.value.get(member) ?? null;

const isAccepted = (list: List, member: Member) =>
  member.accepted === true && statusOf(list, member) === 'verified';

const isVerifiedRejection = (list: List, member: Member) =>
  member.accepted === false && statusOf(list, member) === 'verified';

const acceptedCount = (list: List) => list.members.filter(m => isAccepted(list, m)).length;

const isSatisfied = (list: List) => acceptedCount(list) >= list.threshold;

// Pending members get no marker; only decisions and suspicious records are called out
const flagOf = (list: List, member: Member) => {
  const status = statusOf(list, member);
  if (status === 'invalid') return 'Invalid record';
  if (status === 'unverifiable') return 'Unverifiable';
  return null;
};
</script>

<template>
  <div v-if="lists.length > 0" data-testid="section-reviewers">
    <h2 class="text-title text-bold mb-0">Reviewers</h2>

    <div class="text-small mt-5 ms-4">
      <div
        v-for="list in lists"
        :key="list.id"
        class="mt-2"
        :data-testid="`reviewer-list-${list.id}`"
      >
        <div class="d-flex position-relative text-nowrap">
          <span
            v-if="isSatisfied(list)"
            class="bi bi-check-lg text-success position-absolute"
            :style="{ left: '-15px' }"
            data-testid="span-checkmark-reviewer-list"
          ></span>
          <p class="text-light" :class="{ 'text-success': isSatisfied(list) }">
            {{ list.name ?? 'Additional Reviewers' }}
            ({{ acceptedCount(list) }} of {{ list.threshold }})
          </p>
        </div>
        <div
          v-for="member in list.members"
          :key="member.userId"
          class="d-flex position-relative ms-5 my-3"
        >
          <span
            v-if="isAccepted(list, member)"
            class="bi bi-check-lg text-success position-absolute"
            :style="{ left: '-15px' }"
            data-testid="span-checkmark-reviewer"
          ></span>
          <span
            v-else-if="isVerifiedRejection(list, member)"
            class="bi bi-x-lg text-danger position-absolute"
            :style="{ left: '-15px' }"
            data-testid="span-rejected-reviewer"
          ></span>
          <span
            :class="{
              'text-success': isAccepted(list, member),
              'text-danger': isVerifiedRejection(list, member),
            }"
            >{{ memberName(member.userId) }}</span
          >
          <span v-if="flagOf(list, member)" class="ms-2 text-warning">{{
            flagOf(list, member)
          }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
