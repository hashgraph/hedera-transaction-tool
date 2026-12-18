<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ToastManager } from '@renderer/utils/ToastManager';

import {
  type ITransactionNode,
  TransactionNodeCollection,
} from '@shared/interfaces/ITransactionNode.ts';

import { BackEndTransactionType, NotificationType, TransactionStatus } from '@shared/interfaces';

import useUserStore from '@renderer/stores/storeUser.ts';
import useNetworkStore from '@renderer/stores/storeNetwork.ts';

import useMarkNotifications from '@renderer/composables/useMarkNotifications';
import useWebsocketSubscription from '@renderer/composables/useWebsocketSubscription';
import useNextTransactionV2, {
  type TransactionNodeId,
} from '@renderer/stores/storeNextTransactionV2.ts';

import AppLoader from '@renderer/components/ui/AppLoader.vue';
import EmptyTransactions from '@renderer/components/EmptyTransactions.vue';
import TransactionNodeHead, {
  type ITransactionNodeSort,
} from '@renderer/pages/Transactions/components/TransactionNodeHead.vue';
import TransactionNodeRow from '@renderer/pages/Transactions/components/TransactionNodeRow.vue';
import AppPager from '@renderer/components/ui/AppPager.vue';
import { getTransactionNodes } from '@renderer/services/organization/transactionNode.ts';
import { createLogger, isLoggedInOrganization } from '@renderer/utils';
import {
  sortFieldFromUrl,
  sortFieldToUrl,
  sortTransactionNodes,
  TRANSACTION_NODE_SORT_URL_VALUES,
  TransactionNodeSortField,
} from '@renderer/utils/sortTransactionNodes.ts';
import TransactionsFilterV2 from '@renderer/components/Filter/v2/TransactionsFilterV2.vue';
import PendingReviewFieldV2, {
  type PendingReviewFilterItem,
} from '@renderer/components/Filter/v2/PendingReviewFieldV2.vue';
import {
  FEATURE_REVIEWER_ENABLED,
  TRANSACTION_ACTION,
  TRANSACTION_EVENT_TYPE,
} from '@shared/constants';
import { parseTransactionActionPayload } from '@renderer/utils/parseTransactionActionPayload';
import { useTransactionLiveHighlight } from '@renderer/composables/useTransactionLiveHighlight';
import { useRouter } from 'vue-router';
import useStoredTablePreferences from '@renderer/composables/useStoredTablePreferences';
import useTableQueryState from '@renderer/composables/useTableQueryState.ts';
import { AppCache } from '@renderer/caches/AppCache.ts';

// Types cleared when the user views this tab. Deliberately omits TRANSACTION_INDICATOR_REJECTED:
// a rejection is cleared when the transaction is opened (TransactionDetails), not on tab view.
// TransactionNodeRow's filteringNotificationTypes includes it so rows still show the badge.
const NOTIFICATION_TYPES_BY_COLLECTION: Record<TransactionNodeCollection, NotificationType[]> = {
  [TransactionNodeCollection.READY_FOR_REVIEW]: [NotificationType.TRANSACTION_INDICATOR_REVIEW],
  [TransactionNodeCollection.READY_TO_SIGN]: [],
  [TransactionNodeCollection.IN_PROGRESS]: [],
  [TransactionNodeCollection.READY_FOR_EXECUTION]: [
    NotificationType.TRANSACTION_INDICATOR_EXECUTABLE,
  ],

  [TransactionNodeCollection.HISTORY]: [
    NotificationType.TRANSACTION_INDICATOR_EXECUTED,
    NotificationType.TRANSACTION_INDICATOR_EXPIRED,
    NotificationType.TRANSACTION_INDICATOR_ARCHIVED,
    NotificationType.TRANSACTION_INDICATOR_CANCELLED,
    NotificationType.TRANSACTION_INDICATOR_FAILED,
  ],
};

/* Props */
const props = defineProps<{
  collection: TransactionNodeCollection;
}>();

/* Emits */
const emit = defineEmits<{
  (event: 'nodesFetched', value: ITransactionNode[]): void;
}>();

/* Injected */
const transactionCache = AppCache.inject().backendTransaction;

/* Stores */
const user = useUserStore();
const network = useNetworkStore();
const nextTransaction = useNextTransactionV2();

/* Composables */
const router = useRouter();
const toastManager = ToastManager.inject();
const logger = createLogger('renderer.transactions.nodeTable');
const { recentlyUpdatedTxIds, recentlyUpdatedGroupIds, highlightAndFetch } =
  useTransactionLiveHighlight();

