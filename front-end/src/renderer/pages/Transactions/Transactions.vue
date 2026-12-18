<script setup lang="ts">
import type { TabItem } from '@renderer/components/ui/AppTabs.vue';
import AppTabs from '@renderer/components/ui/AppTabs.vue';

import { computed, onBeforeMount, ref, watch } from 'vue';

import {
  type ISignatureImport,
  NotificationType,
  SignerTool,
  type V1ImportFilterResult,
} from '@shared/interfaces';
import {
  draftsTitle,
  FEATURE_REVIEWER_ENABLED,
  historyTitle,
  inProgressTitle,
  readyForExecutionTitle,
  readyForReviewTitle,
  readyToSignTitle,
} from '@shared/constants';

import useUserStore from '@renderer/stores/storeUser';
import useNetworkStore from '@renderer/stores/storeNetwork';
import useNotificationsStore from '@renderer/stores/storeNotifications';

import { useRouter } from 'vue-router';
import useSetDynamicLayout, { LOGGED_IN_LAYOUT } from '@renderer/composables/useSetDynamicLayout';

import {
  assertIsLoggedInOrganization,
  hexToUint8Array,
  isLoggedInOrganization,
  isOrganizationActive,
} from '@renderer/utils';
import AppButton from '@renderer/components/ui/AppButton.vue';
import TransactionSelectionModal from '@renderer/components/TransactionSelectionModal.vue';
import Drafts from './components/Drafts.vue';
import useLoader from '@renderer/composables/useLoader';
import {
  type ITransactionNode,
  TransactionNodeCollection,
} from '@shared/interfaces/ITransactionNode.ts';
import TransactionNodeTable from '@renderer/pages/Transactions/components/TransactionNodeTable.vue';
import History from '@renderer/pages/Transactions/components/History.vue';
import { getTransactionNodes } from '@renderer/services/organization/transactionNode.ts';
import AppDropDown from '@renderer/components/ui/AppDropDown.vue';
import SignTransactionFileModal from '@renderer/components/ExternalSigning/SignTransactionFileModal.vue';
import ExportTransactionsModal from '@renderer/components/ExternalSigning/ExportTransactionsModal.vue';
import { ToastManager } from '@renderer/utils/ToastManager';
import { importTransactionFile } from '@renderer/services/transactionFileService.ts';
import { SignatureMap, Transaction } from '@hiero-ledger/sdk';
import { importSignatures } from '@renderer/services/organization';
import TransactionImportModal from '@renderer/components/TransactionImportModal.vue';
import { AppCache } from '@renderer/caches/AppCache.ts';

/* Injected */
const toastManager = ToastManager.inject();
const transactionCache = AppCache.inject().backendTransaction;

/* Stores */
const user = useUserStore();
const network = useNetworkStore();
const notifications = useNotificationsStore();

/* Composables */
const router = useRouter();
const withLoader = useLoader();
useSetDynamicLayout(LOGGED_IN_LAYOUT);

/* State */
// The Ready for Review tab itself is not gated by FEATURE_REVIEWER_ENABLED — it's already
// visible, and hiding/showing it based on the flag would orphan a bookmarked or
// history-restored `?tab=Ready for Review` URL once the flag changes. Review-specific
// behavior (primary-tab auto-selection, badges, etc.) still checks the flag independently.
const organizationTabs: TabItem[] = [
  { title: draftsTitle },
  { title: readyForReviewTitle },
  { title: readyToSignTitle },
  { title: inProgressTitle },
  { title: readyForExecutionTitle },
  { title: historyTitle },
];
const sharedTabs: TabItem[] = [{ title: draftsTitle }, { title: historyTitle }];
const notificationsKey = ref(user.selectedOrganization?.serverUrl || '');

const isExportModalShown = ref(false);
const isTransactionSelectionModalShown = ref(false);
const isSignTransactionFileModalShown = ref(false);

const collectionNodes = ref<ITransactionNode[]>([]);
const suggestedSignedFileName = ref<string | null>(null);
const fileContentToSign = ref<import('@shared/interfaces').TransactionFile | null>(null);

const emptyFilterResult: V1ImportFilterResult = { candidates: [], ignoredPaths: [] };
const filterResult = ref<V1ImportFilterResult>(emptyFilterResult);
const isImportModalVisible = ref(false);

