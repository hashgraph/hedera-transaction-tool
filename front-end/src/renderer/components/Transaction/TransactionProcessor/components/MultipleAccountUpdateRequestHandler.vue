<script setup lang="ts">
import { freeze } from '@renderer/services/transactionService';
import {
  MultipleAccountUpdateRequest,
  TransactionRequest,
  type Handler,
  type Processable,
} from '..';
import type { IAdHocReviewers } from '@shared/interfaces';
import type { GroupItem } from '@renderer/stores/storeTransactionGroup';
import type { ApiGroupItem, IGroup } from '@renderer/services/organization';

import { ref } from 'vue';
import {
  AccountUpdateTransaction,
  TransactionResponse,
  TransactionReceipt,
  Hbar,
  AccountId,
  Transaction,
} from '@hiero-ledger/sdk';
import { useRouter } from 'vue-router';

import useUserStore from '@renderer/stores/storeUser';
import useNetworkStore from '@renderer/stores/storeNetwork';

import usePersonalPassword from '@renderer/composables/usePersonalPassword';
import { ToastManager } from '@renderer/utils/ToastManager';
import { reviewGroupAsCreatorAndNotify } from '@renderer/services/reviewGroupAsCreatorAndNotify';

import { decryptPrivateKey, flattenKeyList } from '@renderer/services/keyPairService';
import {
  submitTransactionGroup,
  getTransactionGroupById,
  addObservers,
} from '@renderer/services/organization';
import { FEATURE_REVIEWER_ENABLED } from '@shared/constants';

import {
  assertIsLoggedInOrganization,
  assertUserLoggedIn,
  isAccountId,
  isLoggedInOrganization,
  safeAwait,
  uint8ToHex,
} from '@renderer/utils';
import {
  createTransactionId,
  getPrivateKey,
  type TransactionCommonData,
} from '@renderer/utils/sdk';

import SignPersonalRequestHandler from './SignPersonalRequestHandler.vue';
import ExecutePersonalRequestHandler from './ExecutePersonalRequestHandler.vue';

import { assertHandlerExists } from '..';
import { getTransactionType } from '@renderer/utils/sdk/transactions';

/* Props */
const props = defineProps<{
  observers: number[];
  // Applied to every generated item. The groups each account auto-matches are assigned by the
  // back-end on create.
  adHocReviewers?: IAdHocReviewers | null;
}>();

/* Emits */
const emit = defineEmits<{
  (event: 'transaction:group:submit:success', id: number): void;
  (event: 'transaction:group:submit:fail', error: unknown): void;
  (event: 'transaction:sign:begin'): void;
  (event: 'transaction:sign:success'): void;
  (event: 'transaction:sign:fail'): void;
  (
    event: 'transaction:executed',
    success: boolean,
    response: TransactionResponse | null,
    receipt: TransactionReceipt | null,
  ): void;
  (event: 'transaction:stored', id: string): void;
  (event: 'loading:begin'): void;
  (event: 'loading:end'): void;
}>();

/* Injected */
const toastManager = ToastManager.inject();

/* Stores */
const user = useUserStore();
const network = useNetworkStore();

/* Composables */
const { getPassword, passwordModalOpened } = usePersonalPassword();
const router = useRouter();

/* State */
const signPersonalHandler = ref<InstanceType<typeof SignPersonalRequestHandler> | null>(null);
const executePersonalHandler = ref<InstanceType<typeof ExecutePersonalRequestHandler> | null>(null);
const nextHandler = ref<Handler | null>(null);
const personalItemsIndex = ref<number>(0);
const groupItems = ref<GroupItem[]>([]);

const request = ref<MultipleAccountUpdateRequest | null>(null);

/* Actions */
function setNext(next: Handler) {
  nextHandler.value = next;
}

async function handle(req: Processable) {
  if (!(req instanceof MultipleAccountUpdateRequest)) {
    nextHandler.value?.handle(req);
    return;
  }

  reset();
  request.value = req;

  buildChain();

  groupItems.value = createGroupItems();

  if (isLoggedInOrganization(user.selectedOrganization)) {
    await processOrganization(groupItems.value, req.description);
  } else {
    await processPersonal();
  }
}

