<script setup lang="ts">
import type { IReviewerPreviewGroup } from '@shared/interfaces';

import useContactsStore from '@renderer/stores/storeContacts';

import AppButton from '@renderer/components/ui/AppButton.vue';
import AppModal from '@renderer/components/ui/AppModal.vue';

/* Props */
defineProps<{
  groups: IReviewerPreviewGroup[];
}>();

/* Emits */
defineEmits<{
  (event: 'confirm'): void;
  (event: 'cancel'): void;
}>();

/* Model */
const show = defineModel<boolean>('show', { required: true });

/* Stores */
const contacts = useContactsStore();

/* Functions */
const memberName = (userId: number) => contacts.getContact(userId)?.user.email ?? `User: ${userId}`;
</script>
<template>
  <AppModal
    v-model:show="show"
    :close-on-click-outside="false"
    :close-on-escape="false"
    class="small-modal"
  >
    <form
      class="p-4"
      data-testid="modal-reviewers-changed"
      @submit.prevent="$emit('confirm')"
    >
      <h2 class="text-title text-semi-bold text-center mt-3">Reviewers changed</h2>
      <p class="text-small text-secondary mt-3 text-center">
        The reviewers for this transaction changed while you were creating it. Nothing was
        submitted. Review the current reviewers below and confirm to create the transaction with them.
      </p>

      <ul class="list-group mt-4" data-testid="list-changed-groups">
        <li v-for="group in groups" :key="group.id" class="list-group-item">
          <div class="d-flex align-items-center justify-content-between">
            <span class="text-small text-bold">{{ group.name }}</span>
            <span class="text-small text-secondary">
              {{ group.threshold }} of {{ group.members.length }} must accept
            </span>
          </div>
          <ul class="list-unstyled mb-0 mt-1">
            <li v-for="member in group.members" :key="member.userId" class="text-small text-secondary">
              {{ memberName(member.userId) }}
            </li>
          </ul>
        </li>
        <li v-if="groups.length === 0" class="list-group-item text-muted text-small">
          No reviewer groups apply any more
        </li>
      </ul>

      <hr class="separator my-5" />

      <div class="flex-between-centered gap-4">
        <AppButton
          color="borderless"
          type="button"
          data-testid="button-reviewers-changed-cancel"
          @click="$emit('cancel')"
        >
          Cancel
        </AppButton>
        <AppButton color="primary" type="submit" data-testid="button-reviewers-changed-confirm">
          Confirm and Create
        </AppButton>
      </div>
    </form>
  </AppModal>
</template>
