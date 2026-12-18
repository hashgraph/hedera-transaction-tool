<script setup lang="ts">
import type { INotificationReceiver, ITransactionFull } from '@shared/interfaces';
import { NotificationType, TransactionStatus } from '@shared/interfaces';

import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { computedAsync } from '@vueuse/core';

import useTransactionAudit from '@renderer/composables/useTransactionAudit.ts';
import useFilterNotifications from '@renderer/composables/useFilterNotifications.ts';
import { getDisplayTransactionType } from '@renderer/utils/sdk/transactions.ts';
import { FreezeTransaction } from '@hiero-ledger/sdk';
import TransactionId from '@renderer/components/ui/TransactionId.vue';
import DateTimeString from '@renderer/components/ui/DateTimeString.vue';
import AppButton from '@renderer/components/ui/AppButton.vue';
import SignSingleButton from '@renderer/pages/Transactions/components/SignSingleButton.vue';
import SignGroupButton from '@renderer/pages/Transactions/components/SignGroupButton.vue';
import {
  getCreatorSignatureStatus,
  getGroupCreatorSignatureStatus,
  getStatusFromCode,
  isLoggedInOrganization,
} from '@renderer/utils';
import CreatorSignaturePill from '@renderer/components/CreatorSignaturePill.vue';
import { getTransactionGroupById } from '@renderer/services/organization';
import useUserStore from '@renderer/stores/storeUser.ts';
import {
  type ITransactionNode,
  TransactionNodeCollection,
} from '@shared/interfaces/ITransactionNode.ts';
import { FEATURE_EXTERNAL_BADGE_ENABLED, FEATURE_REVIEWER_ENABLED } from '@shared/constants';

/* Props */
const props = defineProps<{
  collection: TransactionNodeCollection;
  node: ITransactionNode;
  index: number;
  oldNotifications?: INotificationReceiver[];
  recentlyUpdated?: boolean;
}>();

/* Emits */
const emit = defineEmits<{
  (event: 'transactionSigned', transaction: ITransactionFull): void;
  (event: 'transactionGroupSigned', groupId: number): void;
  (event: 'routeToDetails', node: ITransactionNode): void;
}>();

/* Stores */
const user = useUserStore();

/* State */
const descriptionRef = ref<HTMLElement | null>(null);
const isTruncated = ref(false);
const isExternal = ref(false);
let resizeObserver: ResizeObserver | null = null;

/* Composables */
const transactionId = computed(() => props.node.transactionId ?? null);
const transactionAudit = useTransactionAudit(transactionId);

/* Computed */
const freezeType = computedAsync(async () => {
  if (props.node.transactionType !== 'FREEZE') return null;

  const sdkTx = await transactionAudit.sdkTransaction.value;

  if (sdkTx instanceof FreezeTransaction && sdkTx.freezeType) {
    return sdkTx.freezeType;
  }
  return null;
}, null);

const creatorSignatureStatus = computedAsync(async () => {
  if (
    props.collection !== TransactionNodeCollection.READY_TO_SIGN ||
    !isLoggedInOrganization(user.selectedOrganization)
  ) {
    return 'verified' as const;
  }
  const ownKeys = user.selectedOrganization.userKeys;
  if (props.node.groupId) {
    try {
      const group = await getTransactionGroupById(
        user.selectedOrganization.serverUrl,
        props.node.groupId,
      );
      return getGroupCreatorSignatureStatus(group, ownKeys);
    } catch {
      return 'verified' as const;
    }
  }
  const tx = await transactionAudit.transaction.value;
  if (tx === null || tx instanceof Error) return 'verified' as const;
  return getCreatorSignatureStatus(tx, ownKeys);
}, 'verified' as const);

// Row badge types. Unlike TransactionNodeTable's mark-as-read map, this includes
// TRANSACTION_INDICATOR_REJECTED, which is only cleared when the transaction is opened.
const filteringNotificationTypes = computed(() => {
  switch (props.collection) {
    case TransactionNodeCollection.READY_FOR_REVIEW:
      return [
        NotificationType.TRANSACTION_INDICATOR_REVIEW,
        NotificationType.TRANSACTION_INDICATOR_REJECTED,
      ];
    case TransactionNodeCollection.READY_TO_SIGN:
      return [NotificationType.TRANSACTION_INDICATOR_SIGN];
    case TransactionNodeCollection.READY_FOR_EXECUTION:
      return [NotificationType.TRANSACTION_INDICATOR_EXECUTABLE];
    case TransactionNodeCollection.HISTORY:
      return [
        NotificationType.TRANSACTION_INDICATOR_EXECUTED,
        NotificationType.TRANSACTION_INDICATOR_EXPIRED,
        NotificationType.TRANSACTION_INDICATOR_ARCHIVED,
        NotificationType.TRANSACTION_INDICATOR_CANCELLED,
        NotificationType.TRANSACTION_INDICATOR_FAILED,
      ];
    case TransactionNodeCollection.IN_PROGRESS:
      return [NotificationType.TRANSACTION_INDICATOR_REJECTED];
    default:
      return [];
  }
});

