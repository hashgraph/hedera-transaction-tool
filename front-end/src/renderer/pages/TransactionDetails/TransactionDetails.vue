<script setup lang="ts">
import type { Transaction } from '@prisma/client';
import {
  type INotificationReceiver,
  type ITransactionFull,
  type ITransactionReviewerListMember,
  NotificationType,
  TransactionStatus,
} from '@shared/interfaces';

import { computed, onBeforeMount, ref, watch, type Ref } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter, type _RouterClassic } from 'vue-router';

import { Transaction as SDKTransaction } from '@hiero-ledger/sdk';
import {
  FEATURE_REVIEWER_ENABLED,
  FEATURE_EXTERNAL_BADGE_ENABLED,
  readyToSignTitle,
  inProgressTitle,
  readyForExecutionTitle,
  readyForReviewTitle,
  TRANSACTION_ACTION,
} from '@shared/constants';
import { CommonNetwork } from '@shared/enums';

import useUserStore from '@renderer/stores/storeUser';
import useNetwork from '@renderer/stores/storeNetwork';
import useContactsStore from '@renderer/stores/storeContacts';

import useSetDynamicLayout, { LOGGED_IN_LAYOUT } from '@renderer/composables/useSetDynamicLayout';
import useMemberName from '@renderer/composables/useMemberName';
import useWebsocketSubscription from '@renderer/composables/useWebsocketSubscription';
import { parseTransactionActionPayload } from '@renderer/utils/parseTransactionActionPayload';
import { isInProgressStatus, isSignableStatus } from '@renderer/utils/transactionStatusGuards';
import { redirectToPreviousTransactionsTab } from '@renderer/utils/router';

import { getTransactionGroupById } from '@renderer/services/organization';
import { getTransaction } from '@renderer/services/transactionService';
import {
  checkReviewHashConsistency,
  getPendingMemberships,
  type ReviewHashStatus,
} from '@renderer/services/reviewerReviewService';
import { verifyReviewSignature } from '@renderer/utils/reviewerReviewVerification';

import {
  getTransactionPayerId,
  getTransactionType,
  getTransactionValidStart,
} from '@renderer/utils/sdk/transactions';
import {
  getAccountIdWithChecksum,
  getAccountNicknameFromId,
  getErrorMessage,
  getStatusFromCode,
  getUInt8ArrayFromBytesString,
  hexToUint8Array,
  getCreatorSignatureStatus,
  getOrganizationUserId,
  isLoggedInOrganization,
  openTransactionInHashscan,
  type CreatorSignatureStatus,
  type SignatureAudit,
} from '@renderer/utils';

import AppLoader from '@renderer/components/ui/AppLoader.vue';
import UsersGroup from '@renderer/components/Organization/UsersGroup.vue';

import txTypeComponentMapping from '@renderer/components/Transaction/Details/txTypeComponentMapping';

import TransactionDetailsHeader from './components/TransactionDetailsHeader.vue';
import TransactionDetailsStatusStepper from './components/TransactionDetailsStatusStepper.vue';
import SignaturesCollectedSection from './components/SignaturesCollectedSection.vue';
import ReviewerSection from './components/ReviewerSection.vue';
import { getGroup } from '@renderer/services/transactionGroupsService';
import { AppCache } from '@renderer/caches/AppCache.ts';
import DateTimeString from '@renderer/components/ui/DateTimeString.vue';
import TransactionId from '@renderer/components/ui/TransactionId.vue';
import ExpiringBadge from '@renderer/pages/TransactionDetails/components/ExpiringBadge.vue';
import useNotificationsStore from '@renderer/stores/storeNotifications.ts';
import { ToastManager } from '@renderer/utils/ToastManager.ts';
import { CREATOR_SIGNATURE_TEXT } from '@renderer/utils/creatorSignatureText';
import { createLogger } from '@renderer/utils/logger';

const logger = createLogger('renderer.pages.TransactionDetails');

/* Injectables */
const toastManager = ToastManager.inject();

/* Stores */
const user = useUserStore();
const network = useNetwork();
const contacts = useContactsStore();
const notifications = useNotificationsStore();

