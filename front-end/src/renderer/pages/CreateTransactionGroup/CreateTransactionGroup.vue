<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';

import { KeyList, PublicKey } from '@hiero-ledger/sdk';

import useUserStore from '@renderer/stores/storeUser';
import useTransactionGroupStore, {
  type RenderedGroupItem,
} from '@renderer/stores/storeTransactionGroup';

import { ToastManager } from '@renderer/utils/ToastManager';
import { useRouter, useRoute, onBeforeRouteLeave, type _RouterClassic } from 'vue-router';
import useSetDynamicLayout, { LOGGED_IN_LAYOUT } from '@renderer/composables/useSetDynamicLayout';

import useDateTimeSetting from '@renderer/composables/user/useDateTimeSetting';

import { deleteGroup } from '@renderer/services/transactionGroupsService';

import {
  assertUserLoggedIn,
  getErrorMessage,
  getPropagationButtonLabel,
  isLoggedInOrganization,
  redirectToPreviousTransactionsTab,
} from '@renderer/utils';
import { getDisplayTransactionType } from '@renderer/utils/sdk/transactions';
import { createTransactionId } from '@renderer/utils/sdk';

import AppButton from '@renderer/components/ui/AppButton.vue';
import AppCheckBox from '@renderer/components/ui/AppCheckBox.vue';
import AppInput from '@renderer/components/ui/AppInput.vue';
import AppModal from '@renderer/components/ui/AppModal.vue';
import EmptyTransactions from '@renderer/components/EmptyTransactions.vue';
import TransactionSelectionModal from '@renderer/components/TransactionSelectionModal.vue';
import TransactionGroupProcessor from '@renderer/components/Transaction/TransactionGroupProcessor.vue';
import SaveTransactionGroupModal from '@renderer/components/modals/SaveTransactionGroupModal.vue';
import RunningClockDatePicker from '@renderer/components/RunningClockDatePicker.vue';
import DateTimeString from '@renderer/components/ui/DateTimeString.vue';
import ImportCSVController from '@renderer/pages/CreateTransactionGroup/ImportCSVController.vue';
import useNextTransactionV2, {
  type TransactionNodeId,
} from '@renderer/stores/storeNextTransactionV2';
import { MAX_TRANSACTION_GROUP_DESCRIPTION_LENGTH } from '@shared/interfaces';

/* Injected */
const toastManager = ToastManager.inject();

/* Stores */
const transactionGroup = useTransactionGroupStore();
const user = useUserStore();
const useNextTransaction = useNextTransactionV2();

/* Composables */
const router = useRouter() as _RouterClassic & Record<string, string>;
const route = useRoute();
useSetDynamicLayout(LOGGED_IN_LAYOUT);
const { dateTimeSettingLabel } = useDateTimeSetting();

/* State */
const groupDescription = ref('');
const isTransactionSelectionModalShown = ref(false);
const transactionGroupProcessor = ref<typeof TransactionGroupProcessor | null>(null);
const file = ref<HTMLInputElement | null>(null);
const wantToDeleteModalShown = ref(false);
const showAreYouSure = ref(false);
const updateValidStarts = ref(true);
const importCsvStarted = ref(false);
const selectedFile = ref<File>();

/* Computed */
const groupEmpty = computed(() => transactionGroup.groupItems.length == 0);

const transactionKey = computed(() => {
  return transactionGroup.getRequiredKeys();
});

// Reconstructs the same TransactionId the group item's own transaction bytes were built
// with, purely so click logs can identify *which* transaction was acted on.
function getGroupItemTransactionId(groupItem: RenderedGroupItem): string {
  try {
    return createTransactionId(groupItem.payerAccountId, groupItem.validStart).toString();
  } catch {
    return 'unknown';
  }
}

// Computed once per groupItems change rather than being recomputed by each of a row's three
// buttons on every re-render.
const groupItemTransactionIds = computed(() => {
  const ids = new Map<string, string>();
  for (const groupItem of transactionGroup.groupItems) {
    ids.set(groupItem.rowKey, getGroupItemTransactionId(groupItem));
  }
  return ids;
});

