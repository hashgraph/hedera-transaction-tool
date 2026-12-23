<script setup lang="ts">
import type { SmartContract } from '@prisma/client';
import { type ITransactionFull, TransactionStatus } from '@shared/interfaces';

import { computed, onMounted, ref, watch } from 'vue';

import { ContractExecuteTransaction, Transaction } from '@hiero-ledger/sdk';

import useUserStore from '@renderer/stores/storeUser';
import useNetworkStore from '@renderer/stores/storeNetwork';

import { add, getAll } from '@renderer/services/smartContractsService';
import { isSourcifySupported } from '@renderer/services/sourcifyService';
import type { ResolvedContract } from '@renderer/caches/mirrorNode/VerifiedContractByReferenceCache';
import {
  decodeContractCall,
  decodeContractCallResult,
} from '@renderer/utils/sdk/contractFunctionParams';
import { contractIdToReference, findMatchingSavedContract } from '@renderer/utils/sdk/contractCall';
import { parseStoredAbi, type AbiItem } from '@renderer/utils/sdk/abi';
import { AppCache } from '@renderer/caches/AppCache.ts';

import {
  isUserLoggedIn,
  stringifyHbar,
  uint8ToHex,
  hexToUint8Array,
  safeAwait,
  getErrorMessage,
} from '@renderer/utils';
import { ToastManager } from '@renderer/utils/ToastManager';

import AppButton from '@renderer/components/ui/AppButton.vue';

/* Props */
const props = defineProps<{
  transaction: Transaction;
  organizationTransaction: ITransactionFull | null;
}>();

/* Stores */
const user = useUserStore();
const network = useNetworkStore();

/* Injected */
const contractResultCache = AppCache.inject().mirrorContractResultByTransactionId;
const verifiedContractCache = AppCache.inject().verifiedContractByReference;
const toastManager = ToastManager.inject();

/* State */
const savedContracts = ref<SmartContract[]>([]);
const callResultHex = ref<string | null>(null);
const resultErrorMessage = ref<string | null>(null);
// Live Sourcify lookup, only done when the user has no saved ABI for this contract.
const sourcifyState = ref<'idle' | 'loading' | 'done'>('idle');
const resolvedContract = ref<ResolvedContract | null>(null);
// The lookup itself failed (e.g. offline) - distinct from "looked up, and not verified".
const sourcifyUnavailable = ref(false);
const isSaving = ref(false);
const justSaved = ref(false);

// Bumped whenever the displayed transaction changes, so a result fetch started for a previous
// transaction (e.g. the one shown before Prev/Next paged to a new entry in the external-signing
// transaction browser, which reuses this component instance without remounting it) can't land
// late and overwrite the current transaction's state.
let contractResultGeneration = 0;

/* Computed */
const contractExecuteTransaction = computed(() =>
  props.transaction instanceof ContractExecuteTransaction ? props.transaction : null,
);

// Matches on either identifier form, since a contract targeted by EVM address and the same
// contract saved by its "0.0.X" id (or vice versa) should still resolve to the same ABI.
const matchingContract = computed(() => {
  const contractId = contractExecuteTransaction.value?.contractId;
  return contractId
    ? findMatchingSavedContract(savedContracts.value, contractIdToReference(contractId))
    : null;
});

const liveVerified = computed(() =>
  matchingContract.value ? null : (resolvedContract.value?.verified ?? null),
);

const abi = computed<AbiItem[]>(() =>
  matchingContract.value
    ? parseStoredAbi(matchingContract.value.abi)
    : (liveVerified.value?.abi ?? []),
);

// Where the ABI used for decoding came from - drives the label shown next to the decoded call.
const abiSource = computed<
  | { kind: 'sourcify'; match: 'exact_match' | 'match' }
  | { kind: 'saved-verified' }
  | { kind: 'imported' }
  | null
>(() => {
  if (matchingContract.value) {
    return matchingContract.value.verified ? { kind: 'saved-verified' } : { kind: 'imported' };
  }
  return liveVerified.value ? { kind: 'sourcify', match: liveVerified.value.match } : null;
});