useWebsocketSubscription(TRANSACTION_ACTION, async (payload?: unknown) => {
  const parsed = parseTransactionActionPayload(payload);
  if (!parsed) {
    await fetchNodesOnNotif();
    return;
  }

  const silentFetch = () => fetchNodesOnNotif({ silent: true });

  // Status updates can move items between collections — always refetch
  if (parsed.eventType === TRANSACTION_EVENT_TYPE.STATUS_UPDATE) {
    await highlightAndFetch(parsed.transactionIds, parsed.groupIds, silentFetch);
    return;
  }

  // For non-status updates, only refetch if current items are affected
  const txIds = new Set(parsed.transactionIds);
  const grpIds = new Set(parsed.groupIds);
  const hasMatch = nodes.value.some(
    n => (n.transactionId && txIds.has(n.transactionId)) || (n.groupId && grpIds.has(n.groupId)),
  );
  if (hasMatch) {
    await highlightAndFetch(parsed.transactionIds, parsed.groupIds, silentFetch);
    return;
  }

  // Edge case: during initial load, nodes are still empty while isLoading is true.
  if (isLoading.value && nodes.value.length === 0) {
    await silentFetch();
  }
});
/* Use mark notifications with computed types */
const { oldNotifications } = useMarkNotifications(
  NOTIFICATION_TYPES_BY_COLLECTION[props.collection] ?? [],
);

const stored = useStoredTablePreferences(props.collection);
const defaults = stored.loadSort(sortFieldFromUrl, initialSort());
const {
  page: currentPage,
  pageSize,
  sortField: urlSortField,
  sortDirection: urlSortDirection,
  syncToUrl,
} = useTableQueryState(
  TRANSACTION_NODE_SORT_URL_VALUES,
  sortFieldToUrl(defaults.field),
  defaults.direction,
);

/* State */
const nodes = ref<ITransactionNode[]>([]);
const isLoading = ref(true);
const sort = ref<ITransactionNodeSort>({
  field: sortFieldFromUrl(urlSortField.value) ?? defaults.field,
  direction: urlSortDirection.value,
});
const statusFilter = ref<TransactionStatus[]>(
  stored.loadList('status-filter', Object.values(TransactionStatus)),
);
const transactionTypeFilter = ref<BackEndTransactionType[]>(
  stored.loadList('type-filter', Object.values(BackEndTransactionType)),
);
const pendingReviewFilter = ref<PendingReviewFilterItem[]>(
  stored.loadList('pending-review-filter', ['PENDING_REVIEW']),
);

/* Computed */
// Ready-to-Sign always receives READY_FOR_REVIEW transactions from the back-end (see
// transaction-node-collections.constants.ts) so signers never have to leave the tab to find
// what they can sign — but they're hidden here by default until the signer opts in.
const visibleNodes = computed(() => {
  if (props.collection !== TransactionNodeCollection.READY_TO_SIGN) {
    return nodes.value;
  }
  if (pendingReviewFilter.value.includes('PENDING_REVIEW')) {
    return nodes.value;
  }
  return nodes.value.filter(n => n.status !== TransactionStatus.READY_FOR_REVIEW);
});

const pageItems = computed(() => {
  const startIndex = (currentPage.value - 1) * pageSize.value;
  const endIndex = startIndex + pageSize.value;
  return visibleNodes.value.slice(startIndex, endIndex);
});

const loadErrorMessage = computed(() => {
  let result: string;
  switch (props.collection) {
    case TransactionNodeCollection.HISTORY:
      result = 'Failed to load transactions and groups in History';
      break;
    case TransactionNodeCollection.IN_PROGRESS:
      result = 'Failed to load transactions and groups in progress';
      break;
    case TransactionNodeCollection.READY_TO_SIGN:
      result = 'Failed to load transactions and groups ready to sign';
      break;
    case TransactionNodeCollection.READY_FOR_EXECUTION:
      result = 'Failed to load transactions and groups ready for execution';
      break;
    case TransactionNodeCollection.READY_FOR_REVIEW:
      result = 'Failed to load transactions and groups for review';
      break;
  }
  return result;
});

/* Handlers */
const routeToDetails = async (node: ITransactionNode) => {
  const nodeIds: TransactionNodeId[] = [];
  for (const n of visibleNodes.value) {
    if (n.transactionId) {
      nodeIds.push({ transactionId: n.transactionId, sdkTransactionId: n.sdkTransactionId });
    } else if (n.groupId) {
      nodeIds.push({ groupId: n.groupId });
    } else {
      logger.warn('Malformed transaction node encountered while routing', {
        hasGroupId: 'groupId' in n && !!n.groupId,
        hasTransactionId: 'transactionId' in n && !!n.transactionId,
      });
    }
  }
  if (node.transactionId) {
    await nextTransaction.routeDown(
      { transactionId: node.transactionId, sdkTransactionId: node.sdkTransactionId },
      nodeIds,
      router,
      props.collection,
      true,
    );
  } else if (node.groupId) {
    await nextTransaction.routeDown(
      { groupId: node.groupId },
      nodeIds,
      router,
      props.collection,
      true,
    );
  } else {
    logger.warn('Malformed transaction node selected for routing');
  }
};

/* Functions */
function initialSort() {
  let result: ITransactionNodeSort;
  switch (props.collection) {
    case TransactionNodeCollection.READY_FOR_REVIEW:
    case TransactionNodeCollection.READY_TO_SIGN:
    case TransactionNodeCollection.READY_FOR_EXECUTION:
    case TransactionNodeCollection.IN_PROGRESS:
      result = {
        field: TransactionNodeSortField.VALID_START_DATE,
        direction: 'asc',
      };
      break;
    case TransactionNodeCollection.HISTORY:
      result = {
        field: TransactionNodeSortField.CREATED_AT_DATE,
        direction: 'desc',
      };
      break;
  }
  return result;
}

