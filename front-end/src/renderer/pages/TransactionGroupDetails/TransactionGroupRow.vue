<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import { Transaction } from '@hiero-ledger/sdk';
import { formatTransactionSummary } from '@renderer/utils/transactionSummary';
import { type ITransactionFull, TransactionStatus } from '@shared/interfaces';
import { FEATURE_REVIEWER_ENABLED } from '@shared/constants';
import type { IGroupItem } from '@renderer/services/organization/transactionGroup';
import { getDisplayTransactionType } from '@renderer/utils/sdk/transactions.ts';
import AppButton from '@renderer/components/ui/AppButton.vue';
import DateTimeString from '@renderer/components/ui/DateTimeString.vue';
import TransactionId from '@renderer/components/ui/TransactionId.vue';
import {
  assertIsLoggedInOrganization,
  getCreatorSignatureStatus,
  getStatusFromCode,
  hexToUint8Array,
  isLoggedInOrganization,
  isRequiredSigner,
  isSignableTransaction,
} from '@renderer/utils';
import useUserStore from '@renderer/stores/storeUser.ts';
import useNetwork from '@renderer/stores/storeNetwork.ts';
import { AppCache } from '@renderer/caches/AppCache.ts';
import useRevealed from '@renderer/composables/useRevealed.ts';
import CreatorSignaturePill from '@renderer/components/CreatorSignaturePill.vue';
import SignSingleButton from '@renderer/pages/Transactions/components/SignSingleButton.vue';

/* Props */
const props = defineProps<{
  groupItem: IGroupItem;
  rowIndex: number;
}>();

/* Emits */
const emit = defineEmits<{
  (event: 'handleDetails', transactionId: number, sdkTransactionId?: string): Promise<void>;
  (event: 'transactionSigned', transaction: ITransactionFull): void;
}>();

/* Injected */
const appCache = AppCache.inject();

/* Stores */
const user = useUserStore();
const network = useNetwork();

/* State */
const canSign = ref(false);
// Creators, observers and reviewers can open the group without being signers
const isSigner = ref(false);
const container = ref<HTMLElement | null>(null);

/* Computed */
const creatorSignatureStatus = computed(() =>
  isLoggedInOrganization(user.selectedOrganization)
    ? getCreatorSignatureStatus(props.groupItem.transaction, user.selectedOrganization.userKeys)
    : 'verified',
);

/* In review with at least one rejection: the creator needs to see which items were rejected */
const isRejectedInReview = computed(
  () =>
    FEATURE_REVIEWER_ENABLED &&
    props.groupItem.transaction.status === TransactionStatus.READY_FOR_REVIEW &&
    props.groupItem.transaction.hasRejection === true,
);

/* The user must/can still review this item (only while it hasn't been executed/finalized) */
const canReview = computed(
  () =>
    FEATURE_REVIEWER_ENABLED &&
    props.groupItem.transaction.hasPendingReview === true &&
    !props.groupItem.transaction.statusCode &&
    [TransactionStatus.READY_FOR_REVIEW, TransactionStatus.WAITING_FOR_SIGNATURES].includes(
      props.groupItem.transaction.status,
    ),
);

const itemStatusBadgeClass = computed((): string => {
  let result: string;
  const status = props.groupItem.transaction.status;
  const statusCode = props.groupItem.transaction.statusCode;
  if (canReview.value) {
    result = 'bg-warning text-dark';
  } else if (statusCode) {
    result = [0, 22, 104].includes(statusCode) ? 'bg-success' : 'bg-danger';
  } else {
    switch (status) {
      case TransactionStatus.WAITING_FOR_EXECUTION:
        result = 'bg-success-subtle text-success-emphasis border border-success-subtle';
        break;
      case TransactionStatus.ARCHIVED:
        result = 'bg-success';
        break;
      case TransactionStatus.EXPIRED:
      case TransactionStatus.CANCELED:
      case TransactionStatus.REJECTED:
        result = 'bg-danger';
        break;
      case TransactionStatus.WAITING_FOR_SIGNATURES:
        result = canSign.value ? 'bg-info' : 'text-muted';
        break;
      case TransactionStatus.READY_FOR_REVIEW:
        result = isRejectedInReview.value ? 'bg-danger' : 'text-muted';
        break;
      default:
        result = 'text-muted';
    }
  }
  return result;
});

