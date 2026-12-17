<script lang="ts" setup>
import type { Transaction } from '@prisma/client';
import type { ITransactionFull } from '@shared/interfaces';
import { TransactionStatus } from '@shared/interfaces';

import { computed, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ToastManager } from '@renderer/utils/ToastManager';

import { Transaction as SDKTransaction } from '@hiero-ledger/sdk';
import { FEATURE_REVIEWER_ENABLED, GO_NEXT_AFTER_REVIEW } from '@shared/constants';

import useUserStore from '@renderer/stores/storeUser';
import useNetwork from '@renderer/stores/storeNetwork';
import useContactsStore from '@renderer/stores/storeContacts';
import useNextTransactionV2 from '@renderer/stores/storeNextTransactionV2.ts';

import { getUserShouldApprove } from '@renderer/services/organization';
import {
  getPendingMemberships,
  resolveAvailableReviewKeys,
} from '@renderer/services/reviewerReviewService';
import { getStoredClaim } from '@renderer/services/claimService';

import {
  assertIsLoggedInOrganization,
  type CreatorSignatureStatus,
  getCreatorSignatureStatus,
  getErrorMessage,
  hexToUint8Array,
  isLoggedInOrganization,
  isUserLoggedIn,
  safeAwait,
  snapshotTransaction,
  usersPublicRequiredToSign,
} from '@renderer/utils';

import useCreateTooltip from '@renderer/composables/useCreateTooltip';

import AppButton from '@renderer/components/ui/AppButton.vue';
import CreatorSignatureConfirmModal from '@renderer/components/CreatorSignatureConfirmModal.vue';
import AppDropDown from '@renderer/components/ui/AppDropDown.vue';
import NextTransactionCursor from '@renderer/components/NextTransactionCursor.vue';
import SplitSignButtonDropdown from '@renderer/components/SplitSignButtonDropdown.vue';

import { AppCache } from '@renderer/caches/AppCache.ts';
import { getTransactionType } from '@renderer/utils/sdk/transactions.ts';
import BreadCrumb from '@renderer/components/BreadCrumb.vue';
import {
  isApprovableStatus,
  isInProgressStatus,
  isSignableStatus,
} from '@renderer/utils/transactionStatusGuards.ts';
import CancelTransactionController from '@renderer/pages/TransactionDetails/CancelTransactionController.vue';
import ArchiveTransactionController from '@renderer/pages/TransactionDetails/ArchiveTransactionController.vue';
import ScheduleTransactionController from '@renderer/pages/TransactionDetails/ScheduleTransactionController.vue';
import RemindSignersController from '@renderer/pages/TransactionDetails/RemindSignersController.vue';
import SignTransactionController from '@renderer/pages/TransactionDetails/SignTransactionController.vue';
import ApproveTransactionController from '@renderer/pages/TransactionDetails/ApproveTransactionController.vue';
import ReviewTransactionController from '@renderer/pages/TransactionDetails/ReviewTransactionController.vue';
import ExportTransactionToV2Controller from '@renderer/pages/TransactionDetails/ExportTransactionToV2Controller.vue';
import ExportTransactionToV1Controller from '@renderer/pages/TransactionDetails/ExportTransactionToV1Controller.vue';

/* Types */
type ActionButton =
  | 'Reject'
  | 'Approve'
  | 'Sign'
  | 'Sign & Next'
  | 'Accept'
  | 'Accept & Next'
  | 'Cancel'
  | 'Export'
  | 'Export (Transaction Tool 1.0)'
  | 'Schedule'
  | 'Remind Signers'
  | 'Archive';

/* Misc */
const reject: ActionButton = 'Reject';
const approve: ActionButton = 'Approve';
const sign: ActionButton = 'Sign';
const signAndNext: ActionButton = 'Sign & Next';
const acceptReview: ActionButton = 'Accept';
const acceptReviewAndNext: ActionButton = 'Accept & Next';
const schedule: ActionButton = 'Schedule';
const cancel: ActionButton = 'Cancel';
const remindSignersLabel: ActionButton = 'Remind Signers';
const archive: ActionButton = 'Archive';
const exportToV2: ActionButton = 'Export';
const exportToV1: ActionButton = 'Export (Transaction Tool 1.0)';