/* Computed */
const dropDownMenuItems = computed(() => {
  let result: { label: string; value: string }[];
  if (isLoggedInOrganization(user.selectedOrganization)) {
    result = [
      // { label: 'Export', value: 'export' },
      { label: 'Sign Transactions from File', value: 'signTransactionFile' },
      { label: 'Import Signatures from File', value: 'importSignaturesFromFile' },
    ];
  } else {
    result = [{ label: 'Sign Transactions from File', value: 'signTransactionFile' }];
  }
  return result;
});

const networkFilteredNotifications = computed(() => {
  return (
    notifications.notifications[notificationsKey.value]?.filter(
      n => n.notification.additionalData?.network === network.network,
    ) || []
  );
});

const activeTabs = computed(() => {
  let rawTabItems: TabItem[];
  if (isOrganizationActive(user.selectedOrganization)) {
    rawTabItems = [...organizationTabs];
  } else {
    rawTabItems = [...sharedTabs];
  }

  // A rejected transaction stays in review, so it sits under Ready for Review for a reviewer who
  // still has a review to do and under In Progress for everyone else
  const rejectedNotifications =
    networkFilteredNotifications.value?.filter(
      nr => nr.notification.type === NotificationType.TRANSACTION_INDICATOR_REJECTED,
    ) || [];
  const rejectedPendingReview = rejectedNotifications.filter(
    nr => nr.notification.additionalData?.reviewPending === true,
  );
  const rejectedInProgress = rejectedNotifications.filter(
    nr => nr.notification.additionalData?.reviewPending !== true,
  );

  const readyForReviewNotifications = [
    ...(networkFilteredNotifications.value?.filter(
      nr => nr.notification.type === NotificationType.TRANSACTION_INDICATOR_REVIEW,
    ) || []),
    ...rejectedPendingReview,
  ];

  const readyToSignNotifications =
    networkFilteredNotifications.value?.filter(
      nr => nr.notification.type === NotificationType.TRANSACTION_INDICATOR_SIGN,
    ) || [];

  const readyForExecutionNotifications =
    networkFilteredNotifications.value?.filter(
      nr => nr.notification.type === NotificationType.TRANSACTION_INDICATOR_EXECUTABLE,
    ) || [];

  const historyNotifications =
    networkFilteredNotifications.value?.filter(
      nr =>
        nr.notification.type === NotificationType.TRANSACTION_INDICATOR_EXECUTED ||
        nr.notification.type === NotificationType.TRANSACTION_INDICATOR_EXPIRED ||
        nr.notification.type === NotificationType.TRANSACTION_INDICATOR_ARCHIVED ||
        nr.notification.type === NotificationType.TRANSACTION_INDICATOR_CANCELLED ||
        nr.notification.type === NotificationType.TRANSACTION_INDICATOR_FAILED,
    ) || [];

  rawTabItems.forEach(tab => {
    switch (tab.title) {
      case readyForReviewTitle:
        tab.notifications = readyForReviewNotifications.length || undefined;
        break;
      case inProgressTitle:
        tab.notifications = rejectedInProgress.length || undefined;
        break;
      case readyToSignTitle:
        tab.notifications = readyToSignNotifications.length || undefined;
        break;
      case readyForExecutionTitle:
        tab.notifications = readyForExecutionNotifications.length || undefined;
        break;
      case historyTitle:
        tab.notifications = historyNotifications.length || undefined;
        break;
    }
  });

  return rawTabItems;
});

const selectedTabTitle = computed(() => {
  const tabParam = router.currentRoute.value.query.tab;
  return typeof tabParam == 'string' ? tabParam : null;
});

const selectedTabIndex = computed(() => {
  const result = activeTabs.value.findIndex(tabItem => tabItem.title === selectedTabTitle.value);
  return result != -1 ? result : null;
});

/* Handlers */
async function handleTransactionFileAction(action: string) {
  switch (action) {
    case 'export':
      isExportModalShown.value = true;
      break;
    case 'signTransactionFile':
      {
        const selection = await importTransactionFile(true);
        if (selection?.kind === 'tx2') {
          suggestedSignedFileName.value = suggestSignedFileName(selection.fileName);
          fileContentToSign.value = selection.fileContent;
          isSignTransactionFileModalShown.value = true;
        }
      }
      break;
    case 'importSignaturesFromFile':
      {
        const selection = await importTransactionFile();
        if (selection?.kind === 'tx2') {
          await importSignaturesFromV2File(selection.fileContent);
        } else if (selection?.kind === 'zip') {
          filterResult.value = selection.importResult;
          isImportModalVisible.value = true;
        }
      }
      break;
  }
}

