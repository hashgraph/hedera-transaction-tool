<script lang="ts" generic="T extends Transaction, D extends Record<string, unknown>" setup>
import type { IAdHocReviewers, IReviewerPreviewMember } from '@shared/interfaces';
import {
  getTransactionCommonData,
  hasStartTimestampChanged,
  type TransactionCommonData,
  transactionsDataMatch,
  validate100CharInput,
} from '@renderer/utils/sdk';
import TransactionProcessor, {
  CustomRequest,
  type ExecutedData,
  type ExecutedSuccessData,
  TransactionRequest,
} from '@renderer/components/Transaction/TransactionProcessor';

import { computed, onMounted, reactive, ref, toRaw, watch } from 'vue';
import {
  Hbar,
  KeyList,
  NodeCreateTransaction,
  RegisteredNodeCreateTransaction,
  Timestamp,
  Transaction,
} from '@hiero-ledger/sdk';

import useUserStore from '@renderer/stores/storeUser';
import useNetworkStore from '@renderer/stores/storeNetwork';

import { ToastManager } from '@renderer/utils/ToastManager';
import useAccountId from '@renderer/composables/useAccountId';
import useLoader from '@renderer/composables/useLoader';
import useReviewerPreview from '@renderer/composables/useReviewerPreview';

import {
  assertUserLoggedIn,
  getErrorMessage,
  isAccountId,
  isLoggedInOrganization,
  uint8ToHex,
} from '@renderer/utils';
import { FEATURE_REVIEWER_ENABLED } from '@shared/constants';
import { getPropagationButtonLabel } from '@renderer/utils/transactions';

import AppInput from '@renderer/components/ui/AppInput.vue';

import BaseTransactionModal from '@renderer/components/Transaction/Create/BaseTransaction/BaseTransactionModal.vue';
import TransactionHeaderControls from '@renderer/components/Transaction/TransactionHeaderControls.vue';
import TransactionInfoControls from '@renderer/components/Transaction/TransactionInfoControls.vue';
import TransactionIdControls from '@renderer/components/Transaction/TransactionIdControls.vue';
import BaseDraftLoad, {
  type TransactionCtor,
} from '@renderer/components/Transaction/Create/BaseTransaction/BaseDraftLoad.vue';
import BaseGroupHandler from '@renderer/components/Transaction/Create/BaseTransaction/BaseGroupHandler.vue';
import BaseObserverData from '@renderer/components/Transaction/Create/BaseTransaction/BaseObserverData.vue';
import BaseReviewerPreview from '@renderer/components/Transaction/Create/BaseTransaction/BaseReviewerPreview.vue';
import { getTransactionType } from '@renderer/utils/sdk/transactions';
import { AppCache } from '@renderer/caches/AppCache.ts';
import useNextTransactionV2, {
  type TransactionNodeId,
} from '@renderer/stores/storeNextTransactionV2.ts';
import { useRoute, useRouter } from 'vue-router';
import { addDraft, serializeDraftReviewerData, updateDraft } from '@renderer/services/transactionDraftsService';

/* Types */
export type CreateTransactionFunc<T> = (commonData: TransactionCommonData) => T;
export type GetAllData<T, D> = (transaction: T) => D;

/* Props */
const { createTransaction, preCreateAssert, customRequest, getAllData } = defineProps<{
  transactionCtor: TransactionCtor<T>;
  createTransaction: CreateTransactionFunc<T>;
  getAllData: GetAllData<T, D>;
  preCreateAssert?: () => boolean | void | Promise<boolean | void>;
  createDisabled?: boolean;
  customRequest?: CustomRequest;
}>();

/* Emits */
const emit = defineEmits<{
  (event: 'executed', data: ExecutedData): void;
  (event: 'executed:success', data: ExecutedSuccessData): void;
  (event: 'submitted', id: number, body: string): void;
  (event: 'group:submitted', id: number): void;
  (event: 'draft-loaded', transaction: T): void;
  (event: 'payer-id-changed', payerId: string | null): void;
}>();