/* Composables */
const router = useRouter() as _RouterClassic & Record<string, string>;
useWebsocketSubscription(TRANSACTION_ACTION, async (payload?: unknown) => {
  const parsed = parseTransactionActionPayload(payload);
  if (!parsed) {
    await refetchOnNotif();
    return;
  } // Legacy fallback

  // If initial fetch hasn't completed yet, fall back to a full refetch
  if (!orgTransaction.value && !localTransaction.value) {
    await refetchOnNotif();
    return;
  }

  const currentId = Number(formattedId.value);
  const currentGroupId = orgTransaction.value?.groupItem?.groupId;
  if (
    parsed.transactionIds.includes(currentId) ||
    (currentGroupId && parsed.groupIds.includes(currentGroupId))
  ) {
    await refetchOnNotif();
  }
});
useSetDynamicLayout(LOGGED_IN_LAYOUT);
const memberName = useMemberName();
const route = useRoute();

/* Injected */
const appCache = AppCache.inject();

/* State */
const orgTransaction = ref<ITransactionFull | null>(null);
// Which organization transaction has been fully loaded and shown: set only once the fetch and
// deserialization succeeded, and tied to the organization it came from
const shownTransaction = ref<{ id: number; serverUrl: string } | null>(null);
const localTransaction = ref<Transaction | null>(null);
const sdkTransaction = ref<SDKTransaction | null>(null);
const signatureKeyObject: Ref<SignatureAudit | null> = ref(null);
const feePayer = ref<string | null>(null);
const feePayerNickname = ref<string | null>(null);
const groupDescription = ref<string | undefined>(undefined);
const transactionDescription = computed(
  () => (orgTransaction.value?.description || localTransaction.value?.description || '').trim(),
);

/* Computed */
const transactionSpecificLabel = computed(() => {
  if (!sdkTransaction.value || !(sdkTransaction.value instanceof SDKTransaction))
    return 'Transaction Specific Details';
  return `${getTransactionType(sdkTransaction.value, false, true)} Info`;
});

const signersPublicKeys = computed(() => {
  return sdkTransaction.value ? [...sdkTransaction.value._signerPublicKeys] : [];
});

const creator = computed(() => {
  return orgTransaction.value
    ? contacts.contacts.find(contact =>
        contact.userKeys.some(k => k.id === orgTransaction.value?.creatorKeyId),
      )
    : null;
});

const creatorSignatureStatus = computed<CreatorSignatureStatus>(() => {
  if (
    orgTransaction.value === null ||
    !isLoggedInOrganization(user.selectedOrganization) ||
    !isSignableStatus(orgTransaction.value.status)
  ) {
    return 'verified';
  }
  return getCreatorSignatureStatus(orgTransaction.value, user.selectedOrganization.userKeys);
});

const creatorSignatureMessage = computed(() =>
  creatorSignatureStatus.value === 'verified'
    ? ''
    : CREATOR_SIGNATURE_TEXT[creatorSignatureStatus.value].message,
);

const showExternal = computed(() => {
  return (
    FEATURE_EXTERNAL_BADGE_ENABLED &&
    isLoggedInOrganization(user.selectedOrganization) &&
    user.selectedOrganization.admin
  );
});

const isInProgress = computed(() => isInProgressStatus(orgTransaction.value?.status));

// Reviewer data is only surfaced when the feature is on; with it off this is empty, which turns
// off everything below that is derived from it.
const reviewerLists = computed(() =>
  FEATURE_REVIEWER_ENABLED ? (orgTransaction.value?.reviewerLists ?? []) : [],
);

// Shown to anyone who isn't a reviewer with something still to do on this transaction (signers,
// observers, and reviewers who already acted), when they opened the details from Ready to Sign,
// In Progress, Ready for Execution or Ready for Review.
const hasPendingReview = computed(() => {
  const userId = getOrganizationUserId(user.selectedOrganization);
  return (
    orgTransaction.value !== null &&
    userId !== null &&
    getPendingMemberships(orgTransaction.value, userId).length > 0
  );
});

