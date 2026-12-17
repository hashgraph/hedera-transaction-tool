<script lang="ts" setup>
import type { IGroup, IGroupItem } from '@renderer/services/organization';
import { getTransactionGroupById, getUserShouldApprove } from '@renderer/services/organization';
import { createLogger } from '@renderer/utils/logger';
import {
  BackEndTransactionType,
  type INotificationReceiver,
  type ITransactionFull,
  NotificationType,
} from '@shared/interfaces';

import { computed, onBeforeMount, reactive, ref, watch } from 'vue';
import { type _RouterClassic, useRouter } from 'vue-router';
import { ToastManager } from '@renderer/utils/ToastManager';

import { Transaction } from '@hiero-ledger/sdk';
import { FEATURE_REVIEWER_ENABLED, TRANSACTION_ACTION } from '@shared/constants';

import useUserStore from '@renderer/stores/storeUser';
import useNetwork from '@renderer/stores/storeNetwork';
import useNextTransactionV2 from '@renderer/stores/storeNextTransactionV2.ts';
import useSetDynamicLayout, { LOGGED_IN_LAYOUT } from '@renderer/composables/useSetDynamicLayout';
import useWebsocketSubscription from '@renderer/composables/useWebsocketSubscription';
import { parseTransactionActionPayload } from '@renderer/utils/parseTransactionActionPayload';

import { areByteArraysEqual } from '@shared/utils/byteUtils';

import {
  assertIsLoggedInOrganization,
  getGroupCreatorSignatureStatus,
  snapshotGroup,
  type CreatorSignatureStatus,
  hexToUint8Array,
  isLoggedInOrganization,
  isSignableTransaction,
} from '@renderer/utils';

import AppButton from '@renderer/components/ui/AppButton.vue';
import AppLoader from '@renderer/components/ui/AppLoader.vue';
import EmptyTransactions from '@renderer/components/EmptyTransactions.vue';
import { AppCache } from '@renderer/caches/AppCache.ts';
import useContactsStore from '@renderer/stores/storeContacts.ts';
import AppDropDown from '@renderer/components/ui/AppDropDown.vue';
import { getTransactionTypeFromBackendType } from '@renderer/utils/sdk/transactions.ts';
import NextTransactionCursor from '@renderer/components/NextTransactionCursor.vue';
import BreadCrumb from '@renderer/components/BreadCrumb.vue';
import useNotificationsStore from '@renderer/stores/storeNotifications.ts';
import { isInProgressStatus } from '@renderer/utils/transactionStatusGuards.ts';
import TransactionGroupRow from '@renderer/pages/TransactionGroupDetails/TransactionGroupRow.vue';
import CreatorSignatureConfirmModal from '@renderer/components/CreatorSignatureConfirmModal.vue';
import SignAllController from '@renderer/pages/TransactionGroupDetails/SignAllController.vue';
import CancelAllController from '@renderer/pages/TransactionGroupDetails/CancelAllController.vue';
import ExportAllController from '@renderer/pages/TransactionGroupDetails/ExportAllController.vue';
import ApproveAllController from '@renderer/pages/TransactionGroupDetails/ApproveAllController.vue';
import SplitSignButtonDropdown from '@renderer/components/SplitSignButtonDropdown.vue';
import {
  sortFieldFromUrl,
  sortFieldToUrl,
  TransactionNodeSortField,
} from '@renderer/utils/sortTransactionNodes.ts';
import type { ITransactionNodeSort } from '@renderer/pages/Transactions/components/TransactionNodeHead.vue';
import { sortTransactionGroupItems } from '@renderer/utils/sortTransactionGroupItems.ts';
import useStoredTablePreferences from '@renderer/composables/useStoredTablePreferences.ts';

/* Types */
type ActionButton =
  | 'Reject All'
  | 'Approve All'
  | 'Sign All'
  | 'Sign All & Next'
  | 'Cancel All'
  | 'Export All (Transaction Tool 1.0)';

const logger = createLogger('renderer.page.transactionGroupDetails');