/* Stores */
const user = useUserStore();
const network = useNetworkStore();
const nextTransaction = useNextTransactionV2();

/* Composables */
const router = useRouter();
const route = useRoute();
const toastManager = ToastManager.inject();
const payerData = useAccountId();
const withLoader = useLoader();

/* Injected */
const appCache = AppCache.inject();

/* State */
const transactionProcessor = ref<InstanceType<typeof TransactionProcessor> | null>(null);
const baseGroupHandlerRef = ref<InstanceType<typeof BaseGroupHandler> | null>(null);

const name = ref('');
const description = ref('');
const submitManually = ref(false);
const reminder = ref<number | null>(null);
const isDraftSaved = ref(false);

// Seed the valid start from the `initialValidStart` query param (epoch ms),
// passed when creating a transaction from the group page so the new item
// defaults to just after the group's latest item (a unique next timestamp).
// Draft/group-edit loads overwrite this later via getTransactionCommonData.
function getInitialValidStart(): Date {
  const param = route.query.initialValidStart?.toString();
  if (param) {
    const ms = Number(param);
    if (!Number.isNaN(ms)) return new Date(ms);
  }
  return new Date();
}

const data = reactive<TransactionCommonData>({
  payerId: '',
  validStart: getInitialValidStart(),
  maxTransactionFee: new Hbar(2),
  transactionMemo: '',
});

const observers = ref<number[]>([]);

// Ad-hoc reviewers added on top of the auto-matched groups. A null threshold means "everyone".
const adHocMembers = ref<IReviewerPreviewMember[]>([]);
const adHocThreshold = ref<number | null>(null);

const isProcessed = ref(false);
const groupActionTaken = ref(false);
const memoError = ref(false);
const initialTransaction = ref<T | null>(null);
const initialDescription = ref('');
const initialSubmitManually = ref(false);
const transactionKey = ref<KeyList>(new KeyList([]));

// Id of the bytes most recently handed to the processor. A duplicate-id retry
// rebuilds the bytes with a new validStart, which `transaction` never sees.
let submittedSdkTransactionId: string | undefined;

const REVIEWER_PREVIEW_IGNORED_FIELDS = ['transactionMemo', 'maxTransactionFee'];

/* Computed */
const transaction = computed(() => createTransaction({ ...data } as TransactionCommonData));

const hasTransactionChanged = computed(() => {
  let result: boolean;

  const now = Timestamp.fromDate(new Date());
  const initialValidStart = initialTransaction.value?.transactionId?.validStart ?? now;
  const validStart = transaction.value.transactionId?.validStart ?? now;

  if (initialTransaction.value) {
    if (
      initialValidStart.compare(validStart) !== 0 &&
      (initialValidStart.compare(now) > 0 || validStart.compare(now) > 0)
    ) {
      result = true; // validStart was updated
    } else if (hasStartTimestampChanged(initialTransaction.value, transaction.value, now)) {
      result = true; // startTimestamp was manually updated to a future time
    } else {
      // whether tx data match, excluding validStart, startTimestamp and expirationTime
      const initialData = getAllData(initialTransaction.value);
      const currentData = getAllData(transaction.value);
      result = !transactionsDataMatch(initialData, currentData);
    }
  } else {
    result = true; // initialTransaction is not yet initialized
  }
  return result;
});

// The transaction as it would be submitted, or null when it can't be built yet or the reviewer
// preview doesn't apply (feature off, or a custom request that is processed as a group).
const reviewerPreviewBytesHex = computed(() => {
  if (!FEATURE_REVIEWER_ENABLED || customRequest) return null;
  try {
    return uint8ToHex(transaction.value.toBytes());
  } catch {
    return null;
  }
});