/* Functions */

/**
 * Suggests a signed file name based on the initial file name (assumes extension always present)
 *  - example.tx2 → example-signed.tx2
 *  - example-signed.tx2 → example-signed2.tx2
 *  - example-signed2   .tx2 → example-signed3.tx2
 */
function suggestSignedFileName(initialName: string): string {
  const extensionIndex = initialName.lastIndexOf('.');
  const name = initialName.slice(0, extensionIndex).trimEnd();
  const extension = initialName.slice(extensionIndex);
  const signedIndex = name.lastIndexOf('-signed');
  if (signedIndex !== -1) {
    const suffix = name.slice(signedIndex + '-signed'.length);
    const isNumberedSuffix = [...suffix].every(character => character >= '0' && character <= '9');
    if (isNumberedSuffix) {
      const nextNumber = Number(suffix || 1) + 1;
      return `${name.slice(0, signedIndex)}-signed${nextNumber}${extension}`;
    }
  }
  return `${name}-signed${extension}`;
}

async function importSignaturesFromV2File(transactionFile: import('@shared/interfaces').TransactionFile) {
  assertIsLoggedInOrganization(user.selectedOrganization);
  const serverUrl = user.selectedOrganization.serverUrl;

  const importInputs: ISignatureImport[] = [];
  const unknownTransactionIds = [];

  for (const item of transactionFile.items) {
    const transactionBytes = hexToUint8Array(item.transactionBytes);
    const sdkTransaction = Transaction.fromBytes(transactionBytes);

    const map = SignatureMap._fromTransaction(sdkTransaction);

    const transactionId = sdkTransaction.transactionId;
    try {
      const transaction = await transactionCache.fetchBySdkId(transactionId!.toString(), serverUrl);
      importInputs.push({
        id: transaction.id,
        signatureMap: map,
        tool: SignerTool.V2,
      });
    } catch {
      unknownTransactionIds.push(transactionId!.toString());
    }
  }

  if (unknownTransactionIds.length > 1) {
    toastManager.error(
      `Import failed: there are ${unknownTransactionIds.length} unknown transactions in this file`,
    );
  } else if (unknownTransactionIds.length === 1) {
    toastManager.error('Import failed: there is 1 unknown transaction in this file');
  } else {
    const importResults = await importSignatures(user.selectedOrganization, importInputs);
    let failedImportCount = 0;
    let successfulImportCount = 0;
    for (const result of importResults) {
      if (result.error) {
        failedImportCount++;
      } else {
        successfulImportCount++;
      }
    }
    if (failedImportCount > 0) {
      toastManager.error(
        `Failed to import signatures for ${failedImportCount} transaction${failedImportCount > 1 ? 's' : ''}`,
      );
    } else {
      toastManager.success(
        `Successfully imported signatures for ${successfulImportCount} transaction${successfulImportCount > 1 ? 's' : ''}`,
      );
    }
  }

  for (const i of importInputs) {
    // We forget cached data for transaction i.id
    transactionCache.forget(i.id, serverUrl);
  }
}

async function setQueryTabAndRemount(title: string) {
  const query = router.currentRoute.value.query;
  if (query.tab === title) return;
  await router.replace({ query: { tab: title } });
  // Triggers unmount() + remount()
}

async function findPrimaryTabTitle(): Promise<string> {
  /*
     Primary tab is the one that is displayed when:
     - after application startup
     - after user selected another organization

      Organization | Primary tab
     --------------|-------------------------------------------------------------------
      Personal     | 'History'
     --------------|-------------------------------------------------------------------
      Org          | if some transactions are available for approval
                   |        'Ready for Review'
                   | else
                   |        'Ready to Sign'
     --------------|-------------------------------------------------------------------
   */

  if (!isLoggedInOrganization(user.selectedOrganization)) return historyTitle;
  if (user.selectedOrganization.isPasswordTemporary) return historyTitle;
  if (!FEATURE_REVIEWER_ENABLED) return readyToSignTitle;

  const nodes = await getTransactionNodes(
    user.selectedOrganization.serverUrl,
    TransactionNodeCollection.READY_FOR_REVIEW,
    network.network,
    [],
    [],
  );

  return nodes.length > 0 ? readyForReviewTitle : readyToSignTitle;
}