/* Misc */
const reject: ActionButton = 'Reject All';
const approve: ActionButton = 'Approve All';
const sign: ActionButton = 'Sign All';
const signAndNext: ActionButton = 'Sign All & Next';
const cancel: ActionButton = 'Cancel All';
const exportName: ActionButton = 'Export All (Transaction Tool 1.0)';

const defaultSorting: ITransactionNodeSort = {
  field: TransactionNodeSortField.VALID_START_DATE,
  direction: 'asc',
};

const primaryButtons: ActionButton[] = [reject, approve, sign];
const buttonsDataTestIds: { [key: string]: string } = {
  [reject]: 'button-reject-group',
  [approve]: 'button-approve-group',
  [sign]: 'button-sign-group',
  [cancel]: 'button-cancel-group',
  [exportName]: 'button-export-group',
};

/* Stores */
const user = useUserStore();
const network = useNetwork();
const nextTransaction = useNextTransactionV2();
const contacts = useContactsStore();
const notifications = useNotificationsStore();

/* Composables */
const router = useRouter() as _RouterClassic & Record<string, string>;
useWebsocketSubscription(TRANSACTION_ACTION, async (payload?: unknown) => {
  const parsed = parseTransactionActionPayload(payload);
  const id = router.currentRoute.value.params.id;
  const groupId = Number(Array.isArray(id) ? id[0] : id);
  if (!parsed) {
    await fetchGroupOnNotif(groupId);
    return;
  } // Legacy fallback

  // If initial fetch hasn't completed yet, fall back to a full refetch
  if (!group.value) {
    await fetchGroupOnNotif(groupId);
    return;
  }

  const isAffected =
    parsed.groupIds.includes(groupId) ||
    (group.value.groupItems?.some(item => parsed.transactionIds.includes(item.transactionId)) ??
      false);
  if (isAffected) await fetchGroupOnNotif(groupId);
});
useSetDynamicLayout(LOGGED_IN_LAYOUT);
const stored = useStoredTablePreferences('group-details');

/* Injected */
const appCache = AppCache.inject();
const toastManager = ToastManager.inject();

/* State */
const group = ref<IGroup | null>(null);
const firstSignableGroupItem = ref<IGroupItem | null>(null);
const sort = ref<ITransactionNodeSort>(stored.loadSort(sortFieldFromUrl, defaultSorting));

const shouldApprove = ref(false);
const isVersionMismatch = ref(false);

const fullyLoaded = ref(false);
// Distinct from fullyLoaded: fullyLoaded toggles false/true on every fetch (initial load AND
// background refreshes) so visibleButtons/the action button can be disabled while data is in
// flight. hasLoadedOnce latches true after the first successful load and never resets, so we
// only show the "not loaded yet" placeholder once, instead of swapping the real action button
// out for a different (testid-less) element on every background refresh.
const hasLoadedOnce = ref(false);
const loadingStates = reactive<{ [key: string]: string | null }>({
  [reject]: null,
  [approve]: null,
  [sign]: null,
  [cancel]: null,
});

const signAllStarted = ref(false);
const showUnverifiedSignConfirm = ref(false);
/* Taken when the user clicks Sign All: what gets checked, shown in the warning and signed */
const groupToSign = ref<IGroup | null>(null);
const signCreatorSignatureStatus = ref<CreatorSignatureStatus>('verified');
const goNextAfterSignAll = ref(false);
const cancelAllStarted = ref(false);
const exportAllStarted = ref(false);
const approveAllStarted = ref(false);
const isApproved = ref(false);

/* Computed */
const groupId = computed(() => {
  const id = Number(router.currentRoute.value.params.id);
  return Number.isNaN(id) ? null : id;
});

const sortedGroupItems = computed(() => {
  const result = group.value?.groupItems.slice() ?? [];
  sortTransactionGroupItems(result, sort.value.field);
  if (sort.value.direction === 'desc') {
    result.reverse();
  }
  return result;
});