const itemStatusLabel = computed((): string => {
  let result: string;
  const status = props.groupItem.transaction.status;
  const statusCode = props.groupItem.transaction.statusCode;

  if (canReview.value) {
    result = 'READY FOR REVIEW';
  } else if (statusCode) {
    // Transaction has been executed
    result = getStatusFromCode(statusCode) ?? '';
  } else {
    switch (status) {
      case TransactionStatus.WAITING_FOR_SIGNATURES:
        result = canSign.value ? 'READY TO SIGN' : 'IN PROGRESS';
        break;
      case TransactionStatus.WAITING_FOR_EXECUTION:
        result = 'READY FOR EXECUTION';
        break;
      case TransactionStatus.EXECUTED:
        result = 'EXECUTED';
        break;
      case TransactionStatus.CANCELED:
        result = 'CANCELED';
        break;
      case TransactionStatus.EXPIRED:
        result = 'EXPIRED';
        break;
      case TransactionStatus.REJECTED:
        result = 'REJECTED';
        break;
      case TransactionStatus.ARCHIVED:
        result = 'ARCHIVED';
        break;
      case TransactionStatus.READY_FOR_REVIEW:
        result = isRejectedInReview.value ? 'REJECTED' : 'IN REVIEW';
        break;
      default:
        result = status;
    }
  }
  return result;
});

const decodedTransaction = computed(() => {
  try {
    return Transaction.fromBytes(hexToUint8Array(props.groupItem.transaction.transactionBytes));
  } catch {
    return null;
  }
});

const transactionType = computed(() => {
  return getDisplayTransactionType(
    decodedTransaction.value ?? { backendType: props.groupItem.transaction.type },
    false,
    true,
  );
});

const transactionSummary = computed(() => {
  if (!decodedTransaction.value) {
    return 'Summary unavailable — see details';
  }
  return formatTransactionSummary(decodedTransaction.value);
});

/* Functions */
const updateSigningStatus = async (): Promise<void> => {
  canSign.value = false;
  isSigner.value = false;
  const tx = props.groupItem.transaction;
  try {
    assertIsLoggedInOrganization(user.selectedOrganization);
    isSigner.value = await isRequiredSigner(
      tx,
      network.mirrorNodeBaseURL,
      appCache,
      user.selectedOrganization,
    );
    canSign.value =
      isSigner.value &&
      (await isSignableTransaction(
        tx,
        network.mirrorNodeBaseURL,
        appCache,
        user.selectedOrganization,
      ));
  } catch {
    canSign.value = false;
  }
};

/* Hooks */
useRevealed(container, () => {
  watch(
    [() => props.groupItem.transaction.status, () => props.groupItem.transaction.transactionBytes],
    updateSigningStatus,
    { immediate: true },
  );
});
</script>

<template>
  <tr ref="container">
    <!-- Column #1 : Transaction ID -->
    <td data-testid="td-group-transaction-id">
      <TransactionId :transaction-id="props.groupItem.transaction.transactionId" wrap />
    </td>
    <!-- Column #2 : Transaction Type -->
    <td>
      <span class="text-bold">{{ transactionType }}</span>
      <span v-if="props.groupItem.transaction.isManual" class="badge bg-info ms-3">Manual</span>
      <CreatorSignaturePill :status="creatorSignatureStatus" class="ms-2" />
      <span
        v-if="
          FEATURE_REVIEWER_ENABLED &&
          props.groupItem.transaction.hasRejection &&
          !isRejectedInReview
        "
        class="badge bg-danger ms-2"
        >Rejected</span
      >
      <div
        v-if="transactionSummary"
        class="text-small mt-1 transfer-summary"
        data-testid="group-transfer-summary"
      >
        {{ transactionSummary }}
      </div>
    </td>
    <!-- Column #3 : Status -->
    <td :data-testid="`td-transaction-node-transaction-status-${props.rowIndex}`">
      <span :class="itemStatusBadgeClass" class="badge text-break">{{ itemStatusLabel }}</span>
    </td>
    <!-- Column #4 : Valid Start -->
    <td data-testid="td-group-valid-start-time">
      <DateTimeString :date="new Date(groupItem.transaction.validStart)" compact wrap />
    </td>
    <!-- Column #5 : Actions -->
    <td class="text-center">
      <div class="d-flex justify-content-center gap-4">
        <SignSingleButton
          v-if="isSigner"
          :disabled="!canSign"
          :refresh-transaction="true"
          :transaction-id="props.groupItem.transactionId"
          @transactionSigned="payload => emit('transactionSigned', payload.transaction)"
        />
        <AppButton
          :data-testid="`button-group-transaction-${props.rowIndex}`"
          color="secondary"
          type="button"
          @click.prevent="
            () =>
              emit(
                'handleDetails',
                props.groupItem.transactionId,
                props.groupItem.transaction.transactionId,
              )
          "
          log-label="view-group-transaction-details"
          :log-metadata="{ rowIndex: props.rowIndex, transactionId: props.groupItem.transactionId }"
          ><span>Details</span>
        </AppButton>
      </div>
    </td>
  </tr>
</template>

<style scoped>
.transfer-summary {
  min-width: 14rem;
  max-width: 24rem;
  white-space: normal;
  overflow-wrap: anywhere;
}
</style>