/* Handlers */
async function saveTransactionGroup() {
  assertUserLoggedIn(user.personal);

  if (!groupDescription.value) {
    throw new Error('Please enter a group description');
  }

  if (transactionGroup.groupItems.length === 0) {
    throw new Error('Please add at least one transaction to the group');
  }

  await transactionGroup.saveGroup(
    user.personal.id,
    groupDescription.value,
    transactionGroup.groupValidStart,
  );
  transactionGroup.clearGroup();
}
async function handleSaveGroup() {
  await saveTransactionGroup();
  await redirectToPreviousTransactionsTab(router);
}

function handleSequentialChange(value: boolean) {
  transactionGroup.sequential = value;
  transactionGroup.setModified();
}

function handleDeleteGroupItem(index: number) {
  transactionGroup.removeGroupItem(index);
}

function handleDeleteAll() {
  showAreYouSure.value = true;
}

function handleConfirmDeleteAll() {
  transactionGroup.removeAllGroupItems();
  showAreYouSure.value = false;
}

function handleCancelDeleteAll() {
  showAreYouSure.value = false;
}

function handleDuplicateGroupItem(index: number) {
  transactionGroup.duplicateGroupItem(index);
}

function handleEditGroupItem(index: number, type: string) {
  type = type.replace(/\s/g, '');
  router.push({
    name: 'createTransaction',
    params: { type, seq: index },
    query: { groupIndex: index, group: 'true' },
  });
}

function handleBack() {
  router.push({
    name: 'transactions',
    query: {
      tab: router.previousTab,
    },
  });
}

async function handleDelete() {
  if (route.query.id) {
    await deleteGroup(route.query.id.toString());
  }
  transactionGroup.clearGroup();
  await redirectToPreviousTransactionsTab(router);
}

const handleLoadGroup = async () => {
  if (!route.query.id) {
    // transactionGroup.clearGroup();
    return;
  }

  assertUserLoggedIn(user.personal);

  await transactionGroup.fetchGroup(route.query.id.toString(), {
    where: {
      user_id: user.personal.id,
      GroupItem: {
        every: {
          transaction_group_id: route.query.id.toString(),
        },
      },
    },
  });
};

async function handleSignSubmit() {
  if (groupDescription.value.trim() === '') {
    toastManager.error('Group Description Required');
    return;
  }

  try {
    updateValidStarts.value = false;
    transactionGroup.updateTransactionValidStarts(transactionGroup.groupValidStart);
    const ownerKeys = new Array<PublicKey>();
    for (const key of user.keyPairs) {
      ownerKeys.push(PublicKey.fromString(key.public_key));
    }
    const requiredKey = new KeyList(ownerKeys);

    await transactionGroupProcessor.value?.process(requiredKey);
  } catch (error) {
    updateValidStarts.value = true;
    toastManager.error(getErrorMessage(error, 'Failed to create transaction'));
  }
}

async function handleExecuted(id: string) {
  transactionGroup.clearGroup();
  if (user.selectedOrganization) {
    const targetNodeId: TransactionNodeId = { groupId: id };
    await useNextTransaction.routeDown(targetNodeId, [targetNodeId], router, null, true, true);
  } else {
    await redirectToPreviousTransactionsTab(router);
  }
}

async function handleSubmit(id: number) {
  transactionGroup.clearGroup();
  const targetNodeId: TransactionNodeId = { groupId: id };
  await useNextTransaction.routeDown(targetNodeId, [targetNodeId], router, null, true, true);
}

function handleClose() {
  transactionGroup.clearGroup();
  redirectToPreviousTransactionsTab(router);
}

function handleOnImportClick() {
  if (file.value != null) {
    file.value.click();
  }
}

async function handleOnFileChanged(e: Event) {
  // An import replaces the whole group, so nothing from the previous one carries over.
  transactionGroup.clearGroup();
  const target = e.target as HTMLInputElement;
  selectedFile.value = target.files?.[0];
  if (selectedFile.value) {
    importCsvStarted.value = true;
  }
}

const didImportCsv = async () => {
  if (file.value != null) {
    file.value.value = '';
  }
};

