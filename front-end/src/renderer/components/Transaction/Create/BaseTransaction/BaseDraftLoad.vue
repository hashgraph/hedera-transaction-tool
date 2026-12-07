<script lang="ts" generic="T extends Transaction" setup>
import { onMounted } from 'vue';
import type { IAdHocReviewers } from '@shared/interfaces';

import { type Transaction } from '@hiero-ledger/sdk';

import useTransactionGroupStore from '@renderer/stores/storeTransactionGroup';

import { useRoute } from 'vue-router';

import { getDraft, parseDraftReviewerData } from '@renderer/services/transactionDraftsService';

import { getTransactionFromBytes } from '@renderer/utils';

/* Types */
export type TransactionCtor<T extends Transaction> = { new (): T };

/* Props */
const props = defineProps<{
  transactionCtor: TransactionCtor<T>;
}>();

/* Emits */
const emit = defineEmits<{
  (
    event: 'draft-loaded',
    transaction: T,
    description: string,
    submitManually: boolean,
    observers: number[],
    adHocReviewers: IAdHocReviewers | null,
  ): void;
}>();

/* Stores */
const transactionGroup = useTransactionGroupStore();

/* Composables */
const route = useRoute();

/* Handlers */
const handleLoadFromDraft = async () => {
  const draftId = route.query.draftId?.toString() || '';
  const groupIndex = route.query.groupIndex?.toString() || '';
  const group = route.query.group;

  if (!draftId && !groupIndex) {
    return;
  }

  let transactionBytes: string | null = null;
  let description = '';
  let submitManually = false;
  let observers: number[] = [];
  let adHocReviewers: IAdHocReviewers | null = null;

  if (!group) {
    const draft = await getDraft(draftId);
    transactionBytes = draft.transactionBytes;
    description = draft.description || '';
    submitManually = draft.submitManually ?? false;
    ({ observers, adHocReviewers } = parseDraftReviewerData(draft));
  } else if (groupIndex) {
    const groupItem = transactionGroup.groupItems[Number(groupIndex)];
    transactionBytes = groupItem.transactionBytes.toString();
    description = groupItem.description || '';
  }

  if (transactionBytes) {
    const transaction = getTransactionFromBytes(transactionBytes);
    if (transaction instanceof props.transactionCtor) {
      emit('draft-loaded', transaction, description, submitManually, observers, adHocReviewers);
    } else {
      throw Error('Unexpected type of transaction');
    }
  }
};

/* Hooks */
onMounted(async () => {
  await handleLoadFromDraft();
});
</script>
<template>
  <div></div>
</template>