const sourcifyUnsupported = computed(() => !isSourcifySupported(network.network));
const isCheckingSourcify = computed(
  () => !matchingContract.value && sourcifyState.value === 'loading',
);
const canSaveLiveContract = computed(
  () =>
    isUserLoggedIn(user.personal) &&
    !matchingContract.value &&
    liveVerified.value !== null &&
    resolvedContract.value !== null,
);

const decoded = computed(() => {
  const tx = contractExecuteTransaction.value;
  if (!tx?.functionParameters || abi.value.length === 0) {
    return null;
  }
  return decodeContractCall(abi.value, tx.functionParameters);
});

// Shown whenever the decoded view is missing or incomplete, so the signer can always see (and
// independently check) what is being called.
const rawCalldataHex = computed(() => {
  const params = contractExecuteTransaction.value?.functionParameters;
  return params && params.length > 0 ? uint8ToHex(params) : null;
});
// Shown as the 4-byte selector followed by one 32-byte ABI word (64 hex chars) per line - ABI
// encoding pads every value to a full word, so one unbroken string is very hard to read.
const calldataSelector = computed(() => rawCalldataHex.value?.slice(0, 8) ?? '');
const calldataWords = computed(() => rawCalldataHex.value?.slice(8).match(/.{1,64}/g) ?? []);
const showRawCalldata = computed(
  () => rawCalldataHex.value !== null && (!decoded.value || decoded.value.args === null),
);

const decodedResult = computed(() => {
  const tx = contractExecuteTransaction.value;
  if (!tx?.functionParameters || abi.value.length === 0 || !callResultHex.value) {
    return null;
  }
  return decodeContractCallResult(
    abi.value,
    tx.functionParameters,
    hexToUint8Array(callResultHex.value),
  );
});

// '0x' is mirror node's encoding of "no return data" (a void function, or a reverted call) -
// nothing useful to decode or show as raw bytes in that case.
const hasCallResult = computed(() => !!callResultHex.value && callResultHex.value !== '0x');

// A transaction loaded from stored bytes has already round-tripped through protobuf, which has no
// concept of "unset" for a plain numeric field - payableAmount comes back as Hbar(0), not null,
// even for a non-payable call that never set it. A nonzero check is what actually distinguishes a
// call that sent hbar from one that didn't, without re-deriving "is this function payable" from
// the ABI on every render.
const payableAmount = computed(() => {
  const amount = contractExecuteTransaction.value?.payableAmount;
  return amount && amount.toBigNumber().gt(0) ? amount : null;
});

/* Misc */
const detailItemLabelClass = 'text-micro text-semi-bold text-dark-blue';
const detailItemValueClass = 'text-small overflow-hidden mt-1';
const commonColClass = 'col-6 col-lg-5 col-xl-4 col-xxl-3 overflow-hidden py-3';

/* Functions */
async function lookupSourcify(generation: number) {
  const tx = contractExecuteTransaction.value;
  const contractId = tx?.contractId;
  if (!contractId || matchingContract.value || sourcifyUnsupported.value) {
    sourcifyState.value = 'done';
    return;
  }

  sourcifyState.value = 'loading';
  sourcifyUnavailable.value = false;
  const { data, error } = await safeAwait(
    verifiedContractCache.lookup(
      `${network.network}|${contractIdToReference(contractId)}`,
      network.mirrorNodeBaseURL,
    ),
  );

  if (generation !== contractResultGeneration) {
    return;
  }

  resolvedContract.value = data ?? null;
  sourcifyUnavailable.value = Boolean(error);
  sourcifyState.value = 'done';
}

async function handleCopyCalldata() {
  try {
    await navigator.clipboard.writeText(`0x${rawCalldataHex.value}`);
    toastManager.success('Calldata copied to clipboard');
  } catch (error) {
    toastManager.error(getErrorMessage(error, 'Failed to copy calldata to clipboard'));
  }
}