const isPendingReview = computed(
  () =>
    reviewerLists.value.length > 0 &&
    orgTransaction.value?.status === TransactionStatus.READY_FOR_REVIEW &&
    !hasPendingReview.value &&
    [readyToSignTitle, inProgressTitle, readyForExecutionTitle, readyForReviewTitle].includes(
      router.previousTab,
    ),
);

// Rejection is a per-reviewer flag (TransactionReviewerListMember.accepted === false), not a
// transaction status — submitReview never moves the transaction to a REJECTED state on
// rejection, it stays READY_FOR_REVIEW, so this has to be computed from the member rows.
// Only rejections whose signature verifies are surfaced: an invalid or unverifiable record is
// shown as suspicious in the reviewer section but must not drive this warning.
const rejectedMembers = computed(() => {
  const transaction = orgTransaction.value;
  // A rejection is only genuine if the hash it signed was checked against the bytes
  if (!transaction || reviewHashStatus.value !== 'consistent') return [];
  // One rejection covers every list the reviewer sits in, so show each user once per distinct
  // note rather than once per list. That identity also serves as the row key.
  const rejections = new Map<string, ITransactionReviewerListMember>();
  for (const list of reviewerLists.value) {
    for (const member of list.members) {
      if (
        member.accepted === false &&
        verifyReviewSignature(transaction.id, transaction.transactionHash, member) === 'verified'
      ) {
        rejections.set(`${member.userId}-${member.note ?? ''}`, member);
      }
    }
  }
  return [...rejections].map(([key, member]) => ({ key, member }));
});

// Whether the hash reviewers sign matches the creator's unsigned bytes. Hashing is async, so this
// is held in a ref; a run whose transaction has since been replaced must not overwrite the result.
// 'checking' until the first run finishes, so review can't be started on unverified data. Later
// runs keep the previous result until they finish, so a refetch doesn't flicker the buttons.
const reviewHashStatus = ref<ReviewHashStatus>('checking');
watch(orgTransaction, async transaction => {
  const result =
    transaction && reviewerLists.value.length > 0
      ? await checkReviewHashConsistency(transaction).catch(() => 'unchecked' as const)
      : 'unchecked';
  if (orgTransaction.value === transaction) reviewHashStatus.value = result;
});

const reviewHashMismatch = computed(() => reviewHashStatus.value === 'mismatch');

// Only a hash that was actually verified against the bytes lets a review start
const reviewHashUnchecked = computed(
  () => reviewerLists.value.length > 0 && reviewHashStatus.value === 'unchecked',
);

const reviewBlocked = computed(
  () => reviewerLists.value.length > 0 && reviewHashStatus.value !== 'consistent',
);

const reviewersSection = ref<InstanceType<typeof ReviewerSection> | null>(null);

const scrollToReviewers = () => {
  (reviewersSection.value?.$el as HTMLElement | undefined)?.scrollIntoView({ behavior: 'smooth' });
};

const executedAtLabel = computed(() => {
  switch (orgTransaction.value?.status) {
    case TransactionStatus.CANCELED:
      return 'Canceled at';
    case TransactionStatus.ARCHIVED:
      return 'Archived at';
    case TransactionStatus.EXPIRED:
      return 'Expired at';
    default:
      return 'Executed at';
  }
});

const validStartDate = computed(() => {
  return sdkTransaction.value
    ? getTransactionValidStart(sdkTransaction.value as SDKTransaction)
    : null;
});

const formattedId = computed(() => {
  const id = route.params.id;
  return id ? (Array.isArray(id) ? id[0] : id) : null;
});

// The real Hedera-format transaction id (e.g. "0.0.x@seconds.nanos"), carried on the route by
// whichever list the user navigated from. Only used for error reporting below - never to
// perform the actual lookup, which always happens by the local/DB id.
const knownSdkTransactionId = computed(() => {
  const txId = route.query.txId;
  return typeof txId === 'string' ? txId : null;
});

/* Functions */