// Drives when the preview is re-asked. The transaction bytes change every second (the valid start
// follows the clock) and on memo/fee edits, none of which affect which reviewers match, so it only
// advances when some other field of the form data changed.
const reviewerPreviewMatchKey = ref<string | null>(null);

const adHocReviewers = computed(() =>
  adHocMembers.value.length > 0
    ? {
        members: adHocMembers.value,
        // Always sent explicitly; "everyone" is the default the creator sees.
        threshold: adHocThreshold.value ?? adHocMembers.value.length,
      }
    : null,
);

const hasDescriptionChanged = computed(() => {
  return description.value !== toRaw(initialDescription.value);
});

const hasSubmitManuallyChanged = computed(
  () => submitManually.value !== initialSubmitManually.value,
);

const reviewerDataKey = computed(() =>
  JSON.stringify({ observers: observers.value, adHocReviewers: adHocReviewers.value }),
);
const initialReviewerData = ref(reviewerDataKey.value);

const hasReviewerDataChanged = computed(() => reviewerDataKey.value !== initialReviewerData.value);

const hasDataChanged = computed(
  () =>
    hasTransactionChanged.value ||
    hasDescriptionChanged.value ||
    hasSubmitManuallyChanged.value ||
    hasReviewerDataChanged.value,
);

const isNodeCreationPrivRequired = computed(() => {
  return (
    initialTransaction.value instanceof NodeCreateTransaction ||
    initialTransaction.value instanceof RegisteredNodeCreateTransaction
  );
});

const payerInfo = computed(() => {
  return {
    payerId: payerData.accountId.value,
    isValid: payerData.isValid.value,
    key: payerData.key.value,
    accountInfo: payerData.accountInfo.value,
  };
});

const reviewerPreview = useReviewerPreview({
  bytesHex: reviewerPreviewBytesHex,
  matchKey: reviewerPreviewMatchKey,
  enabled: FEATURE_REVIEWER_ENABLED,
});

/* Handlers */
const handleDraftLoaded = async (
  transaction: T,
  loadedDescription: string,
  loadedSubmitManually = false,
  loadedObservers: number[] = [],
  loadedAdHocReviewers: IAdHocReviewers | null = null,
): Promise<void> => {
  initialTransaction.value = transaction;
  description.value = loadedDescription;
  initialDescription.value = loadedDescription;
  submitManually.value = loadedSubmitManually;
  initialSubmitManually.value = loadedSubmitManually;
  applyReviewerData(loadedObservers, loadedAdHocReviewers);

  const txData = getTransactionCommonData(transaction);
  payerData.accountId.value = txData.payerId;
  Object.assign(data, txData);

  emit('draft-loaded', transaction);
};

const handleCreate = async () => {
  basePreCreateAssert();
  if ((await Promise.resolve(preCreateAssert?.())) === false) return;

  const capturedData = { ...data } as TransactionCommonData;
  // Build the initial transaction once so the retry path can anchor on the
  // validStart that createTransactionId actually used — including its
  // "clamp expired validStart to now" normalization. Deriving offsets from
  // the raw capturedData.validStart would skip that clamp and could submit
  // retries with an already-expired validStart.
  const initialTx = createTransaction(capturedData);
  const initialTxId = initialTx.transactionId;
  submittedSdkTransactionId = undefined;
  const baseValidStart = initialTxId?.validStart ?? null;
  const payerAccountId = initialTxId?.accountId ?? null;

  const bytesFactory =
    baseValidStart && payerAccountId
      ? (nanoOffset: number): Uint8Array => {
          if (nanoOffset === 0) {
            submittedSdkTransactionId = initialTxId?.toString();
            return initialTx.toBytes();
          }
          // Offset through the data: createTransaction already locked the id
          // list, so setTransactionId on its result would throw. Anchor on the
          // already-clamped base validStart so the retry can't re-clamp.
          const retryTx = createTransaction({
            ...capturedData,
            validStart: baseValidStart.toDate(),
            validStartNanoOffset: nanoOffset,
          });
          submittedSdkTransactionId = retryTx.transactionId?.toString();
          return retryTx.toBytes();
        }
      : undefined;

  const processable =
    customRequest ||
    TransactionRequest.fromData({
      transactionKey: transactionKey.value,
      transactionBytes: bytesFactory ? bytesFactory(0) : initialTx.toBytes(),
      bytesFactory,
      name: name.value.trim(),
      description: description.value.trim(),
      submitManually: submitManually.value,
      reminderMillisecondsBefore: reminder.value,
    });

  if (processable instanceof CustomRequest) {
    processable.submitManually = submitManually.value;
    processable.reminderMillisecondsBefore = reminder.value;
    processable.payerId = payerData.accountId.value;
    processable.baseValidStart = data.validStart;
    processable.maxTransactionFee = data.maxTransactionFee as Hbar;
    processable.description = description.value;
  }

  await withLoader(
    () =>
      transactionProcessor.value?.process(
        processable,
        observers.value,
        FEATURE_REVIEWER_ENABLED ? adHocReviewers.value : undefined,
      ),
    'Failed to process transaction',
    60 * 1000,
    false,
  );
};