const pageTitle = computed(() => {
  let txType: BackEndTransactionType | null = null;
  let result: string | null = null;

  if (group.value) {
    if (group.value.groupItems.length >= 1) {
      txType = group.value.groupItems[0].transaction.type;
      for (const item of group.value.groupItems.slice(1)) {
        if (item.transaction.type !== txType) {
          txType = null;
          break;
        }
      }
      result = `Group of ${group.value.groupItems.length}`;
      if (txType) {
        result += ` ${getTransactionTypeFromBackendType(txType, false, true)}`;
      }
      result += group.value.groupItems.length > 1 ? ' transactions' : ' transaction';
    }
  }
  return result;
});

const description = computed(() => {
  return group.value ? group.value.description : null;
});

const isSequential = computed(() => {
  return group.value?.sequential ?? false;
});

const canSignAll = computed(() => {
  return (
    isLoggedInOrganization(user.selectedOrganization) &&
    !isVersionMismatch.value &&
    firstSignableGroupItem.value !== null
  );
});

const isCreator = computed(() => {
  const creator = contacts.contacts.find(contact =>
    contact.userKeys.some(k => k.id === group.value?.groupItems[0].transaction.creatorKeyId),
  );
  return (
    isLoggedInOrganization(user.selectedOrganization) &&
    creator &&
    creator.user.id === user.selectedOrganization.userId
  );
});

const groupIsInProgress = computed(() => {
  return (
    group.value?.groupItems?.some(item => isInProgressStatus(item.transaction.status)) ?? false
  );
});

const canCancelAll = computed(() => {
  return isCreator.value && groupIsInProgress.value;
});

const visibleButtons = computed(() => {
  const buttons: ActionButton[] = [];

  if (!hasLoadedOnce.value) return buttons;

  /* The order is important REJECT, APPROVE, SIGN, CANCEL, EXPORT */
  FEATURE_REVIEWER_ENABLED && shouldApprove.value && buttons.push(reject, approve);
  canSignAll.value && !(FEATURE_REVIEWER_ENABLED && shouldApprove.value) && buttons.push(sign);
  canCancelAll.value && buttons.push(cancel);
  buttons.push(exportName);

  return buttons;
});

const dropDownItems = computed(() =>
  visibleButtons.value.slice(1).map(item => ({ label: item, value: item })),
);

const flatBreadCrumb = computed(() => {
  return nextTransaction.contextStack.length === 0;
});

const oppositeDirection = computed(() => {
  return sort.value.direction === 'asc' ? 'desc' : 'asc';
});

const generatedClass = computed(() => {
  return sort.value.direction === 'desc' ? 'bi-arrow-down-short' : 'bi-arrow-up-short';
});

/* Handlers */
const handleBack = async () => {
  router.back();
};

const handleDetails = async (id: number, sdkTransactionId?: string) => {
  // Before routing to details, we update nextTransaction store
  const groupItems = group.value?.groupItems ?? [];
  const nodeIds = groupItems.map(item => {
    return { transactionId: item.transactionId, sdkTransactionId: item.transaction.transactionId };
  });
  await nextTransaction.routeDown(
    { transactionId: id, sdkTransactionId },
    nodeIds,
    router,
    pageTitle.value,
  );
};

const didSignAll = async (groupId: number | null, signed: boolean) => {
  if (!signed) return;

  if (goNextAfterSignAll.value) {
    // We route to the next transaction
    if (nextTransaction.hasNext) {
      await nextTransaction.routeToNext(router);
    } else {
      await nextTransaction.routeUp(router);
    }
  } else if (groupId !== null) {
    await fetchGroup(groupId);
  }
};

const handleAction = async (value: ActionButton) => {
  switch (value) {
    case reject:
    case approve:
      approveAllStarted.value = true;
      isApproved.value = value === approve;
      break;
    case sign:
    case signAndNext:
      goNextAfterSignAll.value = value === signAndNext;
      if (group.value !== null) {
        assertIsLoggedInOrganization(user.selectedOrganization);
        groupToSign.value = snapshotGroup(group.value);
        signCreatorSignatureStatus.value = getGroupCreatorSignatureStatus(
          groupToSign.value,
          user.selectedOrganization.userKeys,
        );
      }
      if (signCreatorSignatureStatus.value === 'verified') {
        signAllStarted.value = true;
      } else {
        showUnverifiedSignConfirm.value = true;
      }
      break;
    case cancel:
      cancelAllStarted.value = true;
      break;
    case exportName:
      exportAllStarted.value = true;
      break;
  }
};