/* Handlers */
const handleSignBegin = async () => emit('transaction:sign:begin');
const handleSignSuccess = async () => emit('transaction:sign:success');
const handleSignFail = async () => emit('transaction:sign:fail');

const handleTransactionExecuted = async (
  success: boolean,
  response: TransactionResponse | null,
  receipt: TransactionReceipt | null,
) => {
  if (!success) {
    emit('transaction:executed', success, response, receipt);
    return;
  }

  if (!receipt) throw new Error('Receipt is missing');

  personalItemsIndex.value++;

  if (personalItemsIndex.value >= groupItems.value.length) {
    await router.push('/transactions?tab=History');
    return;
  }

  await processPersonal();
};

/* Functions */
function buildChain() {
  assertHandlerExists<typeof SignPersonalRequestHandler>(
    signPersonalHandler.value,
    'Sign Personal',
  );
  assertHandlerExists<typeof ExecutePersonalRequestHandler>(
    executePersonalHandler.value,
    'Execute Personal',
  );

  signPersonalHandler.value.setNext(executePersonalHandler.value);
}

function createGroupItems() {
  if (!request.value) {
    throw new Error('Request is missing');
  }
  return request.value.accountIds.map((acc, i) => createGroupItem(acc, i));
}

function createGroupItem(accountId: string, seq: number): GroupItem {
  if (!request.value) {
    throw new Error('Request is missing');
  }

  if (!request.value.payerId) {
    throw new Error('Payer ID is missing');
  }

  if (!request.value.baseValidStart) {
    throw new Error('Valid start is missing');
  }

  if (!request.value.maxTransactionFee) {
    throw new Error('Max transaction fee is missing');
  }

  accountId = AccountId.fromString(accountId).toString();

  const validStartSeq = new Date(request.value.baseValidStart.getTime() + seq);

  const commonData: TransactionCommonData = {
    payerId: request.value.payerId,
    validStart: validStartSeq,
    maxTransactionFee: request.value.maxTransactionFee as Hbar,
    transactionMemo: '',
  };

  const transaction = new AccountUpdateTransaction();
  const payer = request.value.accountIsPayer ? accountId : commonData.payerId;
  if (isAccountId(payer)) {
    transaction.setTransactionId(createTransactionId(payer, commonData.validStart));
  }

  if (isAccountId(accountId)) {
    transaction.setAccountId(accountId);
  }

  transaction.setTransactionValidDuration(180);
  transaction.setMaxTransactionFee(commonData.maxTransactionFee);
  transaction.setKey(request.value.key);

  return {
    description: '',
    keyList: flattenKeyList(request.value.getAccountIdTransactionKey(accountId)).map(pk =>
      pk.toStringRaw(),
    ),
    observers: props.observers,
    adHocReviewers: props.adHocReviewers,
    payerAccountId: request.value.accountIsPayer ? accountId : commonData.payerId,
    seq: seq.toString(),
    transactionBytes: transaction.toBytes(),
    type: getTransactionType(transaction),
    validStart: commonData.validStart,
  };
}

async function processOrganization(items: GroupItem[], description: string) {
  try {
    emit('loading:begin');
    await signGroupItems(items, description);
  } finally {
    emit('loading:end');
  }
}

async function processPersonal() {
  if (!request.value) {
    throw new Error('Request is missing');
  }

  if (personalItemsIndex.value >= groupItems.value.length) {
    return;
  }

  const currentItem = groupItems.value[personalItemsIndex.value];
  const accountId = request.value.accountIds[personalItemsIndex.value];

  const transactionRequest = TransactionRequest.fromData({
    transactionBytes: currentItem.transactionBytes,
    transactionKey: request.value?.getAccountIdTransactionKey(accountId),
    name: currentItem.type,
    description: currentItem.description,
    submitManually: false,
    reminderMillisecondsBefore: null,
  });

  await startChain(transactionRequest);
}