// Logs everything we know about a failed fetch (both the DB/local id and the real Hedera id,
// when available) and returns the error to throw. The user-facing message never exposes the DB
// id: it uses the real transaction id when known, otherwise a generic message. Diagnosis relies
// on the log.
function buildTransactionFetchError(
  error: unknown,
  dbId: string,
  previousSdkTransactionId?: string,
): Error {
  const sdkTransactionId = previousSdkTransactionId || knownSdkTransactionId.value || undefined;
  logger.error('Failed to load transaction', { dbId, sdkTransactionId, cause: error });
  return new Error(
    sdkTransactionId
      ? `Failed to load transaction ${sdkTransactionId}`
      : 'Failed to load transaction. Please contact your administrator.',
  );
}

async function fetchTransaction() {
  const id = formattedId.value!;
  // Captured before any lookup so a failed refetch can still report the id from a prior load
  const previousSdkTransactionId =
    orgTransaction.value?.transactionId || localTransaction.value?.transaction_id;
  // The organization this load belongs to, read before any await: the selection can change while
  // the requests are pending, and the result must stay tied to the organization it came from
  const sourceServerUrl = isLoggedInOrganization(user.selectedOrganization)
    ? user.selectedOrganization.serverUrl
    : null;
  let transactionBytes: Uint8Array;
  try {
    if (sourceServerUrl !== null && !isNaN(Number(id))) {
      orgTransaction.value = await appCache.backendTransaction.lookup(
        Number(id),
        sourceServerUrl,
      );
      transactionBytes = hexToUint8Array(orgTransaction.value.transactionBytes);

      // To be backwards compatible, check if the groupItem exists but group does not
      const groupItem = orgTransaction.value?.groupItem;
      if (groupItem) {
        if (groupItem.group) {
          groupDescription.value = groupItem.group.description;
        } else if (groupItem.groupId) {
          // Backwards compatibility for older organization servers where groupItem.group is not populated
          const orgGroup = await getTransactionGroupById(
            sourceServerUrl,
            groupItem.groupId,
            false,
          );
          groupDescription.value = orgGroup.description;
        }
      }
    } else {
      localTransaction.value = await getTransaction(id.toString());
      transactionBytes = getUInt8ArrayFromBytesString(localTransaction.value.body);
      if (localTransaction.value?.group_id) {
        const localGroup = await getGroup(localTransaction.value.group_id.toString());
        groupDescription.value = localGroup.description;
      }
    }
  } catch (error) {
    throw buildTransactionFetchError(error, id, previousSdkTransactionId);
  }

  try {
    sdkTransaction.value = SDKTransaction.fromBytes(transactionBytes);
  } catch (error) {
    throw buildTransactionFetchError(
      new Error('Failed to deserialize transaction', { cause: error }),
      id,
      previousSdkTransactionId,
    );
  }

  if (!(sdkTransaction.value instanceof SDKTransaction)) {
    router.back();
    return;
  }

  if (sourceServerUrl !== null && !isNaN(Number(id))) {
    shownTransaction.value = { id: Number(id), serverUrl: sourceServerUrl };
  }

  const notificationIds = notifications.currentOrganizationNotifications
    .filter((n: INotificationReceiver) => {
      return (
        n.notification.type === NotificationType.TRANSACTION_INDICATOR_SIGN &&
        n.notification.entityId === Number(id)
      );
    })
    .map(n => n.id);

  if (notificationIds.length > 0) {
    await notifications.markAsReadIds(notificationIds);
  }

  if (isLoggedInOrganization(user.selectedOrganization)) {
    try {
      signatureKeyObject.value = await appCache.computeSignatureKey(
        sdkTransaction.value,
        user.selectedOrganization,
        network.mirrorNodeBaseURL,
      );
    } catch (error) {
      signatureKeyObject.value = null;
      logger.error('Failed to compute signature key', {
        dbId: id,
        sdkTransactionId:
          orgTransaction.value?.transactionId ?? knownSdkTransactionId.value ?? undefined,
        cause: error,
      });
      toastManager.error(getErrorMessage(error, 'Failed to compute signature key'));
    }
  }

  feePayer.value = getTransactionPayerId(sdkTransaction.value);
}