const handleSubmit = async (e: Event) => {
  const buttonContent = (e as SubmitEvent).submitter?.textContent || '';
  await handleAction(buttonContent as ActionButton);
};

const handleDropDownItem = async (value: ActionButton) => handleAction(value);

const didSignTransaction = async (updatedTransaction: ITransactionFull) => {
  const transactionId = updatedTransaction.id;
  if (group.value) {
    const index = group.value.groupItems.findIndex(item => item.transaction.id === transactionId);
    if (index != -1) {
      group.value.groupItems[index].transaction = updatedTransaction;
    } // else bug : leaves transaction unchanged
  } // else bug : ignores silently
  await updateFirstSignableGroupItemAfterSign(updatedTransaction.id);
};

const updateFirstSignableGroupItemAfterFetch = async () => {
  assertIsLoggedInOrganization(user.selectedOrganization);
  firstSignableGroupItem.value = null;
  const groupItems = group.value?.groupItems ?? [];
  for (const item of [...groupItems].reverse()) {
    const signable = await isSignableTransaction(
      item.transaction,
      network.mirrorNodeBaseURL,
      appCache,
      user.selectedOrganization,
    );
    if (signable) {
      firstSignableGroupItem.value = item;
      break;
    }
  }
};

const updateFirstSignableGroupItemAfterSign = async (transactionId: number) => {
  if (transactionId === firstSignableGroupItem.value?.transactionId) {
    await updateFirstSignableGroupItemAfterFetch();
  } // else leaves firstSignableGroupItem unchanged because it's valid
};

const handleSort = (field: TransactionNodeSortField, direction: 'asc' | 'desc') => {
  sort.value = { field, direction };
};

/* Hooks */
onBeforeMount(async () => {
  if (groupId.value !== null) {
    await fetchGroup(groupId.value);
  } else {
    router.back();
  }
});

/* Watchers */
watch(
  () => user.selectedOrganization,
  () => {
    router.back();
  },
);
watch(sort, () => {
  stored.save('sort', { field: sortFieldToUrl(sort.value.field), direction: sort.value.direction });
});

/* Functions */
async function fetchGroup(id: string | number) {
  fullyLoaded.value = false;
  if (isLoggedInOrganization(user.selectedOrganization) && !isNaN(Number(id))) {
    try {
      group.value = await getTransactionGroupById(user.selectedOrganization.serverUrl, Number(id));
      sortGroupItems();
      isVersionMismatch.value = false;

      if (group.value?.groupItems != undefined) {
        for (const item of group.value.groupItems) {
          const transactionBytes = hexToUint8Array(item.transaction.transactionBytes);
          const tx = Transaction.fromBytes(transactionBytes);

          const isTransactionVersionMismatch = !areByteArraysEqual(tx.toBytes(), transactionBytes);
          if (isTransactionVersionMismatch) {
            toastManager.error('Transaction version mismatch. Cannot sign all.');
            isVersionMismatch.value = true;
            break;
          }

          if (FEATURE_REVIEWER_ENABLED) {
            shouldApprove.value =
              shouldApprove.value ||
              (await getUserShouldApprove(
                user.selectedOrganization.serverUrl,
                item.transaction.id,
              ));
          }
        }
        fullyLoaded.value = true;
        hasLoadedOnce.value = true;

        const notificationIds = notifications.currentOrganizationNotifications
          .filter((n: INotificationReceiver) => {
            const notificationGroupId = n.notification.additionalData?.groupId;

            return (
              (n.notification.type === NotificationType.TRANSACTION_INDICATOR_SIGN ||
                n.notification.type === NotificationType.TRANSACTION_INDICATOR_REJECTED) &&
              notificationGroupId === Number(id)
            );
          })
          .map(n => n.id);

        if (notificationIds.length > 0) {
          await notifications.markAsReadIds(notificationIds);
        }
      }

      await updateFirstSignableGroupItemAfterFetch();
    } catch (error) {
      router.back();
      throw error;
    }
  } else {
    logger.info('Not logged into org');
  }
}

