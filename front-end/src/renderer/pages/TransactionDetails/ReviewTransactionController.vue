<script lang="ts" setup>
import type { ITransactionFull } from '@shared/interfaces';

import { computed, ref, watch } from 'vue';

import useUserStore from '@renderer/stores/storeUser';

import { submitTransactionReview } from '@renderer/services/organization';
import {
  checkReviewHashConsistency,
  getPendingMemberships,
  resolveAvailableReviewKeys,
  signReviewAttestations,
} from '@renderer/services/reviewerReviewService';

import { assertIsLoggedInOrganization, assertUserLoggedIn } from '@renderer/utils';
import { ToastManager } from '@renderer/utils/ToastManager';
import { AppCache } from '@renderer/caches/AppCache';

import ActionController from '@renderer/components/ActionController/ActionController.vue';
import type { ActionReport } from '@renderer/components/ActionController/ActionReport';
import AppButton from '@renderer/components/ui/AppButton.vue';
import AppModal from '@renderer/components/ui/AppModal.vue';
import AppTextArea from '@renderer/components/ui/AppTextArea.vue';

/* Props */
const props = defineProps<{
  transaction: ITransactionFull | null;
  accepted: boolean;
  // `reviewed` is true only once the review was actually submitted
  callback: (reviewed: boolean) => Promise<void>;
}>();
const activate = defineModel<boolean>('activate', { required: true });

/* Stores */
const user = useUserStore();

/* Injected */
const toastManager = ToastManager.inject();
const transactionCache = AppCache.inject().backendTransaction;

/* State */
const showNoteModal = ref(false);
const startAction = ref(false);
const note = ref('');

/* Computed */
const trimmedNote = computed(() => note.value.trim());
const verb = computed(() => (props.accepted ? 'Accept' : 'Reject'));

/* Handlers */
const handleNoteConfirm = () => {
  if (trimmedNote.value.length === 0) return;
  // Settle on the trimmed note now, so what the reviewer confirmed is what gets signed and sent
  note.value = trimmedNote.value;
  showNoteModal.value = false;
  startAction.value = true;
};

const handleNoteCancel = () => {
  showNoteModal.value = false;
  activate.value = false;
};

const handleSubmit = async (personalPassword: string | null): Promise<ActionReport | null> => {
  let reviewed = false;
  try {
    if (props.transaction === null) throw new Error('Transaction is not available');
    assertUserLoggedIn(user.personal);
    assertIsLoggedInOrganization(user.selectedOrganization);

    // Never attest to a hash that hasn't been verified against the transaction's own bytes,
    // whatever the page knew when the button was clicked
    if ((await checkReviewHashConsistency(props.transaction)) !== 'consistent') {
      throw new Error(
        'The review data for this transaction could not be verified, so it was not signed',
      );
    }

    // Sign once per distinct available key; memberships on other keys stay pending
    const pending = getPendingMemberships(props.transaction, user.selectedOrganization.userId);
    const available = resolveAvailableReviewKeys(pending, user.keyPairs);

    const reviewNote = props.accepted ? null : trimmedNote.value;
    const signatures = await signReviewAttestations(
      props.transaction,
      props.accepted,
      reviewNote,
      available,
      user.personal.id,
      personalPassword,
    );
    await submitTransactionReview(
      user.selectedOrganization.serverUrl,
      props.transaction.id,
      props.accepted,
      reviewNote,
      signatures,
    );
    reviewed = true;
    toastManager.success(props.accepted ? 'Review accepted' : 'Review rejected');
    return null;
  } finally {
    // The refetch below reads through this cache, so drop the stale entry first
    if (props.transaction && user.selectedOrganization) {
      transactionCache.forgetTransaction(props.transaction, user.selectedOrganization.serverUrl);
    }
    await props.callback(reviewed);
  }
};

/* Watchers */
watch(activate, value => {
  if (!value) return;
  if (props.accepted) {
    startAction.value = true;
  } else {
    note.value = '';
    showNoteModal.value = true;
  }
});

watch(startAction, value => {
  if (!value) activate.value = false;
});
</script>

<template>
  <AppModal v-model:show="showNoteModal" :close-on-click-outside="false" class="common-modal">
    <div class="p-4">
      <h3 class="text-center text-title text-bold">Reject transaction</h3>
      <p class="text-small text-secondary mt-3">
        A note is required. It is visible to everyone involved in this transaction.
      </p>
      <AppTextArea
        v-model="note"
        :filled="true"
        auto-expand
        :min-rows="2"
        :max-rows="6"
        placeholder="Reason for rejection"
        data-testid="textarea-reject-note"
      />
      <div class="row mt-4">
        <div class="col-6">
          <AppButton color="borderless" type="button" class="w-100" @click="handleNoteCancel"
            >Cancel</AppButton
          >
        </div>
        <div class="col-6 d-grid">
          <AppButton
            color="danger"
            type="button"
            :disabled="trimmedNote.length === 0"
            data-testid="button-confirm-reject-review"
            @click="handleNoteConfirm"
            >Reject</AppButton
          >
        </div>
      </div>
    </div>
  </AppModal>

  <ActionController
    v-model:activate="startAction"
    :action-callback="handleSubmit"
    :personal-password-required="true"
    :progress-title="`${verb} transaction`"
    :progress-text="`${verb === 'Accept' ? 'Accepting' : 'Rejecting'} transaction ${transaction?.transactionId ?? ''}`"
    data-testid="action-controller-review"
  />
</template>