async function handleSaveContract() {
  const resolved = resolvedContract.value;
  const verified = liveVerified.value;
  if (!resolved || !verified || !isUserLoggedIn(user.personal) || isSaving.value) {
    return;
  }

  isSaving.value = true;
  try {
    await add({
      user_id: user.personal.id,
      network: network.network,
      contract_id: resolved.contractId,
      evm_address: resolved.evmAddress,
      nickname: verified.name || resolved.contractId,
      abi: JSON.stringify(verified.abi),
      verified: true,
    });
    // re-read rather than append: the IPC result type isn't a single plain record
    savedContracts.value = await getAll({
      where: { user_id: user.personal.id, network: network.network },
    });
    justSaved.value = true;
    toastManager.success('Smart contract saved!');
  } catch (error) {
    toastManager.error(getErrorMessage(error, 'Failed to save smart contract'));
  } finally {
    isSaving.value = false;
  }
}

async function fetchContractResult(
  payer: string,
  seconds: string,
  nanos: string,
  generation: number,
) {
  const { data } = await safeAwait(
    contractResultCache.lookup(`${payer}-${seconds}-${nanos}`, network.mirrorNodeBaseURL),
  );

  // A newer transaction may have replaced this one (and already reset these refs) while the
  // lookup was in flight - dropping the stale result here is what contractResultGeneration guards.
  if (!data || generation !== contractResultGeneration) {
    return;
  }

  callResultHex.value = data.callResult;
  resultErrorMessage.value = data.errorMessage;
}

// Mirrors AccountDetails.vue's checkAndFetchTransactionInfo: a result only exists once the
// transaction has actually run, so this is skipped for an organization transaction still pending
// approval/execution. For a personal/local transaction (no organizationTransaction) there's no
// such status to gate on here, so the lookup is tried after a short delay instead, to give mirror
// node time to index a call that may have just executed.
async function checkAndFetchContractResult(generation: number) {
  const tx = contractExecuteTransaction.value;
  if (!tx) {
    return;
  }

  const isExecutedOrganizationTransaction = Boolean(
    props.organizationTransaction?.status &&
    [TransactionStatus.EXECUTED, TransactionStatus.FAILED].includes(
      props.organizationTransaction.status,
    ),
  );

  if (!isExecutedOrganizationTransaction && props.organizationTransaction) {
    return;
  }

  const payer = tx.transactionId?.accountId?.toString();
  const seconds = tx.transactionId?.validStart?.seconds?.toString();
  const nanos = tx.transactionId?.validStart?.nanos?.toString();

  if (!payer || !seconds || !nanos) {
    return;
  }

  if (!props.organizationTransaction) {
    setTimeout(async () => await fetchContractResult(payer, seconds, nanos, generation), 1500);
  } else {
    await fetchContractResult(payer, seconds, nanos, generation);
  }
}

/* Hooks */
onMounted(async () => {
  await checkAndFetchContractResult(contractResultGeneration);

  if (isUserLoggedIn(user.personal)) {
    savedContracts.value = await getAll({
      where: {
        user_id: user.personal.id,
        network: network.network,
      },
    });
  }

  await lookupSourcify(contractResultGeneration);
});