async function fetchGroupOnNotif(groupId: string | number) {
  // 1) Before calling fetchGroup(), we clear transaction cache
  if (isLoggedInOrganization(user.selectedOrganization) && group.value !== null) {
    const serverUrl = user.selectedOrganization.serverUrl;
    for (const item of group.value.groupItems) {
      appCache.backendTransaction.forget(item.transactionId, serverUrl);
    }
  }
  // 2) Now fetch group
  await fetchGroup(groupId);
}

function sortGroupItems(): void {
  if (group.value !== null) {
    sortTransactionGroupItems(group.value.groupItems, sort.value.field);
    if (sort.value.direction === 'desc') {
      group.value.groupItems.reverse();
    }
  }
}
</script>
<template>
  <form class="p-5" @submit.prevent="handleSubmit">
    <div class="flex-column-100">
      <div class="d-flex flex-column">
        <div class="flex-centered justify-content-between flex-wrap gap-4">
          <div class="d-flex align-items-center gap-4 flex-1">
            <AppButton
              v-if="flatBreadCrumb"
              class="btn-icon-only"
              color="secondary"
              type="button"
              @click="handleBack"
              log-label="back-to-transactions"
            >
              <i class="bi bi-arrow-left"></i>
            </AppButton>
            <BreadCrumb v-if="pageTitle" :leaf="pageTitle" />
          </div>

          <div class="flex-centered gap-4">
            <NextTransactionCursor />
            <template v-if="hasLoadedOnce">
              <div>
                <SplitSignButtonDropdown
                  v-if="visibleButtons[0] === sign"
                  :action-next-text="signAndNext"
                  :action-text="sign"
                  :data-testid="buttonsDataTestIds[sign]"
                  :disabled="!fullyLoaded || Boolean(loadingStates[sign])"
                  :loading="Boolean(loadingStates[sign])"
                  :loading-text="loadingStates[sign] || ''"
                />
                <AppButton
                  v-else
                  :color="primaryButtons.includes(visibleButtons[0]) ? 'primary' : 'secondary'"
                  :data-testid="buttonsDataTestIds[visibleButtons[0]]"
                  :disabled="!fullyLoaded || Boolean(loadingStates[visibleButtons[0]])"
                  :loading="Boolean(loadingStates[visibleButtons[0]])"
                  :loading-text="loadingStates[visibleButtons[0]] || ''"
                  class="extra-width"
                  type="submit"
                  log-label="transaction-group-action"
                  :log-metadata="{ action: visibleButtons[0], groupId }"
                  >{{ visibleButtons[0] }}
                </AppButton>
              </div>
            </template>
            <template v-else>
              <div>
                <AppButton color="secondary" :disabled="true" class="extra-width">... </AppButton>
              </div>
            </template>

            <Transition mode="out-in" name="fade">
              <template v-if="dropDownItems.length > 0">
                <div>
                  <AppDropDown
                    :color="'secondary'"
                    :items="dropDownItems"
                    compact
                    data-testid="button-more-dropdown-lg"
                    @select="handleDropDownItem($event as ActionButton)"
                  />
                </div>
              </template>
            </Transition>
          </div>
        </div>
      </div>

      <Transition mode="out-in" name="fade">
        <template v-if="group">
          <div class="fill-remaining flex-column-100 mt-5">
            <div class="mt-5">
              <label class="form-label">Transaction Group Description</label>
              <div>{{ description }}</div>
            </div>

            <div v-if="isLoggedInOrganization(user.selectedOrganization)" class="mt-5">
              <label class="form-label">Sequential Execution</label>
              <div>{{ isSequential ? 'Yes' : 'No' }}</div>
            </div>

            <hr class="separator my-5 w-100" />

            <Transition mode="out-in" name="fade">
              <template v-if="sortedGroupItems.length > 0">
                <div class="fill-remaining overflow-x-auto">
                  <table class="table-custom">
                    <thead>
                      <tr>
                        <!-- Header #1 : Transaction Id -->
                        <th>
                          <div
                            class="table-sort-link"
                            @click="
                              handleSort(
                                TransactionNodeSortField.TRANSACTION_ID,
                                sort?.field === TransactionNodeSortField.TRANSACTION_ID
                                  ? oppositeDirection
                                  : 'asc',
                              )
                            "
                          >
                            <span>Transaction ID</span>
                            <i
                              v-if="sort?.field === TransactionNodeSortField.TRANSACTION_ID"
                              class="bi text-title"
                              :class="[generatedClass]"
                            ></i>
                          </div>
                        </th>

                        <!-- Header #2 : Transaction Type -->
                        <th>
                          <div
                            class="table-sort-link"
                            @click="
                              handleSort(
                                TransactionNodeSortField.TRANSACTION_TYPE,
                                sort?.field === TransactionNodeSortField.TRANSACTION_TYPE
                                  ? oppositeDirection
                                  : 'asc',
                              )
                            "
                          >
                            <span>Transaction Type</span>
                            <i
                              v-if="sort?.field === TransactionNodeSortField.TRANSACTION_TYPE"
                              class="bi text-title"
                              :class="[generatedClass]"
                            ></i>
                          </div>
                        </th>

                        <!-- Header #3 : Status -->
                        <th>
                          <div
                            class="table-sort-link"
                            @click="
                              handleSort(
                                TransactionNodeSortField.STATUS,
                                sort?.field === TransactionNodeSortField.STATUS
                                  ? oppositeDirection
                                  : 'asc',
                              )
                            "
                          >
                            <span>Status</span>
                            <i
                              v-if="sort?.field === TransactionNodeSortField.STATUS"
                              :class="[generatedClass]"
                              class="bi text-title"
                            ></i>
                          </div>
                        </th>

                        <!-- Header #4 : Valid Start -->
                        <th>
                          <div
                            class="table-sort-link"
                            @click="
                              handleSort(
                                TransactionNodeSortField.VALID_START_DATE,
                                sort?.field === TransactionNodeSortField.VALID_START_DATE
                                  ? oppositeDirection
                                  : 'asc',
                              )
                            "
                          >
                            <span>Valid Start</span>
                            <i
                              v-if="sort?.field === TransactionNodeSortField.VALID_START_DATE"
                              class="bi text-title"
                              :class="[generatedClass]"
                            ></i>
                          </div>
                        </th>

                        <!-- Header #5 : Actions -->
                        <th class="text-center">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      <template v-for="(groupItem, index) in sortedGroupItems" :key="groupItem.seq">
                        <TransactionGroupRow
                          :group-item="groupItem"
                          :row-index="index"
                          @handle-details="handleDetails"
                          @transaction-signed="didSignTransaction"
                        />
                      </template>
                    </tbody>
                  </table>
                </div>
              </template>

              <template v-else>
                <div class="fill-remaining flex-centered">
                  <EmptyTransactions :mode="'group-details'" />
                </div>
              </template>
            </Transition>

            <CancelAllController
              v-model:activate="cancelAllStarted"
              :callback="fetchGroup"
              :groupOrId="group"
            />
            <ApproveAllController
              v-model:activate="approveAllStarted"
              :approved="isApproved"
              :callback="fetchGroup"
              :groupOrId="group"
            />
            <CreatorSignatureConfirmModal
              v-model:show="showUnverifiedSignConfirm"
              group
              :status="signCreatorSignatureStatus"
              :callback="() => (signAllStarted = true)"
            />
            <SignAllController
              v-model:activate="signAllStarted"
              :callback="didSignAll"
              :groupOrId="groupToSign"
            />
            <ExportAllController
              v-model:activate="exportAllStarted"
              :callback="fetchGroup"
              :groupOrId="group"
            />
          </div>
        </template>
        <template v-else>
          <div class="flex-column-100 justify-content-center">
            <AppLoader class="mb-7" />
          </div>
        </template>
      </Transition>
    </div>
  </form>
</template>
<style lang="scss" scoped>
.extra-width {
  min-width: 156px;
}
</style>