async function signGroupItems(groupItems: GroupItem[], description: string) {
  assertUserLoggedIn(user.personal);
  const personalPassword = getPassword(signGroupItems.bind(null, groupItems, description), {
    subHeading: 'Enter your application password to sign as a creator',
  });
  if (passwordModalOpened(personalPassword)) return;

  const keyToSignWith = user.keyPairs[0].public_key;
  const privateKeyRaw = await decryptPrivateKey(user.personal.id, personalPassword, keyToSignWith);
  const privateKey = getPrivateKey(keyToSignWith, privateKeyRaw);

  /* Freezes each transaction so the creator signs the exact bytes the server will store */
  const frozenItems: GroupItem[] = [];
  for (const item of groupItems) {
    frozenItems.push({ ...item, transactionBytes: await freeze(item.transactionBytes) });
  }

  await submitGroup(
    frozenItems,
    frozenItems.map(g => uint8ToHex(privateKey.sign(g.transactionBytes))),
    keyToSignWith,
    description,
    personalPassword,
  );
}

async function submitGroup(
  groupItems: GroupItem[],
  signature: string[],
  keyToSignWith: string,
  description: string,
  personalPassword: string | null,
) {
  assertIsLoggedInOrganization(user.selectedOrganization);

  const apiGroupItems: ApiGroupItem[] = [];
  for (const [i, groupItem] of groupItems.entries()) {
    const transaction = Transaction.fromBytes(groupItem.transactionBytes);
    apiGroupItems.push({
      seq: i,
      transaction: {
        name: transaction.transactionMemo || `New ${getTransactionType(transaction)}`,
        description: transaction.transactionMemo || '',
        transactionBytes: uint8ToHex(groupItems[i].transactionBytes),
        mirrorNetwork: network.network,
        signature: signature[i],
        creatorKeyId:
          user.selectedOrganization.userKeys.find(k => k.publicKey === keyToSignWith)?.id || -1,
        // With the reviewer feature on, observers are sent in the create request itself.
        ...(FEATURE_REVIEWER_ENABLED
          ? {
              reviewers: groupItem.adHocReviewers ?? undefined,
              observerUsers: props.observers.map(userId => ({ userId })),
            }
          : {}),
      },
    });
  }

  try {
    const { id } = await submitTransactionGroup(
      user.selectedOrganization.serverUrl,
      description || 'Automatically created group for multiple accounts update',
      false,
      true,
      apiGroupItems,
    );
    if (FEATURE_REVIEWER_ENABLED) {
      await reviewGroupAsCreatorAndNotify({
        user,
        toastManager,
        groupId: id,
        personalPassword,
        sentBytes: groupItems.map(g => g.transactionBytes),
      });
    } else {
      const group = await getTransactionGroupById(user.selectedOrganization.serverUrl, id, false);
      await safeAwait(submitObservers(group));
    }
    emit('transaction:group:submit:success', id);
  } catch (error) {
    emit('transaction:group:submit:fail', error);
    throw error;
  }
}

// Legacy path (reviewer feature off): observers are uploaded after the group is created.
async function submitObservers(group: IGroup) {
  assertIsLoggedInOrganization(user.selectedOrganization);
  const serverUrl = user.selectedOrganization.serverUrl;

  if (!props.observers || props.observers.length === 0) return;

  await Promise.allSettled(
    group.groupItems.map(groupItem =>
      addObservers(serverUrl, groupItem.transactionId, props.observers),
    ),
  );
}

async function startChain(req: TransactionRequest) {
  assertHandlerExists<typeof SignPersonalRequestHandler>(
    signPersonalHandler.value,
    'Sign Personal',
  );
  await signPersonalHandler.value.handle(req);
}

function reset() {
  request.value = null;
}

/* Expose */
defineExpose({
  handle,
  setNext,
});
</script>
<template>
  <!-- Handler #2: Sign in Personal -->
  <SignPersonalRequestHandler
    ref="signPersonalHandler"
    @transaction:sign:begin="handleSignBegin"
    @transaction:sign:success="handleSignSuccess"
    @transaction:sign:fail="handleSignFail"
  />

  <!-- Handler #3: Execute Personal -->
  <ExecutePersonalRequestHandler
    ref="executePersonalHandler"
    @transaction:executed="handleTransactionExecuted"
  />
</template>