const primaryButtons: ActionButton[] = [reject, approve, sign, schedule];
const buttonsDataTestIds: { [key: string]: string } = {
  [reject]: 'button-reject-org-transaction',
  [approve]: 'button-approve-org-transaction',
  [sign]: 'button-sign-org-transaction',
  [schedule]: 'button-schedule-org-transaction',
  [cancel]: 'button-cancel-org-transaction',
  [remindSignersLabel]: 'button-remind-signers-org-transaction',
  [archive]: 'button-archive-org-transaction',
  [exportToV2]: 'button-export-transaction-to-v2',
  [exportToV1]: 'button-export-transaction-to-v1',
};

/* Props */
const props = defineProps<{
  organizationTransaction: ITransactionFull | null;
  localTransaction: Transaction | null;
  sdkTransaction: SDKTransaction | null;
  onAction: () => Promise<void>;
  // The review data is inconsistent, unverifiable, or not yet checked (the page explains the
  // first two), so Accept and Reject are disabled
  reviewBlocked?: boolean;
}>();

/* Stores */
const user = useUserStore();
const network = useNetwork();
const contacts = useContactsStore();
const nextTransaction = useNextTransactionV2();

/* Composables */
const router = useRouter();

/* Injected */
const appCache = AppCache.inject();
const toastManager = ToastManager.inject();

/* State */
/* Every action available for the transaction; see `visibleButtons` for what is shown */
const availableButtons = ref<ActionButton[]>([]);
const isRefreshing = ref(false);
const loadingStates = reactive<{ [key: string]: string | null }>({
  [reject]: null,
  [approve]: null,
  [sign]: null,
});

const signStarted = ref(false);
const showUnverifiedSignConfirm = ref(false);
/* Taken when the user clicks Sign: what gets checked, shown in the warning and signed */
const transactionToSign = ref<ITransactionFull | null>(null);
const signCreatorSignatureStatus = ref<CreatorSignatureStatus>('verified');
const goNextAfterSign = ref(false);
const approveStarted = ref(false);
const isApproved = ref(false);
const reviewStarted = ref(false);
const reviewButtonsRef = ref<HTMLElement | null>(null);
useCreateTooltip(reviewButtonsRef);
const isReviewAccepted = ref(false);
const exportToV2Started = ref(false);
const exportToV1Started = ref(false);
const cancelStarted = ref(false);
const archiveStarted = ref(false);
const scheduleStarted = ref(false);
const remindSignersStarted = ref(false);

/* Computed */
const txType = computed(() => {
  return props.sdkTransaction ? getTransactionType(props.sdkTransaction) : null;
});

const NO_REVIEW_KEY_MESSAGE =
  'None of the keys assigned to you for this review are available on this device. Restore or import one in Settings > Keys to review.';

// While the user has a pending review, Accept and Reject are always shown together, outside the
// primary-button/dropdown logic. Blocked: none of the needed keys are on this device.
const reviewState = computed(() => {
  const transaction = props.organizationTransaction;
  if (
    !FEATURE_REVIEWER_ENABLED ||
    !transaction ||
    transaction.status !== TransactionStatus.READY_FOR_REVIEW ||
    !isLoggedInOrganization(user.selectedOrganization)
  ) {
    return { active: false, blocked: false };
  }
  const pending = getPendingMemberships(transaction, user.selectedOrganization.userId);
  return {
    active: pending.length > 0,
    blocked: pending.length > 0 && resolveAvailableReviewKeys(pending, user.keyPairs).length === 0,
  };
});

// A review the user can act on is dealt with first, from its own buttons, so signing waits for
// it. When they cannot act on it (no needed key on this device, or inconsistent review data) Sign
// is shown, since signing during review is allowed and may be urgent.
const reviewIsActionable = computed(
  () => reviewState.value.active && !reviewState.value.blocked && !props.reviewBlocked,
);