/* Watchers */
watch([() => props.transaction, () => props.organizationTransaction], () => {
  const generation = ++contractResultGeneration;
  callResultHex.value = null;
  resultErrorMessage.value = null;
  resolvedContract.value = null;
  sourcifyUnavailable.value = false;
  justSaved.value = false;
  void lookupSourcify(generation);
  setTimeout(async () => await checkAndFetchContractResult(generation), 3000);
});
</script>
<template>
  <div v-if="contractExecuteTransaction" class="mt-5 row flex-wrap">
    <div :class="commonColClass">
      <h4 :class="detailItemLabelClass">Contract ID</h4>
      <p :class="detailItemValueClass" data-testid="p-contract-execute-details-contract-id">
        {{
          contractExecuteTransaction.contractId
            ? contractIdToReference(contractExecuteTransaction.contractId)
            : 'None'
        }}
      </p>
    </div>

    <div v-if="payableAmount" :class="commonColClass">
      <h4 :class="detailItemLabelClass">Payable Amount</h4>
      <p :class="detailItemValueClass" data-testid="p-contract-execute-details-payable-amount">
        {{ stringifyHbar(payableAmount) }}
      </p>
    </div>

    <div class="col-12 py-3">
      <h4 :class="detailItemLabelClass">Function</h4>
      <p
        v-if="decoded"
        :class="detailItemValueClass"
        data-testid="p-contract-execute-details-function"
      >
        {{ decoded.functionName }}({{
          decoded.args
            ? decoded.args.map(a => `${a.type} ${a.name} = ${a.value}`).join(', ')
            : '...'
        }})
      </p>
      <p
        v-if="abiSource && abi.length > 0"
        :class="[
          'text-micro mt-2 ps-3',
          abiSource.kind === 'imported' ? 'text-secondary' : 'text-success',
        ]"
        data-testid="p-contract-execute-details-abi-source"
      >
        <template v-if="abiSource.kind === 'imported'">Decoded with an ABI you imported</template>
        <template v-else>
          <i class="bi bi-patch-check-fill me-1"></i>Verified on Sourcify<template
            v-if="abiSource.kind === 'sourcify'"
          >
            ({{ abiSource.match === 'exact_match' ? 'full match' : 'partial match' }})</template
          >
        </template>
      </p>

      <div v-if="showRawCalldata" data-testid="p-contract-execute-details-raw-calldata">
        <p :class="detailItemValueClass">
          Calldata:
          <i
            class="bi bi-copy cursor-pointer ms-2"
            title="Copy calldata"
            data-testid="button-contract-execute-details-copy-calldata"
            @click="handleCopyCalldata"
          ></i>
        </p>
        <div class="font-monospace text-small text-break mt-1">
          <p class="text-semi-bold" data-testid="p-contract-execute-details-calldata-selector">
            0x{{ calldataSelector }}
          </p>
          <p
            v-for="(word, index) in calldataWords"
            :key="index"
            class="ps-3"
            data-testid="p-contract-execute-details-calldata-word"
          >
            {{ word }}
          </p>
        </div>
        <p
          v-if="decoded && decoded.args === null"
          class="text-micro text-warning ps-3 mt-2"
          data-testid="p-contract-execute-details-args-note"
        >
          Array and tuple arguments aren't decoded yet.
        </p>
      </div>

      <p
        v-if="!decoded && isCheckingSourcify"
        class="text-small text-secondary ps-3 mt-2"
        data-testid="p-contract-execute-details-checking"
      >
        Checking Sourcify...
      </p>
      <p
        v-else-if="!decoded && abi.length === 0"
        class="text-small text-warning ps-3 mt-2"
        data-testid="p-contract-execute-details-no-abi"
      >
        <template v-if="sourcifyUnsupported">
          Sourcify doesn't cover this network - can't decode.
        </template>
        <template v-else-if="sourcifyUnavailable">
          Couldn't check Sourcify - can't decode. Try again later or import the ABI.
        </template>
        <template v-else>
          Not verified on Sourcify - can't decode. Get the ABI from the creator and import it.
        </template>
      </p>
      <p v-else-if="!decoded" class="text-small text-warning ps-3 mt-2">
        No function in the ABI matches this call - check before signing.
      </p>

      <p
        v-if="liveVerified?.isProxy"
        class="text-micro text-warning ps-3 mt-2"
        data-testid="p-contract-execute-details-proxy"
      >
        Proxy contract: this decode may not match the current implementation.
      </p>

      <AppButton
        v-if="canSaveLiveContract && !justSaved"
        color="secondary"
        class="mt-2"
        :loading="isSaving"
        :disabled="isSaving"
        data-testid="button-contract-execute-details-save-contract"
        @click="handleSaveContract"
        >Save to Smart Contracts</AppButton
      >
    </div>

    <div v-if="resultErrorMessage || hasCallResult" class="col-12 py-3">
      <h4 :class="detailItemLabelClass">Result</h4>
      <p
        v-if="resultErrorMessage"
        class="text-small text-pink overflow-hidden mt-1"
        data-testid="p-contract-execute-details-result-error"
      >
        {{ resultErrorMessage }}
      </p>
      <p
        v-else-if="decodedResult?.args"
        :class="detailItemValueClass"
        data-testid="p-contract-execute-details-result"
      >
        {{
          decodedResult.args
            .map(a => `${a.type}${a.name ? ` ${a.name}` : ''} = ${a.value}`)
            .join(', ')
        }}
      </p>
      <p
        v-else
        class="text-micro text-secondary mt-1"
        data-testid="p-contract-execute-details-result-raw"
      >
        Raw result: {{ callResultHex }}
      </p>
    </div>
  </div>
</template>