async function fetchNodes(options?: { silent?: boolean }): Promise<void> {
  if (isLoggedInOrganization(user.selectedOrganization)) {
    if (!options?.silent) isLoading.value = true;
    try {
      nodes.value = await getTransactionNodes(
        user.selectedOrganization.serverUrl,
        props.collection,
        network.network,
        statusFilter.value,
        transactionTypeFilter.value,
      );
      sortNodes();
      clampPage();
    } catch (error) {
      toastManager.error(error instanceof Error ? error.message : loadErrorMessage.value);
    } finally {
      isLoading.value = false;
    }
  } else {
    nodes.value = [];
  }
  emit('nodesFetched', nodes.value);
}

function sortNodes(): void {
  sortTransactionNodes(nodes.value, sort.value.field);
  if (sort.value.direction === 'desc') {
    nodes.value.reverse();
  }
}

function clampPage(): void {
  const totalPages = Math.max(1, Math.ceil(visibleNodes.value.length / pageSize.value));
  if (currentPage.value > totalPages) {
    currentPage.value = totalPages;
  }
}

async function fetchNodesOnNotif(options?: { silent?: boolean }): Promise<void> {
  // 1) Before calling fetchNodes(), we clear transaction cache
  if (isLoggedInOrganization(user.selectedOrganization)) {
    const serverUrl = user.selectedOrganization.serverUrl;
    for (const node of nodes.value) {
      if (node.transactionId) {
        transactionCache.forget(node.transactionId, serverUrl);
      }
    }
  }
  // 2) Now fetch group
  await fetchNodes(options);
}

/* Watchers */
// Picks up sort changes that came from outside the table (e.g. navigating here via a
// notification resets the URL's sort to the default); currentPage/pageSize don't need an
// equivalent since they're the same refs useTableQueryState already resyncs in place.
watch([urlSortField, urlSortDirection], ([field, direction]) => {
  sort.value = { field: sortFieldFromUrl(field) ?? defaults.field, direction };
});

watch(sort, () => {
  stored.save('sort', { field: sortFieldToUrl(sort.value.field), direction: sort.value.direction });
  currentPage.value = 1;
  sortNodes();
});

watch([currentPage, pageSize], () => {
  syncToUrl(
    currentPage.value,
    sortFieldToUrl(sort.value.field),
    sort.value.direction,
    pageSize.value,
  );
});

watch(
  [statusFilter, transactionTypeFilter],
  () => {
    stored.save('status-filter', statusFilter.value);
    stored.save('type-filter', transactionTypeFilter.value);
    currentPage.value = 1;
    fetchNodes();
  },
  { deep: true },
);

// Client-side only — the back-end already sent every row this signer is eligible for, so
// toggling this filter just changes what's shown, no refetch needed.
watch(
  pendingReviewFilter,
  () => {
    stored.save('pending-review-filter', pendingReviewFilter.value);
    currentPage.value = 1;
    clampPage();
  },
  { deep: true },
);

/* Hooks */
onMounted(fetchNodes);
</script>

<template>
  <div class="fill-remaining overflow-x-auto">
    <div v-if="props.collection === TransactionNodeCollection.HISTORY" class="mt-3 mb-3">
      <TransactionsFilterV2
        v-model:status-filter="statusFilter"
        v-model:transaction-type-filter="transactionTypeFilter"
      />
    </div>
    <div
      v-if="
        props.collection === TransactionNodeCollection.READY_TO_SIGN && FEATURE_REVIEWER_ENABLED
      "
      class="mt-3 mb-3"
    >
      <PendingReviewFieldV2 v-model:pending-review-filter="pendingReviewFilter" />
    </div>
    <template v-if="isLoading">
      <AppLoader class="h-100" />
    </template>
    <template v-else>
      <template v-if="visibleNodes.length > 0">
        <table class="table-custom">
          <thead>
            <TransactionNodeHead v-model:sort="sort" :collection="props.collection" />
          </thead>
          <tbody>
            <template v-for="(node, index) of pageItems" :key="index">
              <TransactionNodeRow
                :collection="props.collection"
                :node="node"
                :index="index"
                :old-notifications="oldNotifications"
                :recently-updated="
                  (node.transactionId != null && recentlyUpdatedTxIds.has(node.transactionId)) ||
                  (node.groupId != null && recentlyUpdatedGroupIds.has(node.groupId))
                "
                @route-to-details="routeToDetails"
                @transaction-signed="() => fetchNodes()"
                @transaction-group-signed="() => fetchNodes()"
              />
            </template>
          </tbody>
          <tfoot class="d-table-caption">
            <tr class="d-inline">
              <AppPager
                v-model:current-page="currentPage"
                v-model:per-page="pageSize"
                :total-items="visibleNodes.length"
              />
            </tr>
          </tfoot>
        </table>
      </template>
      <template v-else>
        <div class="flex-column-100 flex-centered">
          <EmptyTransactions mode="transactions-tab" />
        </div>
      </template>
    </template>
  </div>
</template>