async function fetchTransactionOnNotif(): Promise<void> {
  // 1) Before calling fetchTransaction(), we clear transaction cache
  const id = Number(formattedId.value);
  if (isLoggedInOrganization(user.selectedOrganization) && !isNaN(id)) {
    appCache.backendTransaction.forget(id, user.selectedOrganization.serverUrl);
  }
  // 2) Now fetch transaction
  await fetchTransaction();
}

// Websocket-triggered refetches run outside any Vue handler, so a failure would otherwise be an
// unhandled rejection with no user feedback. buildTransactionFetchError has already logged it.
// Unlike the initial load the page still has data, so toast but don't redirect.
async function refetchOnNotif(): Promise<void> {
  try {
    await fetchTransactionOnNotif();
  } catch (error) {
    toastManager.error(getErrorMessage(error, 'Failed to refresh transaction'));
  }
}

// A reviewer rejection counts as seen once its transaction is on screen. This is a watcher, not
// part of fetchTransaction like the sign indicator above, because the rejection can arrive
// while the page is already open. The refresh ping that refetches the transaction and the
// notification row that reaches the store are separate messages, so a fetch-time check can run
// before the row exists and miss it. Watching the store catches the row whenever it lands.
// Only once this transaction has loaded in the selected organization: if the load fails the user
// is redirected without ever seeing it, and after an organization switch the notifications belong
// to another organization than the transaction on screen. Either way they must stay unread.
const rejectionNotificationIds = computed(() => {
  const shown = shownTransaction.value;
  if (
    !shown ||
    !isLoggedInOrganization(user.selectedOrganization) ||
    shown.id !== Number(formattedId.value) ||
    shown.serverUrl !== user.selectedOrganization.serverUrl
  ) {
    return [];
  }
  return notifications.currentOrganizationNotifications
    .filter(
      (n: INotificationReceiver) =>
        n.notification.type === NotificationType.TRANSACTION_INDICATOR_REJECTED &&
        n.notification.entityId === shown.id,
    )
    .map(n => n.id);
});

watch(
  rejectionNotificationIds,
  async ids => {
    if (ids.length === 0 || !isLoggedInOrganization(user.selectedOrganization)) return;
    try {
      await notifications.markAsReadIds(ids);
    } catch (error) {
      logger.error('Failed to mark rejection notifications as read', { error });
    }
  },
  { immediate: true },
);

/* Hooks */
onBeforeMount(async () => {
  const id = formattedId.value;

  if (!id) {
    router.back();
    return;
  }

  try {
    await fetchTransaction();
  } catch (error) {
    // Nothing useful can be shown on this page if the initial load failed; send the user back
    // to the transactions tab they last had open (the default tab if there is none, e.g. a
    // fresh session) instead of leaving them on an infinite loader. Toast manually since catching here stops it from reaching the global
    // onErrorCaptured handler.
    logger.error('Initial transaction load failed; redirecting to transactions list', {
      dbId: id,
      sdkTransactionId: knownSdkTransactionId.value ?? undefined,
      cause: error,
    });
    toastManager.error(getErrorMessage(error, 'Failed to load transaction'));
    await redirectToPreviousTransactionsTab(router);
  }
});

onBeforeRouteLeave(to => {
  if (to.name === 'transactionGroupDetails') {
    if (route.query.fromInProgress) {
      to.query = { ...to.query, previousTab: 'inProgress' };
    } else {
      to.query = { ...to.query, previousTab: 'transactionDetails' };
    }
  }
});

/* Watchers */
watch(() => user.selectedOrganization, router.back);

watch(feePayer, async newFeePayer => {
  if (newFeePayer) {
    feePayerNickname.value = await getAccountNicknameFromId(newFeePayer.toString());
  } else {
    feePayerNickname.value = null;
  }
});