const handleExecuted = async ({ success, response, receipt }: ExecutedData) => {
  isProcessed.value = true;
  if (success && response && receipt) {
    toastManager.success(`${getTransactionType(transaction.value)} Executed`);
    emit('executed:success', { success, response, receipt });
  }
  emit('executed', { success, response, receipt });
};

const handleSubmit = async (id: number, body: string) => {
  isProcessed.value = true;
  const targetNodeId: TransactionNodeId = {
    transactionId: id,
    sdkTransactionId: submittedSdkTransactionId ?? transaction.value.transactionId?.toString(),
  };
  await nextTransaction.routeDown(targetNodeId, [targetNodeId], router, null, true, true);
  emit('submitted', id, body);
};

const handleGroupSubmit = async (id: number) => {
  isProcessed.value = true;
  const targetNodeId: TransactionNodeId = { groupId: id };
  await nextTransaction.routeDown(targetNodeId, [targetNodeId], router, null, true, true);
  emit('group:submitted', id);
};

const handleLocalStored = async (id: string) => {
  const targetNodeId: TransactionNodeId = {
    transactionId: id,
    sdkTransactionId: submittedSdkTransactionId ?? transaction.value.transactionId?.toString(),
  };
  await nextTransaction.routeDown(targetNodeId, [targetNodeId], router, null, true, true);
};

const handleGroupAction = (action: 'add' | 'edit', path?: string) => {
  groupActionTaken.value = true;
  const handle =
    action === 'add'
      ? baseGroupHandlerRef.value?.addGroupItem
      : baseGroupHandlerRef.value?.editGroupItem;
  handle?.(
    description.value,
    payerData.accountId.value,
    data.validStart,
    observers.value,
    FEATURE_REVIEWER_ENABLED ? adHocReviewers.value : null,
    submitManually.value,
    path,
  );
};

function handleFetchedDescription(fetchedDescription: string) {
  description.value = fetchedDescription;
  initialDescription.value = fetchedDescription;
}

function handleFetchedPayerAccountId(fetchedPayerAccountId: string) {
  payerData.accountId.value = fetchedPayerAccountId;
}

// Sets the observers and ad-hoc reviewers from a saved draft or group item, and takes them as the
// baseline for the unsaved-changes check.
function applyReviewerData(fetchedObservers: number[], fetched: IAdHocReviewers | null) {
  observers.value = [...fetchedObservers];
  adHocMembers.value = fetched?.members ?? [];
  adHocThreshold.value = fetched?.threshold ?? null;
  initialReviewerData.value = reviewerDataKey.value;
}

function handleFetchedAdHocReviewers(fetched: IAdHocReviewers | null) {
  applyReviewerData(observers.value, fetched);
}