const visibleButtons = computed(() =>
  reviewIsActionable.value
    ? availableButtons.value.filter(b => b !== sign)
    : availableButtons.value,
);

const dropDownItems = computed(() =>
  visibleButtons.value.slice(1).map(item => ({ label: item, value: item })),
);

const flatBreadCrumb = computed(() => {
  return nextTransaction.contextStack.length === 0;
});

/* Handlers */
const handleBack = async () => {
  router.back();
};

const handleAction = async (value: ActionButton) => {
  switch (value) {
    case reject:
    case approve:
      approveStarted.value = true;
      isApproved.value = value === approve;
      break;
    case sign:
    case signAndNext:
      goNextAfterSign.value = value === signAndNext;
      if (props.organizationTransaction !== null) {
        assertIsLoggedInOrganization(user.selectedOrganization);
        transactionToSign.value = snapshotTransaction(props.organizationTransaction);
        signCreatorSignatureStatus.value = getCreatorSignatureStatus(
          transactionToSign.value,
          user.selectedOrganization.userKeys,
        );
      }
      if (signCreatorSignatureStatus.value === 'verified') {
        signStarted.value = true;
      } else {
        showUnverifiedSignConfirm.value = true;
      }
      break;
    case acceptReview:
    case acceptReviewAndNext:
      handleReview(true);
      break;
    case cancel:
      cancelStarted.value = true;
      break;
    case archive:
      archiveStarted.value = true;
      break;
    case schedule:
      scheduleStarted.value = true;
      break;
    case exportToV2:
      exportToV2Started.value = true;
      break;
    case exportToV1:
      exportToV1Started.value = true;
      break;
    case remindSignersLabel:
      remindSignersStarted.value = true;
      break;
  }
};

const handleReview = (accepted: boolean) => {
  isReviewAccepted.value = accepted;
  reviewStarted.value = true;
};

const handleSubmit = async (e: Event) => {
  const buttonContent = (e as SubmitEvent).submitter?.textContent || '';
  await handleAction(buttonContent as ActionButton);
};

const didSign = async (signed: boolean) => {
  if (signed) {
    if (goNextAfterSign.value) {
      // We route to the next transaction
      if (nextTransaction.hasNext) {
        await nextTransaction.routeToNext(router);
      } else {
        await nextTransaction.routeUp(router);
      }
    } else {
      // We tell parent to refresh transaction
      await props.onAction();
    }
  } else {
    // We tell parent to refresh transaction
    await props.onAction();
  }
};

// What happens after a submitted review follows the Accept dropdown's choice, for Reject as well:
// "Accept" stays and refreshes, "Accept & Next" moves on. With a list context that is the next
// transaction, or back up to the list after the last one. Without one (for example from a
// notification) there is no next, so the reviewer goes back to where they came from.
const didReview = async (reviewed: boolean) => {
  // The choice is read from the stored claim, defaulting to "next" when unset
  const goNextAfterReview =
    reviewed &&
    (!isUserLoggedIn(user.personal) ||
      (await safeAwait(getStoredClaim(user.personal.id, GO_NEXT_AFTER_REVIEW))).data !== 'false');

  if (!goNextAfterReview) {
    // Stay, and show the current state (also after a failed or interrupted review)
    await props.onAction();
    return;
  }

  if (nextTransaction.currentCollection !== null && nextTransaction.currentIndex !== -1) {
    if (nextTransaction.hasNext) {
      await nextTransaction.routeToNext(router);
    } else {
      await nextTransaction.routeUp(router);
    }
  } else {
    router.back();
  }
};