/* Misc */
const sectionHeadingClass = 'd-flex justify-content-between align-items-center';
const detailItemLabelClass = 'text-micro text-semi-bold text-dark-blue';
const detailItemValueClass = 'text-small mt-1 text-break';
const commonColClass = 'col-6 col-lg-5 col-xl-4 col-xxl-3 overflow-hidden py-3';
</script>
<template>
  <div class="p-5">
    <div class="flex-column-100 overflow-hidden">
      <div class="flex-column-100">
        <TransactionDetailsHeader
          :organization-transaction="orgTransaction"
          :sdk-transaction="sdkTransaction as SDKTransaction"
          :local-transaction="localTransaction"
          :review-blocked="reviewBlocked"
          :on-action="fetchTransaction"
        />

        <Transition name="fade" mode="out-in">
          <template
            v-if="
              (!orgTransaction && !localTransaction) ||
              !sdkTransaction ||
              !(sdkTransaction instanceof SDKTransaction)
            "
          >
            <div class="flex-column-100 justify-content-center">
              <AppLoader class="mb-7" />
            </div>
          </template>
          <template v-else>
            <div class="fill-remaining mt-5">
              <!-- Transaction Status -->
              <div v-if="orgTransaction" class="d-flex flex-column gap-4 mt-5">
                <div class="d-flex align-items-center column-gap-3 row-gap-2 flex-wrap">
                  <h2 class="text-title text-bold">Transaction Status</h2>
                  <span
                    v-if="orgTransaction.status === TransactionStatus.FAILED"
                    class="badge bg-danger text-break"
                  >
                    {{
                      getStatusFromCode(orgTransaction?.statusCode)
                        ? getStatusFromCode(orgTransaction?.statusCode)
                        : 'FAILED'
                    }}
                  </span>
                  <span
                    v-else-if="orgTransaction.isManual && isInProgress"
                    class="badge bg-info text-break"
                    >Manual</span
                  >
                  <!-- Expiring Soon Badge -->
                  <ExpiringBadge
                    :transaction-status="orgTransaction?.status ?? null"
                    :valid-duration="sdkTransaction?.transactionValidDuration ?? 0"
                    :valid-start="validStartDate"
                    variant="countdown"
                  />
                </div>
                <TransactionDetailsStatusStepper :transaction="orgTransaction" />
              </div>

              <!-- Review data inconsistent -->
              <div
                v-if="reviewHashMismatch"
                class="alert alert-danger mt-4 mb-0 cursor-pointer"
                role="alert"
                tabindex="0"
                data-testid="alert-review-hash-mismatch"
                @click="scrollToReviewers"
                @keydown.enter="scrollToReviewers"
              >
                <p class="text-small text-bold mb-1">
                  <i class="bi bi-exclamation-octagon-fill me-1"></i>The review data for this
                  transaction is inconsistent
                </p>
                <p class="text-small mb-0">
                  The stored transaction hash does not match the transaction bytes, so reviews are
                  disabled. Contact your administrator.
                </p>
              </div>

              <!-- Review data could not be checked -->
              <div
                v-if="reviewHashUnchecked"
                class="alert alert-warning mt-4 mb-0"
                role="alert"
                data-testid="alert-review-hash-unchecked"
              >
                <p class="text-small text-bold mb-1">
                  <i class="bi bi-exclamation-triangle-fill me-1"></i>The review data for this
                  transaction could not be verified
                </p>
                <p class="text-small mb-0">
                  The transaction bytes needed to check the stored hash are not available, so
                  reviews are disabled.
                </p>
              </div>

              <!-- Review warnings -->
              <div v-if="rejectedMembers.length > 0 || isPendingReview" class="mt-4">
                <div
                  v-if="rejectedMembers.length > 0"
                  class="alert mb-0 cursor-pointer"
                  tabindex="0"
                  data-testid="alert-review-rejection"
                  @click="scrollToReviewers"
                  @keydown.enter="scrollToReviewers"
                  :class="
                    isInProgress
                      ? 'alert-danger'
                      : 'bg-danger-subtle border-danger-subtle text-danger-emphasis'
                  "
                  role="alert"
                >
                  <p class="text-small mb-1" :class="{ 'text-bold': isInProgress }">
                    <i class="bi bi-x-circle-fill me-1"></i>This transaction was rejected
                  </p>
                  <ul class="mb-0 ps-4">
                    <li
                      v-for="{ key, member } in rejectedMembers"
                      :key="key"
                      class="text-small"
                      data-testid="li-review-rejection"
                    >
                      <span class="text-bold">{{ memberName(member.userId) }}</span><template
                        v-if="member.note"
                        >: {{ member.note }}</template
                      >
                    </li>
                  </ul>
                </div>
                <div
                  v-else-if="isPendingReview"
                  class="alert alert-warning cursor-pointer"
                  role="alert"
                  tabindex="0"
                  data-testid="alert-pending-review"
                  @click="scrollToReviewers"
                  @keydown.enter="scrollToReviewers"
                >
                  <p class="text-small mb-0">
                    <i class="bi bi-exclamation-triangle-fill me-1"></i>This transaction is awaiting
                    review
                  </p>
                </div>
              </div>

              <hr v-if="isLoggedInOrganization(user.selectedOrganization)" class="separator my-5" />

              <!-- DESCRIPTIONS -->
              <div v-if="transactionDescription || groupDescription">
                <h2 class="text-title text-bold mt-5">Description</h2>

                <div class="row flex-wrap mt-5">
                  <div
                    v-if="groupDescription"
                    class="col-18 col-lg-15 col-xl-12 col-xxl-9 overflow-hidden py-3"
                  >
                    <h4 :class="detailItemLabelClass">Group</h4>
                    <p :class="detailItemValueClass" data-testid="p-group-description-field">
                      {{ groupDescription }}
                    </p>
                  </div>
                  <div
                    v-if="transactionDescription"
                    class="col-18 col-lg-15 col-xl-12 col-xxl-9 overflow-hidden py-3"
                  >
                    <h4 :class="detailItemLabelClass">Transaction</h4>
                    <p :class="detailItemValueClass" data-testid="p-description-field">
                      {{ transactionDescription }}
                    </p>
                  </div>
                </div>

                <hr class="separator my-5" />
              </div>

              <!-- CREATION DETAILS -->
              <h2 class="text-title text-bold mt-5">Creation Details</h2>

              <div class="row flex-wrap mt-5">
                <!-- Creator -->
                <template v-if="creator">
                  <div :class="commonColClass">
                    <h4 :class="detailItemLabelClass">Creator</h4>
                    <p :class="detailItemValueClass">
                      <span v-if="creator?.nickname?.trim().length > 0">
                        <span class="text-pink">{{ creator?.nickname?.trim() }}</span>
                        <span> ({{ creator?.user?.email }})</span>
                      </span>
                      <span v-else>{{ creator?.user?.email }}</span>
                    </p>
                  </div>
                </template>

                <!-- Transaction Created -->
                <div :class="commonColClass">
                  <h4 :class="detailItemLabelClass">Created at</h4>
                  <p :class="detailItemValueClass" data-testid="p-transaction-details-created-at">
                    <DateTimeString
                      :date="
                        new Date(
                          orgTransaction?.createdAt || localTransaction?.created_at || Date.now(),
                        )
                      "
                    />
                  </p>
                </div>

                <!-- Creator signature could not be verified -->
                <div v-if="creatorSignatureStatus !== 'verified'" :class="commonColClass">
                  <h4 :class="detailItemLabelClass">Creator Signature</h4>
                  <p
                    :class="[
                      detailItemValueClass,
                      creatorSignatureStatus === 'data-missing' ? 'text-danger' : 'text-warning',
                    ]"
                    data-testid="p-transaction-details-creator-signature-unverified"
                  >
                    {{ creatorSignatureMessage }}
                  </p>
                </div>

                <!-- Transaction Executed -->
                <div
                  v-if="orgTransaction?.executedAt || localTransaction?.executed_at"
                  :class="commonColClass"
                >
                  <h4 :class="detailItemLabelClass">{{ executedAtLabel }}</h4>
                  <p :class="detailItemValueClass" data-testid="p-transaction-details-executed_at">
                    <DateTimeString
                      :date="
                        new Date(orgTransaction?.executedAt || localTransaction!.executed_at * 1000)
                      "
                    />
                  </p>
                </div>
              </div>

              <hr class="separator my-5" />

              <!-- TRANSACTION GENERAL DETAILS -->
              <div :class="sectionHeadingClass">
                <h2 class="text-title text-bold">Transaction Details</h2>
                <span
                  v-if="
                    [
                      CommonNetwork.MAINNET,
                      CommonNetwork.TESTNET,
                      CommonNetwork.PREVIEWNET,
                    ].includes(network.network) &&
                    (localTransaction ||
                      (orgTransaction &&
                        [TransactionStatus.EXECUTED, TransactionStatus.FAILED].includes(
                          orgTransaction.status,
                        )))
                  "
                  class="text-micro text-pink cursor-pointer"
                  @click="
                    openTransactionInHashscan(
                      sdkTransaction?.transactionId?.toString() ?? '',
                      network.network,
                    )
                  "
                  >View in hashscan</span
                >
              </div>

              <!-- General Transaction Information -->
              <div class="mt-5 row flex-wrap">
                <!-- Transaction Type -->
                <div :class="commonColClass">
                  <h4 :class="detailItemLabelClass">Type</h4>
                  <p :class="detailItemValueClass" data-testid="p-transaction-details-type">
                    {{ getTransactionType(sdkTransaction, false, true) }}
                  </p>
                </div>

                <!-- Transaction ID -->
                <div :class="commonColClass">
                  <h4 :class="detailItemLabelClass">Transaction ID</h4>
                  <p :class="detailItemValueClass" data-testid="p-transaction-details-id">
                    <TransactionId :transaction-id="sdkTransaction.transactionId" />
                  </p>
                </div>

                <!-- Transaction Valid Start -->
                <div :class="commonColClass">
                  <h4 :class="detailItemLabelClass">Valid Start</h4>
                  <p :class="detailItemValueClass" data-testid="p-transaction-details-valid-start">
                    <DateTimeString :date="getTransactionValidStart(sdkTransaction)" />
                  </p>
                </div>

                <!-- Transaction Fee Payer -->
                <div :class="commonColClass">
                  <h4 :class="detailItemLabelClass">Fee Payer</h4>
                  <p
                    :class="detailItemValueClass"
                    data-testid="p-transaction-details-fee-payer"
                    v-if="feePayer"
                  >
                    <span v-if="feePayerNickname">{{
                      `${feePayerNickname} (${getAccountIdWithChecksum(feePayer)})`
                    }}</span>
                    <span v-else>{{ getAccountIdWithChecksum(feePayer) }}</span>
                  </p>
                </div>
              </div>

              <!-- Transaction Memo -->
              <div v-if="sdkTransaction.transactionMemo" class="mt-5">
                <h4 :class="detailItemLabelClass">Transaction Memo</h4>
                <p :class="detailItemValueClass" data-testid="p-transaction-details-memo">
                  {{ sdkTransaction.transactionMemo }}
                </p>
              </div>

              <hr class="separator my-5" />

              <!-- TRANSACTION SPECIFIC DETAILS -->
              <h2 class="text-title text-bold">{{ transactionSpecificLabel }}</h2>

              <!-- Transaction Specific Component -->
              <component
                :is="txTypeComponentMapping[getTransactionType(sdkTransaction, true)]"
                :transaction="sdkTransaction"
                :organization-transaction="orgTransaction"
              />

              <hr class="separator my-5" />

              <!-- SIGNATURES COLLECTED -->
              <SignaturesCollectedSection
                :signature-key-object="signatureKeyObject"
                :signers-public-keys="signersPublicKeys"
                :show-external="showExternal"
              />

              <!-- REVIEWERS -->
              <template v-if="reviewerLists.length > 0 && orgTransaction">
                <hr class="separator my-5" />
                <ReviewerSection
                  ref="reviewersSection"
                  :transaction="orgTransaction"
                  :hash-status="reviewHashStatus"
                />
              </template>

              <hr
                v-if="orgTransaction?.observers && orgTransaction.observers.length > 0"
                class="separator my-5"
              />

              <!-- Observers -->
              <div
                v-if="orgTransaction?.observers && orgTransaction.observers.length > 0"
                class="mt-5"
              >
                <h4 class="text-title text-bold">Observers</h4>
                <UsersGroup
                  :addable="false"
                  :editable="false"
                  :userIds="orgTransaction.observers.map(o => o.userId)"
                />
              </div>
            </div>
          </template>
        </Transition>
      </div>
    </div>
  </div>
</template>