const notificationMonitor = useFilterNotifications(
  computed(() => props.node),
  filteringNotificationTypes,
);

const hasOldNotifications = computed(() => {
  if (!props.oldNotifications || props.oldNotifications.length === 0) {
    return false;
  }

  const notificationTypes = filteringNotificationTypes.value;

  if (notificationTypes.length === 0) {
    return false;
  }

  // Check if any old notifications match this node
  return props.oldNotifications.some(n => {
    const matchesType = notificationTypes.includes(n.notification.type);

    const hasEntityIds =
      n.notification.entityId !== undefined && props.node.transactionId !== undefined;
    const matchesEntity = hasEntityIds && n.notification.entityId === props.node.transactionId;

    const notificationGroupId = n.notification.additionalData?.groupId;
    const hasGroupIds = notificationGroupId !== undefined && props.node.groupId !== undefined;
    const matchesGroup = hasGroupIds && notificationGroupId === props.node.groupId;

    return matchesType && (matchesEntity || matchesGroup);
  });
});

const hasNotifications = computed(() => {
  return notificationMonitor.filteredNotificationIds.value.length > 0 || hasOldNotifications.value;
});

const transactionType = computed(() => {
  let result: string;
  if (props.node.transactionType) {
    result = getDisplayTransactionType(
      { backendType: props.node.transactionType, freezeType: freezeType.value },
      false,
      true,
    );
  } else if (props.node.groupItemCount) {
    const groupItemCount = props.node.groupItemCount;
    const groupCollectedCount = props.node.groupCollectedCount ?? groupItemCount;
    if (groupItemCount !== groupCollectedCount) {
      result = 'Group (' + groupCollectedCount + ' of ' + groupItemCount + ')';
    } else {
      result = 'Group (' + props.node.groupItemCount + ')';
    }
  } else {
    result = '?';
  }
  return result;
});

const validStartDate = computed(() => {
  return new Date(props.node.validStart);
});

const executedAtDate = computed(() => {
  return props.node.executedAt ? new Date(props.node.executedAt) : undefined;
});

const status = computed(() => {
  let result: string | undefined;
  if (props.node.statusCode) {
    // Transaction has been executed
    result = getStatusFromCode(props.node.statusCode) ?? undefined;
  } else if (props.node.status) {
    result = props.node.status;
  } else {
    result = undefined;
  }
  return result;
});

const isDangerStatus = computed(() => {
  let result: boolean;
  if (props.node.statusCode) {
    result = ![0, 22, 104].includes(props.node.statusCode);
  } else if (props.node.status) {
    result = props.node.status !== TransactionStatus.ARCHIVED;
  } else {
    result = false;
  }
  return result;
});

/* Handlers */
const handleDetails = async () => {
  emit('routeToDetails', props.node);
};

/* Functions */
function checkTruncation() {
  if (!descriptionRef.value) {
    return;
  }
  const isNowTruncated = descriptionRef.value.scrollHeight > descriptionRef.value.clientHeight;
  isTruncated.value = isNowTruncated;
}

/* Hooks */
onMounted(() => {
  nextTick(() => {
    if (descriptionRef.value) {
      checkTruncation();
      resizeObserver = new ResizeObserver(checkTruncation);
      resizeObserver.observe(descriptionRef.value);
    }
  });
});

onUnmounted(() => {
  if (resizeObserver) {
    resizeObserver.disconnect();
  }
});

/* Watchers */
watch(
  () => props.node.description,
  () => {
    nextTick(() => checkTruncation());
  },
);

