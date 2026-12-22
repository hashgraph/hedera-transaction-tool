<script setup lang="ts">
import { freeze } from '@renderer/services/transactionService';
import type { IAdHocReviewers } from '@shared/interfaces';
import type { GroupItem } from '@renderer/stores/storeTransactionGroup';
import {
  addObservers,
  type ApiGroupItem,
  type IGroup,
} from '@renderer/services/organization';
import { FEATURE_REVIEWER_ENABLED } from '@shared/constants';
import { TransactionRequest, type Handler, type Processable } from '..';

import { ref } from 'vue';
import { Transaction, FileUpdateTransaction, Hbar, Key } from '@hiero-ledger/sdk';

import useUserStore from '@renderer/stores/storeUser';
import useNetworkStore from '@renderer/stores/storeNetwork';

import usePersonalPassword from '@renderer/composables/usePersonalPassword';
import { ToastManager } from '@renderer/utils/ToastManager';
import { reviewGroupAsCreatorAndNotify } from '@renderer/services/reviewGroupAsCreatorAndNotify';

import { decryptPrivateKey, flattenKeyList } from '@renderer/services/keyPairService';
import {
  getTransactionGroupById,
  submitTransactionGroup,
} from '@renderer/services/organization/transactionGroup';

import {
  assertIsLoggedInOrganization,
  assertUserLoggedIn,
  isLoggedInOrganization,
  safeAwait,
  uint8ToHex,
} from '@renderer/utils';
import {
  createFileAppendTransaction,
  getPrivateKey,
  getMaxTransactionSizeForTransaction,
  getMaxChunkSize,
} from '@renderer/utils/sdk';
import { getTransactionType } from '@renderer/utils/sdk/transactions';

/* Constants */
const FIRST_CHUNK_SIZE_BYTES = 100;

/* Props */
const props = defineProps<{
  observers: number[];
  // Applied to every generated item so the whole upload is reviewed.
  adHocReviewers?: IAdHocReviewers | null;
}>();

/* Emits */
const emit = defineEmits<{
  (event: 'transaction:group:submit:success', id: number): void;
  (event: 'transaction:group:submit:fail', error: unknown): void;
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

/* State */
const nextHandler = ref<Handler | null>(null);

/* Actions */
function setNext(next: Handler) {
  nextHandler.value = next;
}

async function handle(req: Processable) {
  if (!(req instanceof TransactionRequest)) {
    await nextHandler.value?.handle(req);
    return;
  }

  const transaction = Transaction.fromBytes(req.transactionBytes);
  const size = transaction.toBytes().length;
  const sizeBufferBytes = 200;
  // HIP-1300: privileged fee payers (0.0.2, 0.0.42-0.0.799) get a 128 KB limit
  // and should NOT be split into chunks when under that limit.
  const maxSize = getMaxTransactionSizeForTransaction(transaction);

  if (
    !isLoggedInOrganization(user.selectedOrganization) ||
    !(transaction instanceof FileUpdateTransaction) ||
    size <= maxSize - sizeBufferBytes ||
    !transaction.contents
  ) {
    await nextHandler.value?.handle(req);
    return;
  }

  try {
    emit('loading:begin');
    const groupItems = createGroupItems(transaction, req.transactionKey);
    await signGroupItems(groupItems);
  } finally {
    emit('loading:end');
  }
}

/* Functions */

function createAppendTransaction(originalTransaction: FileUpdateTransaction) {
  if (!originalTransaction.contents) throw new Error('Transaction content is missing');

  const payerId = originalTransaction.transactionId?.accountId?.toString();
  const validStart = originalTransaction.transactionId?.validStart?.toDate();
  if (!payerId) throw new Error('Transaction payer ID is missing');
  if (!validStart) throw new Error('Transaction valid start is missing');

  const fileId = originalTransaction.fileId;
  if (!fileId) throw new Error('File ID is missing');

  // HIP-1300: payer-aware chunk size. Privileged payers (0.0.2, 0.0.42-0.0.799)
  // get a 128 KB transaction limit, so we can pack each File Append chunk close
  // to that ceiling instead of the legacy 2 KB. For normal payers we still use
  // most of the 6 KB envelope. Reducing the number of internal chunks avoids
  // the partial-upload failure mode where many sub-calls can't all execute
  // within a single transaction's valid window. `getMaxChunkSize` subtracts a
  // reserve for protobuf/signature overhead.
  const chunkSize = getMaxChunkSize(
    originalTransaction.transactionId?.accountId ?? null,
  );

  return createFileAppendTransaction({
    payerId,
    validStart: new Date(validStart.getTime() + 10),
    maxTransactionFee: originalTransaction.maxTransactionFee || new Hbar(2),
    transactionMemo: originalTransaction.transactionMemo,
    fileId: fileId.toString(),
    contents: originalTransaction.contents.slice(FIRST_CHUNK_SIZE_BYTES),
    chunkSize,
    maxChunks: 99999,
  });
}

function createGroupItem(transaction: Transaction, transactionKey: Key, seq: string): GroupItem {
  const payerId = transaction.transactionId?.accountId?.toString();
  const validStart = transaction.transactionId?.validStart?.toDate();
  if (!payerId || !validStart) {
    throw new Error('Transaction ID is missing');
  }
  const transactionBytes = transaction.toBytes();

  return {
    adHocReviewers: props.adHocReviewers,
    description: '',
    keyList: flattenKeyList(transactionKey).map(pk => pk.toStringRaw()),
    observers: props.observers,
    payerAccountId: payerId,
    seq,
    transactionBytes: transactionBytes,
    type: getTransactionType(transaction),
    validStart: validStart,
  };
}

function createGroupItems(originalTransaction: FileUpdateTransaction, transactionKey: Key) {
  if (!originalTransaction.contents) throw new Error('Transaction content is missing');

  const t0 = Transaction.fromBytes(originalTransaction.toBytes()) as FileUpdateTransaction;
  t0.setContents(originalTransaction.contents.slice(0, FIRST_CHUNK_SIZE_BYTES));
  const t1 = createAppendTransaction(originalTransaction);
  const updateItem = createGroupItem(t0, transactionKey, '0');
  const appendItem = createGroupItem(t1, transactionKey, '1');
  return [updateItem, appendItem];
}

async function signGroupItems(groupItems: GroupItem[]) {
  assertUserLoggedIn(user.personal);
  const personalPassword = getPassword(signGroupItems.bind(null, groupItems), {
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
    personalPassword,
  );
}

async function submitGroup(
  groupItems: GroupItem[],
  signature: string[],
  keyToSignWith: string,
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
      'Automatically created group for large file update',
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
    group.groupItems.map(groupItem => addObservers(serverUrl, groupItem.transactionId, props.observers)),
  );
}

/* Expose */
defineExpose({
  handle,
  setNext,
});
</script>
<template>
  <div></div>
</template>