function handleFetchedObservers(fetched: number[]) {
  applyReviewerData(fetched, adHocReviewers.value);
}

function handleFetchedIsManual(fetchedIsManual: boolean) {
  submitManually.value = fetchedIsManual;
  initialSubmitManually.value = fetchedIsManual;
}

function handleInputValidation(e: Event) {
  const target = e.target as HTMLInputElement;
  try {
    validate100CharInput(target.value, 'Transaction Memo');
    memoError.value = false;
  } catch (error) {
    toastManager.error(getErrorMessage(error, 'Invalid Transaction Memo'));
    memoError.value = true;
  }
}

const saveDraft = async (): Promise<void> => {
  const draftId = route.query.draftId?.toString();
  const transactionBytes = getTransactionBytes();
  if (draftId) {
    // Draft exists => this is an update
    await updateDraft(draftId, {
      transactionBytes: transactionBytes.toString(),
      description: description.value,
      submitManually: submitManually.value,
      ...serializeDraftReviewerData({
        observers: observers.value,
        adHocReviewers: adHocReviewers.value,
      }),
    });
    isDraftSaved.value = true;
    toastManager.success('Draft updated');
  } else {
    // Draft does not exist yet => this is an add
    assertUserLoggedIn(user.personal);
    await addDraft(
      user.personal.id,
      transactionBytes,
      description.value,
      undefined,
      submitManually.value,
      { observers: observers.value, adHocReviewers: adHocReviewers.value },
    );
    isDraftSaved.value = true;
    toastManager.success('Draft saved');
  }
};

const getTransactionBytes = () => {
  const transaction = createTransaction({ ...data } as TransactionCommonData);
  return transaction.toBytes();
};

/* Functions */
function handlePayerIdUpdate(newPayerId: string) {
  payerData.accountId.value = newPayerId;
  data.payerId = newPayerId;
}

function basePreCreateAssert() {
  if (!isAccountId(payerData.accountId.value)) {
    throw new Error('Invalid Payer ID');
  }

  if (!data.validStart) {
    throw new Error('Valid Start is required');
  }

  if (data.maxTransactionFee.toBigNumber().lte(0)) {
    throw new Error('Max Transaction Fee is required');
  }
}

async function updateTransactionKey() {
  try {
    const computedKeys = await appCache.computeSignatureKey(
      transaction.value,
      user.selectedOrganization,
      network.mirrorNodeBaseURL,
    );
    transactionKey.value = new KeyList(computedKeys.signatureKeys);
  } catch {
    transactionKey.value = new KeyList();
  }
}

/* Hooks */
onMounted(async () => {
  // make sure the transaction is fully initialized before taking snapshot when creating from scratch
  await new Promise(resolve => setTimeout(resolve, 500));
  if (initialTransaction.value === null) {
    initialTransaction.value = transaction.value;
  } // else the existing draft has already been read from storage
});

/* Watches */
watch([() => payerData.key.value], updateTransactionKey, { immediate: true });

let lastPreviewData: Record<string, unknown> | null = null;
watch(
  reviewerPreviewBytesHex,
  bytesHex => {
    if (bytesHex === null) {
      lastPreviewData = null;
      reviewerPreviewMatchKey.value = null;
      return;
    }
    // transactionsDataMatch clears the ignored fields in place, hence the fresh getAllData copies.
    if (
      lastPreviewData &&
      transactionsDataMatch(
        lastPreviewData,
        getAllData(transaction.value),
        REVIEWER_PREVIEW_IGNORED_FIELDS,
      )
    ) {
      return;
    }
    lastPreviewData = getAllData(transaction.value);
    reviewerPreviewMatchKey.value = bytesHex;
  },
  { immediate: true },
);