/* Watchers */
watch(
  () => props.organizationTransaction,
  async transaction => {
    if (!transaction) return;

    isRefreshing.value = true;

    const approvePromise: Promise<boolean> =
      FEATURE_REVIEWER_ENABLED && isLoggedInOrganization(user.selectedOrganization)
        ? getUserShouldApprove(user.selectedOrganization.serverUrl, transaction.id)
        : Promise.resolve(false);

    const userKeys = isLoggedInOrganization(user.selectedOrganization)
      ? user.selectedOrganization.userKeys
      : [];
    const results = await Promise.allSettled([
      usersPublicRequiredToSign(
        SDKTransaction.fromBytes(hexToUint8Array(transaction.transactionBytes)),
        userKeys,
        network.mirrorNodeBaseURL,
        appCache,
        user.selectedOrganization,
      ),
      approvePromise,
    ]);

    const publicKeysRequiredToSign = results[0].status === 'fulfilled' ? results[0].value : [];
    const shouldApprove = results[1].status === 'fulfilled' ? results[1].value : false;

    availableButtons.value = computeVisibleButtons(
      transaction,
      publicKeysRequiredToSign,
      shouldApprove,
    );
    isRefreshing.value = false;

    results.forEach(
      r =>
        r.status === 'rejected' &&
        toastManager.error(getErrorMessage(r.reason, 'Failed to load transaction details')),
    );
  },
  { immediate: true },
);