function updateGroupValidStart(newDate: Date) {
  transactionGroup.groupValidStart = newDate;
  if (updateValidStarts.value) {
    transactionGroup.updateTransactionValidStarts(transactionGroup.groupValidStart);
  }
}

/* Hooks */
onMounted(async () => {
  await handleLoadGroup();
  groupDescription.value = transactionGroup.description;
});

onBeforeRouteLeave(async to => {
  if (to.name === 'transactionGroupDetails') {
    to.query = { ...to.query, previousTab: 'createGroup' };
  }

  if (
    transactionGroup.isModified() &&
    transactionGroup.groupItems.length == 0 &&
    !to.fullPath.startsWith('/create-transaction/')
  ) {
    wantToDeleteModalShown.value = true;
    return false;
  }

  if (transactionGroup.groupItems.length == 0 && !transactionGroup.description) {
    transactionGroup.clearGroup();
    return true;
  }

  if (to.fullPath.startsWith('/create-transaction/')) {
    return true;
  }

  return true;
});

/* Watchers */
// Sync every change (typing, CSV import, draft load) to the store, which the processor reads on submit.
watch(groupDescription, value => {
  if (value !== transactionGroup.description) {
    transactionGroup.description = value;
    transactionGroup.setModified();
  }
});
// And back, so clearing the group (delete all, CSV re-import) also clears the field.
watch(
  () => transactionGroup.description,
  value => {
    groupDescription.value = value;
  },
);
</script>
<template>
  <div class="p-5">
    <div class="flex-column-100 overflow-hidden">
      <div class="d-flex align-items-center">
        <AppButton
          type="button"
          color="secondary"
          class="btn-icon-only me-4"
          data-testid="button-back"
          @click="handleBack"
          log-label="back-to-transactions"
        >
          <i class="bi bi-arrow-left"></i>
        </AppButton>

        <h2 class="text-title text-bold">Create Transaction Group</h2>
      </div>
      <form class="mt-5 flex-column-100" @submit.prevent="handleSaveGroup">
        <div class="d-flex justify-content-between">
          <div class="form-group col">
            <label class="form-label"
              >Transaction Group Description <span class="text-danger">*</span></label
            >
            <AppInput
              v-model="groupDescription"
              filled
              placeholder="Enter Description"
              data-testid="input-transaction-group-description"
              :limit="MAX_TRANSACTION_GROUP_DESCRIPTION_LENGTH"
            />
          </div>
          <div class="mt-4 align-self-end">
            <AppButton
              v-if="!groupEmpty"
              color="danger"
              type="button"
              @click="handleDeleteAll"
              class="ms-4 text-danger"
              data-testid="button-delete-all"
              log-label="delete-all-group-items"
              :log-metadata="{ itemCount: transactionGroup.groupItems.length }"
            >
              Delete All</AppButton
            >
            <AppButton
              color="primary"
              data-testid="button-save-group"
              type="submit"
              class="ms-4"
              log-label="save-transaction-group"
              :log-metadata="{
                itemCount: transactionGroup.groupItems.length,
                groupId: route.query.id,
              }"
              >Save Group</AppButton
            >
            <AppButton
              color="primary"
              type="button"
              @click="handleSignSubmit"
              class="ms-4"
              data-testid="button-sign-submit"
              :disabled="transactionGroup.groupItems.length == 0"
              log-label="submit-transaction-group"
              :log-metadata="{
                itemCount: transactionGroup.groupItems.length,
                sequential: transactionGroup.sequential,
                organization: isLoggedInOrganization(user.selectedOrganization),
              }"
            >
              <span class="bi bi-send"></span>
              {{
                getPropagationButtonLabel(
                  transactionKey,
                  user.keyPairs,
                  Boolean(user.selectedOrganization),
                )
              }}</AppButton
            >
          </div>
        </div>
        <div
          v-if="isLoggedInOrganization(user.selectedOrganization)"
          class="d-flex justify-content-between mt-4"
        >
          <div class="form-group col">
            <AppCheckBox
              :checked="transactionGroup.sequential"
              @update:checked="handleSequentialChange"
              label="Sequential execution"
              name="sequential-execution"
              data-testid="checkbox-sequential-execution"
            />
          </div>
        </div>
        <hr class="separator my-5 w-100" />
        <div class="d-flex justify-content-between">
          <div v-if="user.selectedOrganization">
            <input type="file" accept=".csv" ref="file" @change="handleOnFileChanged" />
            <AppButton
              type="button"
              data-testid="button-import-csv"
              class="text-main text-primary"
              @click="handleOnImportClick"
              >Import CSV</AppButton
            >
          </div>
          <div v-else />
          <AppButton
            type="button"
            class="text-main text-primary"
            @click="isTransactionSelectionModalShown = true"
            data-testid="button-add-transaction"
            ><i class="bi bi-plus-lg"></i> <span>Add Transaction</span>
          </AppButton>
        </div>
        <hr class="separator my-5 w-100" />
        <div v-if="!groupEmpty" class="fill-remaining pb-10">
          <div class="d-flex justify-content-between align-items-center mb-5">
            <div>
              <label class="form-label"
                >First Transaction Valid Start<span class="text-muted text-italic">{{
                  ` - ${dateTimeSettingLabel}`
                }}</span></label
              >
              <RunningClockDatePicker
                :model-value="transactionGroup.groupValidStart"
                @update:modelValue="updateGroupValidStart"
                :nowButtonVisible="true"
              />
              <div class="text-small text-secondary mb-2">
                Editing this shifts all transactions by the same amount.
              </div>
            </div>
            <div>
              {{
                transactionGroup.groupItems.length < 2
                  ? `1 Transaction`
                  : `${transactionGroup.groupItems.length} Transactions`
              }}
            </div>
          </div>
          <div
            v-for="(groupItem, index) in transactionGroup.groupItems"
            :key="groupItem.rowKey"
            class="pb-2"
          >
            <div
              class="d-flex align-items-center transaction-group-row text-small gap-3"
              style="padding: 8px 16px 8px 24px; border-radius: 10px"
            >
              <div
                class="text-bold flex-shrink-0"
                style="width: 13rem"
                :data-testid="'span-transaction-type-' + index"
              >
                <span>{{ getDisplayTransactionType(groupItem.type, false, true) }}</span>
                <span
                  v-if="groupItem.isManual && !transactionGroup.sequential"
                  class="badge bg-info ms-2"
                  >Manual</span
                >
              </div>
              <div
                class="text-truncate flex-grow-1 text-center"
                :data-testid="'span-transaction-timestamp-' + index"
              >
                <span v-if="groupItem.transactionSummary">{{ groupItem.transactionSummary }}</span>
                <template v-else>{{
                  groupItem.description !== '' ? groupItem.description : groupItem.transactionMemo
                }}</template>
              </div>
              <div
                class="flex-shrink-0 text-start"
                style="width: 11rem"
                :data-testid="'span-transaction-valid-start-' + index"
              >
                <DateTimeString :date="groupItem.validStart" compact wrap />
              </div>
              <div class="d-flex flex-shrink-0 align-items-center gap-3 ms-3">
                <AppButton
                  type="button"
                  size="small"
                  color="borderless"
                  @click="handleDuplicateGroupItem(index)"
                  class="min-w-unset"
                  aria-label="Duplicate Transaction"
                  data-bs-toggle="tooltip"
                  data-bs-placement="top"
                  data-bs-title="Duplicate Transaction"
                  :data-testid="'button-transaction-duplicate-' + index"
                  log-label="duplicate-group-transaction"
                  :log-metadata="{
                    seq: groupItem.seq,
                    type: groupItem.type,
                    transactionId: groupItemTransactionIds.get(groupItem.rowKey),
                  }"
                >
                  <span class="bi bi-copy" aria-hidden="true"></span>
                </AppButton>
                <AppButton
                  type="button"
                  color="primary"
                  style="min-width: 6rem"
                  :data-testid="'button-transaction-edit-' + index"
                  @click="handleEditGroupItem(index, groupItem.type)"
                  log-label="edit-group-transaction"
                  :log-metadata="{
                    seq: groupItem.seq,
                    type: groupItem.type,
                    transactionId: groupItemTransactionIds.get(groupItem.rowKey),
                  }"
                >
                  Edit
                </AppButton>
                <AppButton
                  type="button"
                  size="small"
                  color="danger"
                  @click="handleDeleteGroupItem(index)"
                  class="min-w-unset"
                  aria-label="Delete Transaction"
                  data-bs-toggle="tooltip"
                  data-bs-placement="top"
                  data-bs-title="Delete Transaction"
                  :data-testid="'button-transaction-delete-' + index"
                  log-label="delete-group-transaction"
                  :log-metadata="{
                    seq: groupItem.seq,
                    type: groupItem.type,
                    transactionId: groupItemTransactionIds.get(groupItem.rowKey),
                  }"
                >
                  <span class="bi bi-trash" aria-hidden="true"></span>
                </AppButton>
              </div>
            </div>
          </div>
        </div>
        <template v-if="groupEmpty">
          <div class="fill-remaining flex-centered">
            <EmptyTransactions :mode="'create-group'" />
          </div>
        </template>
      </form>

      <TransactionSelectionModal
        v-if="isTransactionSelectionModalShown"
        v-model:show="isTransactionSelectionModalShown"
        group
        :initial-valid-start="transactionGroup.nextValidStart"
      />
      <TransactionGroupProcessor
        ref="transactionGroupProcessor"
        :on-close-success-modal-click="handleClose"
        :on-executed="handleExecuted"
        :on-submitted="handleSubmit"
        @abort="updateValidStarts = true"
      >
        <template #successHeading>Transaction Group Executed Successfully</template>
      </TransactionGroupProcessor>
    </div>

    <SaveTransactionGroupModal :save-transaction-group="saveTransactionGroup" />

    <AppModal
      :show="wantToDeleteModalShown"
      :close-on-click-outside="false"
      :close-on-escape="false"
      class="small-modal"
    >
      <form class="text-center p-4" @submit.prevent="wantToDeleteModalShown = false">
        <div class="text-start">
          <i
            class="bi bi-x-lg cursor-pointer"
            @click="wantToDeleteModalShown = false"
            v-log-click="'dismiss-empty-group-modal'"
          ></i>
        </div>
        <h2 class="text-title text-semi-bold mt-3">Group Contains No Transactions</h2>
        <p class="text-small text-secondary mt-3">Would you like to delete this group?</p>

        <hr class="separator my-5" />

        <div class="flex-between-centered gap-4">
          <AppButton
            color="borderless"
            data-testid="button-delete-group-modal"
            type="button"
            @click="handleDelete"
            log-label="delete-group"
            :log-metadata="{ groupId: route.query.id }"
          >
            Delete Group
          </AppButton>
          <AppButton color="primary" data-testid="button-continue-editing" type="submit">
            Continue Editing
          </AppButton>
        </div>
      </form>
    </AppModal>
    <AppModal
      :show="showAreYouSure"
      :close-on-click-outside="false"
      :close-on-escape="false"
      class="small-modal"
    >
      <div class="text-center p-4">
        <div class="text-start">
          <i
            class="bi bi-x-lg cursor-pointer"
            @click="showAreYouSure = false"
            v-log-click="'dismiss-delete-all-modal'"
          ></i>
        </div>
        <h2 class="text-title text-semi-bold mt-3">
          Are you sure you want to delete all transactions?
        </h2>
        <hr class="separator my-5" />

        <div class="flex-between-centered gap-4">
          <AppButton
            color="borderless"
            type="button"
            @click="handleCancelDeleteAll"
            log-label="cancel-delete-all-group-items"
          >
            Cancel</AppButton
          >
          <AppButton
            color="danger"
            type="button"
            @click="handleConfirmDeleteAll"
            class="text-danger"
            data-testid="button-confirm-delete-all"
            log-label="confirm-delete-all-group-items"
            :log-metadata="{ itemCount: transactionGroup.groupItems.length }"
          >
            Confirm</AppButton
          >
        </div>
      </div>
    </AppModal>
    <ImportCSVController
      v-model:activate="importCsvStarted"
      v-model:description="groupDescription"
      :callback="didImportCsv"
      :selected-file="selectedFile"
    />
  </div>
</template>