// Fetch external status for the transaction (admin only)
watch(
  () => props.node.transactionId,
  async transactionId => {
    if (
      !transactionId ||
      !isLoggedInOrganization(user.selectedOrganization) ||
      !user.selectedOrganization.admin
    ) {
      isExternal.value = false;
      return;
    }

    const externalSignerKeys = await transactionAudit.externalSignerKeys.value;
    isExternal.value = FEATURE_EXTERNAL_BADGE_ENABLED && externalSignerKeys.size > 0;
  },
  { immediate: true },
);
</script>

<template>
  <tr :class="{ highlight: hasNotifications, 'recently-updated': recentlyUpdated }">
    <!-- Column #1 : Transaction Id -->
    <td :data-testid="`td-transaction-node-transaction-id-${index}`">
      <TransactionId
        v-if="props.node.sdkTransactionId"
        :transaction-id="props.node.sdkTransactionId"
        wrap
      />
      <i v-else class="bi bi-stack" />
    </td>

    <!-- Column #2 : Transaction Type / Group -->
    <td :data-testid="`td-transaction-node-transaction-type-${index}`" class="text-bold">
      {{ transactionType }}
      <span v-if="props.node.isManual" class="badge bg-info ms-3">Manual</span>
      <span v-if="isExternal" class="badge bg-info ms-2">External</span>
      <CreatorSignaturePill
        :status="creatorSignatureStatus"
        :group="Boolean(props.node.groupId)"
        class="ms-2"
        :data-testid="`span-transaction-node-creator-signature-${index}`"
      />
      <span
        v-if="
          FEATURE_REVIEWER_ENABLED &&
          props.collection === TransactionNodeCollection.READY_TO_SIGN &&
          props.node.status === TransactionStatus.READY_FOR_REVIEW
        "
        class="badge bg-warning ms-2"
        >Pending Review</span
      >
      <span v-if="FEATURE_REVIEWER_ENABLED && props.node.hasRejection" class="badge bg-danger ms-2"
        >Rejected</span
      >
    </td>

    <!-- Column #3 : Description -->
    <td>
      <span
        ref="descriptionRef"
        class="text-wrap-two-line-ellipsis"
        :data-bs-toggle="isTruncated ? 'tooltip' : ''"
        data-bs-custom-class="wide-tooltip"
        data-bs-trigger="hover"
        data-bs-placement="top"
        :data-bs-title="isTruncated ? props.node.description : ''"
      >
        {{ props.node.description }}
      </span>
    </td>

    <template v-if="props.collection === TransactionNodeCollection.HISTORY">
      <!-- Column #4 : Status -->
      <td :data-testid="`td-transaction-node-transaction-status-${index}`">
        <span
          v-if="status"
          class="badge bg-success text-break"
          :class="{
            'bg-danger': isDangerStatus,
          }"
          >{{ status }}</span
        >
      </td>

      <!-- Column #5 : Executed At-->
      <td :data-testid="`td-transaction-node-transaction-executed-at-${index}`">
        <span class="text-small text-secondary">
          <DateTimeString v-if="executedAtDate" :date="executedAtDate" compact wrap />
          <span v-else>N/A</span>
        </span>
      </td>
    </template>
    <template v-else>
      <!-- Column #4 : Valid Start -->
      <td :data-testid="`td-transaction-node-valid-start-${index}`">
        <DateTimeString :date="validStartDate" compact wrap />
      </td>
    </template>

    <!-- Column #5 : Actions -->
    <td class="text-center">
      <div class="d-flex justify-content-center gap-4">
        <template v-if="props.collection === TransactionNodeCollection.READY_TO_SIGN">
          <SignSingleButton
            v-if="props.node.transactionId"
            :data-testid="`button-transaction-node-sign-${index}`"
            :transactionId="props.node.transactionId"
            @transactionSigned="payload => emit('transactionSigned', payload.transaction)"
          />
          <SignGroupButton
            v-if="props.node.groupId"
            :data-testid="`button-transaction-node-sign-${index}`"
            :group-id="props.node.groupId"
            @transactionGroupSigned="payload => emit('transactionGroupSigned', payload.groupId)"
          />
        </template>
        <AppButton
          :data-testid="`button-transaction-node-details-${index}`"
          color="secondary"
          type="button"
          @click="handleDetails"
        >
          Details
        </AppButton>
      </div>
    </td>
  </tr>
</template>

<style scoped>
.recently-updated :deep(td) {
  animation: flash-update 3s ease-out;
}
@keyframes flash-update {
  0%,
  25% {
    background-color: rgba(var(--bs-info-rgb), 0.45);
  }
  100% {
    background-color: transparent;
  }
}
</style>