/* Exposes */
defineExpose({
  payerInfo,
  submit: handleCreate,
  updateTransactionKey,
});
</script>
<template>
  <div class="flex-column-100 overflow-hidden">
    <form @submit.prevent="handleCreate" class="flex-column-100">
      <TransactionHeaderControls
        v-model:submit-manually="submitManually"
        v-model:reminder="reminder"
        :valid-start="data.validStart"
        :is-processed="isProcessed"
        :save-draft="saveDraft"
        :description="description"
        :heading-text="getTransactionType(transaction)"
        :create-button-label="
          getPropagationButtonLabel(
            transactionKey,
            user.keyPairs,
            Boolean(user.selectedOrganization),
          )
        "
        :create-button-disabled="
          !payerData.isValid.value || data.maxTransactionFee.toBigNumber().lte(0) || createDisabled
        "
        @add-to-group="handleGroupAction('add')"
        @edit-group-item="handleGroupAction('edit')"
      />

      <hr class="separator my-5" />

      <div class="fill-remaining">
        <TransactionInfoControls v-model:name="name" v-model:description="description" />

        <slot name="entity-nickname" />

        <TransactionIdControls
          class="mt-6"
          :payer-id="payerData.accountId.value"
          @update:payer-id="handlePayerIdUpdate"
          v-model:valid-start="data.validStart"
          v-model:max-transaction-fee="data.maxTransactionFee as Hbar"
          :is-node-creation-priv-required="isNodeCreationPrivRequired"
        />

        <div class="row mt-6">
          <div class="form-group col-8 col-xxxl-6">
            <label class="form-label">Transaction Memo</label>
            <AppInput
              @input="handleInputValidation"
              data-testid="input-transaction-memo"
              v-model="data.transactionMemo"
              :filled="true"
              maxlength="100"
              placeholder="Enter Transaction Memo"
              :class="[memoError ? 'is-invalid' : '']"
            />
          </div>
        </div>

        <hr class="separator my-5" />

        <slot name="default" />

        <BaseObserverData v-model:observers="observers" />

        <div
          v-if="FEATURE_REVIEWER_ENABLED && isLoggedInOrganization(user.selectedOrganization)"
          class="row mt-6"
        >
          <BaseReviewerPreview
            v-model:ad-hoc-members="adHocMembers"
            v-model:ad-hoc-threshold="adHocThreshold"
            :groups="reviewerPreview.groups.value"
            :pending="reviewerPreview.pending.value"
            :failed="reviewerPreview.failed.value"
            :preview-unavailable="Boolean(customRequest)"
          />
        </div>
      </div>
    </form>

    <TransactionProcessor
      ref="transactionProcessor"
      :observers="observers"
      :has-data-changed="hasDataChanged"
      :on-executed="handleExecuted"
      :on-submitted="handleSubmit"
      :on-group-submitted="handleGroupSubmit"
      :on-local-stored="handleLocalStored"
      :save-draft="saveDraft"
    />

    <BaseDraftLoad :transaction-ctor="transactionCtor" @draft-loaded="handleDraftLoaded" />
    <BaseGroupHandler
      ref="baseGroupHandlerRef"
      :create-transaction="() => createTransaction({ ...data } as TransactionCommonData)"
      :transaction-key="transactionKey"
      @fetched-description="handleFetchedDescription"
      @fetched-payer-account-id="handleFetchedPayerAccountId"
      @fetched-is-manual="handleFetchedIsManual"
      @fetched-ad-hoc-reviewers="handleFetchedAdHocReviewers"
      @fetched-observers="handleFetchedObservers"
    />

    <BaseTransactionModal
      :skip="groupActionTaken || isDraftSaved || isProcessed || Boolean(customRequest)"
      @addToGroup="handleGroupAction('add', $event)"
      @editGroupItem="handleGroupAction('edit', $event)"
      :get-transaction="() => createTransaction({ ...data } as TransactionCommonData)"
      :description="description || ''"
      :submit-manually="submitManually"
      :observers="observers"
      :ad-hoc-reviewers="adHocReviewers"
      :has-data-changed="hasDataChanged"
    />
  </div>
</template>