/* Functions */
const computeVisibleButtons = (
  transaction: ITransactionFull,
  publicKeysRequiredToSign: string[],
  shouldApprove: boolean,
) => {
  const buttons: ActionButton[] = [];

  if (isLoggedInOrganization(user.selectedOrganization)) {
    const status = transaction.status;
    const isManual = transaction.isManual;
    const creatorKeyId = transaction.creatorKeyId;
    const creator = contacts.contacts.find(contact =>
      contact.userKeys.some(k => k.id === creatorKeyId),
    );
    const isCreator = creator?.user.id === user.selectedOrganization.userId;
    const transactionIsInProgress = isInProgressStatus(transaction.status);

    const canApprove = FEATURE_REVIEWER_ENABLED && shouldApprove && isApprovableStatus(status);
    const canSign = isSignableStatus(status) && publicKeysRequiredToSign.length > 0;
    const canSchedule = status === TransactionStatus.WAITING_FOR_EXECUTION && isManual && isCreator;
    const canCancel = isCreator && transactionIsInProgress;
    const canRemind = status === TransactionStatus.WAITING_FOR_SIGNATURES && isCreator;
    const canArchive = isManual && isCreator && transactionIsInProgress;

    /* The order is important REJECT, APPROVE, SIGN, SUBMIT, CANCEL, ARCHIVE, EXPORT */
    canApprove && buttons.push(reject, approve);
    canSign && !canApprove && buttons.push(sign);
    canSchedule && buttons.push(schedule);
    canCancel && buttons.push(cancel);
    canRemind && buttons.push(remindSignersLabel);
    canArchive && buttons.push(archive);
    buttons.push(exportToV2, exportToV1);
  } else {
    // leaves buttons empty
  }

  return buttons;
};
</script>
<template>
  <form @submit.prevent="handleSubmit">
    <div class="flex-centered justify-content-between flex-wrap gap-4">
      <div class="d-flex align-items-center gap-4">
        <AppButton
          v-if="flatBreadCrumb"
          class="btn-icon-only"
          color="secondary"
          data-testid="button-back"
          type="button"
          @click="handleBack"
          log-label="back-to-transactions"
        >
          <i class="bi bi-arrow-left"></i>
        </AppButton>
        <BreadCrumb v-if="txType" :leaf="txType" />
      </div>

      <div class="flex-centered gap-4">
        <NextTransactionCursor />
        <!-- A disabled button gets no pointer events, so the tooltip hangs off this wrapper -->
        <div
          v-if="reviewState.active"
          ref="reviewButtonsRef"
          class="d-flex gap-4"
          :data-bs-toggle="reviewState.blocked ? 'tooltip' : null"
          :data-bs-title="reviewState.blocked ? NO_REVIEW_KEY_MESSAGE : null"
          data-bs-trigger="hover"
          data-bs-placement="bottom"
          data-testid="div-review-buttons"
        >
          <AppButton
            color="secondary"
            data-testid="button-reject-review"
            :disabled="isRefreshing || reviewState.blocked || reviewBlocked"
            class="extra-width"
            :style="reviewState.blocked ? 'pointer-events: none' : undefined"
            type="button"
            log-label="review-reject"
            :log-metadata="{ transactionId: props.organizationTransaction?.id }"
            @click="handleReview(false)"
            >Reject
          </AppButton>
          <SplitSignButtonDropdown
            :action-text="acceptReview"
            :action-next-text="acceptReviewAndNext"
            action-description="Accept this transaction"
            action-next-description="Accept this transaction and navigate to the next element in the list. Rejecting does the same."
            :claim-key="GO_NEXT_AFTER_REVIEW"
            main-button-test-id="button-accept-review"
            :disabled="isRefreshing || reviewState.blocked || reviewBlocked"
            :style="reviewState.blocked ? 'pointer-events: none' : undefined"
          />
        </div>
        <div v-if="visibleButtons.length > 0">
          <SplitSignButtonDropdown
            :action-text="sign"
            :action-next-text="signAndNext"
            v-if="visibleButtons[0] === sign"
            :disabled="isRefreshing"
            :loading="Boolean(loadingStates[sign])"
            :loading-text="loadingStates[sign] || ''"
          />
          <AppButton
            v-else
            :color="primaryButtons.includes(visibleButtons[0]) ? 'primary' : 'secondary'"
            :data-testid="buttonsDataTestIds[visibleButtons[0]]"
            :disabled="isRefreshing || Boolean(loadingStates[visibleButtons[0]])"
            :loading="Boolean(loadingStates[visibleButtons[0]])"
            :loading-text="loadingStates[visibleButtons[0]] || ''"
            class="extra-width"
            type="submit"
            log-label="transaction-action"
            :log-metadata="{
              action: visibleButtons[0],
              transactionId: props.organizationTransaction?.id,
            }"
            >{{ visibleButtons[0] }}
          </AppButton>
        </div>
        <div v-else>
          <AppButton color="primary" :disabled="true" class="extra-width" type="submit"
            >…</AppButton
          >
        </div>

        <div v-if="dropDownItems.length > 0">
          <AppDropDown
            :color="'secondary'"
            :disabled="isRefreshing"
            :items="dropDownItems"
            compact
            data-testid="button-more-dropdown-lg"
            @select="handleAction($event as ActionButton)"
          />
        </div>
      </div>
    </div>
  </form>

  <CreatorSignatureConfirmModal
    v-model:show="showUnverifiedSignConfirm"
    :status="signCreatorSignatureStatus"
    :callback="() => (signStarted = true)"
  />
  <SignTransactionController
    v-model:activate="signStarted"
    :callback="didSign"
    :transaction="transactionToSign"
  />
  <ApproveTransactionController
    v-model:activate="approveStarted"
    :approved="isApproved"
    :callback="props.onAction"
    :sdk-transaction="props.sdkTransaction"
    :transaction="props.organizationTransaction"
  />
  <ReviewTransactionController
    v-model:activate="reviewStarted"
    :accepted="isReviewAccepted"
    :callback="didReview"
    :transaction="props.organizationTransaction"
  />
  <ExportTransactionToV2Controller
    v-model:activate="exportToV2Started"
    :callback="props.onAction"
    :sdk-transaction="props.sdkTransaction"
    :transaction="props.organizationTransaction"
  />
  <ExportTransactionToV1Controller
    v-model:activate="exportToV1Started"
    :callback="props.onAction"
    :sdk-transaction="props.sdkTransaction"
    :transaction="props.organizationTransaction"
  />
  <CancelTransactionController
    v-model:activate="cancelStarted"
    :callback="props.onAction"
    :transaction="props.organizationTransaction"
  />
  <ArchiveTransactionController
    v-model:activate="archiveStarted"
    :callback="props.onAction"
    :transaction="props.organizationTransaction"
  />
  <ScheduleTransactionController
    v-model:activate="scheduleStarted"
    :callback="props.onAction"
    :transaction="props.organizationTransaction"
  />
  <RemindSignersController
    v-model:activate="remindSignersStarted"
    :callback="props.onAction"
    :transaction="props.organizationTransaction"
  />
</template>
<style lang="scss" scoped>
.extra-width {
  min-width: 156px;
}
</style>