async function handleTabSelection(newSelectedTabIndex: number) {
  if (newSelectedTabIndex != selectedTabIndex.value) {
    await setQueryTabAndRemount(activeTabs.value[newSelectedTabIndex].title);
  }
}

async function organizationDidChange() {
  await withLoader(async () => {
    const newPrimaryTabTitle = await findPrimaryTabTitle();
    if (newPrimaryTabTitle !== selectedTabTitle.value) {
      await setQueryTabAndRemount(newPrimaryTabTitle);
    }
  });
}

/* Hooks */
onBeforeMount(async () => {
  if (selectedTabTitle.value === null) {
    // tab title is not set in current route => we set it with the primary title
    await setQueryTabAndRemount(await findPrimaryTabTitle());
  } else {
    watch(() => user.selectedOrganization, organizationDidChange);
  }
});
</script>

<template>
  <div class="flex-column-100 p-5">
    <div class="d-flex justify-content-between">
      <h1 class="text-title text-bold">Transactions</h1>

      <div class="flex-centered gap-4">
        <div class="dropdown">
          <AppButton color="primary" data-testid="button-create-new" data-bs-toggle="dropdown"
            ><i class="bi bi-plus-lg"></i> <span>Create New</span></AppButton
          >
          <ul class="dropdown-menu mt-3">
            <li
              class="dropdown-item cursor-pointer"
              @click="isTransactionSelectionModalShown = true"
            >
              <span class="text-small text-bold" data-testid="span-single-transaction"
                >Transaction</span
              >
            </li>
            <li
              class="dropdown-item cursor-pointer mt-3"
              @click="$router.push('create-transaction-group')"
            >
              <span class="text-small text-bold" data-testid="span-group-transaction"
                >Transaction Group</span
              >
            </li>
          </ul>
        </div>

        <div>
          <AppDropDown
            :color="'secondary'"
            :items="dropDownMenuItems"
            compact
            data-testid="button-more-dropdown-sm"
            @select="handleTransactionFileAction($event)"
          />
        </div>
      </div>
    </div>

    <div class="position-relative flex-column-100 overflow-hidden mt-4">
      <div class="mb-3">
        <AppTabs
          v-if="selectedTabIndex !== null"
          :items="activeTabs"
          :active-index="selectedTabIndex"
          @update:active-index="handleTabSelection"
        ></AppTabs>
      </div>
      <template v-if="selectedTabTitle === readyForReviewTitle">
        <TransactionNodeTable
          :collection="TransactionNodeCollection.READY_FOR_REVIEW"
          @nodes-fetched="collectionNodes = $event"
        />
      </template>
      <template v-if="selectedTabTitle === readyToSignTitle">
        <TransactionNodeTable
          :collection="TransactionNodeCollection.READY_TO_SIGN"
          @nodes-fetched="collectionNodes = $event"
        />
      </template>
      <template v-if="selectedTabTitle === inProgressTitle">
        <TransactionNodeTable
          :collection="TransactionNodeCollection.IN_PROGRESS"
          @nodes-fetched="collectionNodes = $event"
        />
      </template>
      <template v-if="selectedTabTitle === readyForExecutionTitle">
        <TransactionNodeTable
          :collection="TransactionNodeCollection.READY_FOR_EXECUTION"
          @nodes-fetched="collectionNodes = $event"
        />
      </template>
      <template v-if="selectedTabTitle === draftsTitle"><Drafts /></template>
      <template v-if="selectedTabTitle === historyTitle">
        <TransactionNodeTable
          v-if="user.selectedOrganization"
          :collection="TransactionNodeCollection.HISTORY"
          @nodes-fetched="collectionNodes = $event"
        />
        <History v-else />
      </template>
    </div>

    <ExportTransactionsModal v-if="isExportModalShown" v-model:show="isExportModalShown" />

    <TransactionSelectionModal
      v-if="isTransactionSelectionModalShown"
      v-model:show="isTransactionSelectionModalShown"
      :group="false"
    />

    <SignTransactionFileModal
      v-if="isSignTransactionFileModalShown"
      v-model:show="isSignTransactionFileModalShown"
      :suggestedName="suggestedSignedFileName"
      :initialTransactionFile="fileContentToSign"
    />

    <TransactionImportModal v-model:show="isImportModalVisible" :filter-result="filterResult" />
  </div>
</template>
