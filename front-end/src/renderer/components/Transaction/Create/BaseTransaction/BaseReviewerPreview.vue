<script setup lang="ts">
import type { IReviewerPreviewGroup, IReviewerPreviewMember } from '@shared/interfaces';

import { computed } from 'vue';

import useContactsStore from '@renderer/stores/storeContacts';
import useUserStore from '@renderer/stores/storeUser';

import { isLoggedInOrganization } from '@renderer/utils';

import AppButton from '@renderer/components/ui/AppButton.vue';
import AppSelect from '@renderer/components/ui/AppSelect.vue';
import SelectGroupMembersModal from '@renderer/components/ReviewerGroups/SelectGroupMembersModal.vue';

/* Props */
defineProps<{
  groups: IReviewerPreviewGroup[];
  pending: boolean;
  failed: boolean;
  // The form creates many transactions (e.g. multiple account update), each matching its own
  // groups, so there is nothing single to preview. Only the ad-hoc reviewers are editable.
  previewUnavailable?: boolean;
}>();

/* Model */
const adHocMembers = defineModel<IReviewerPreviewMember[]>('adHocMembers', { required: true });
// null means "everyone must accept" and follows the member count as it changes.
const adHocThreshold = defineModel<number | null>('adHocThreshold', { required: true });
const showPicker = defineModel<boolean>('showPicker', { default: false });

/* Stores */
const user = useUserStore();
const contacts = useContactsStore();

/* Computed */
const creatorUserId = computed(() =>
  isLoggedInOrganization(user.selectedOrganization) ? user.selectedOrganization.userId : null,
);

const alreadyAdded = computed(() => adHocMembers.value.map(m => m.userId));

const effectiveThreshold = computed(() => adHocThreshold.value ?? adHocMembers.value.length);

const thresholdItems = computed(() =>
  Array.from({ length: adHocMembers.value.length }, (_, i) => ({
    label: String(i + 1),
    value: i + 1,
  })),
);

/* Functions */
const memberName = (userId: number) => contacts.getContact(userId)?.user.email ?? `User: ${userId}`;

/* Handlers */
const handlePickerConfirm = (selected: IReviewerPreviewMember[]) => {
  adHocMembers.value = [
    ...adHocMembers.value,
    ...selected.filter(s => !adHocMembers.value.some(m => m.userId === s.userId)),
  ];
};

const handleRemove = (userId: number) => {
  // Work from the remaining list, not adHocMembers.value: with a parent-controlled v-model the
  // prop only updates on the parent's next render, so re-reading it here would be stale.
  const remaining = adHocMembers.value.filter(m => m.userId !== userId);
  adHocMembers.value = remaining;
  if (adHocThreshold.value !== null && adHocThreshold.value > remaining.length) {
    adHocThreshold.value = remaining.length || null;
  }
};

const handleThresholdSelect = (value: number) => {
  adHocThreshold.value = value;
};
</script>
<template>
  <div class="form-group col-12 col-xxxl-8" data-testid="section-reviewers">
    <label class="form-label">Reviewers</label>

    <p
      v-if="previewUnavailable"
      class="text-small text-muted mb-3"
      data-testid="text-preview-unavailable"
    >
      Reviewers matched to each account are assigned automatically when you submit and can't be
      previewed for multi-account updates. Reviewers you add here are applied to every account.
    </p>

    <p
      v-if="failed && !previewUnavailable"
      class="text-small text-warning mb-2"
      data-testid="text-reviewers-failed"
    >
      Couldn't load the reviewers for this transaction. You can still create it.
    </p>

    <!-- Auto-matched groups: read-only, the creator cannot remove them -->
    <div v-if="!previewUnavailable" class="mb-3" data-testid="list-matched-groups">
      <div
        v-for="group in groups"
        :key="group.id"
        class="reviewer-list-box mb-2"
        :data-testid="`card-matched-group-${group.id}`"
      >
        <div
          class="d-flex align-items-center gap-3 key-threshhold-bg reviewer-list-header px-3 py-2"
        >
          <span class="text-small text-semi-bold reviewer-group-name text-truncate">{{
            group.name
          }}</span>
          <span
            class="text-small text-secondary"
            :data-testid="`text-matched-group-threshold-${group.id}`"
          >
            {{ group.threshold }} of {{ group.members.length }}
          </span>
        </div>
        <ul class="list-group list-group-flush reviewer-list-body">
          <li
            v-for="member in group.members"
            :key="member.userId"
            class="list-group-item border-0 py-1 ps-4 text-small"
          >
            {{ memberName(member.userId) }}
            <span v-if="member.userId === creatorUserId" class="ms-1 text-secondary">(you)</span>
          </li>
        </ul>
      </div>
      <div
        v-if="groups.length === 0 && adHocMembers.length === 0 && !pending && !failed"
        class="text-muted text-small"
        data-testid="text-no-reviewers"
      >
        No reviewers are required for this transaction
      </div>
    </div>

    <!-- Ad-hoc reviewers, on top of any matched groups -->
    <div class="reviewer-list-box">
      <div class="d-flex align-items-center gap-3 key-threshhold-bg reviewer-list-header px-3 py-2">
        <span class="text-small text-semi-bold reviewer-group-name is-adhoc text-truncate"
          >Additional reviewers</span
        >
        <div v-if="adHocMembers.length > 0" class="d-flex align-items-center gap-2">
          <AppSelect
            :value="effectiveThreshold"
            :toggle-text="String(effectiveThreshold)"
            :items="thresholdItems"
            size="small"
            toggler-icon
            class="reviewer-threshold-select"
            button-class="min-w-unset"
            data-testid="select-adhoc-threshold"
            @update:value="handleThresholdSelect"
          />
          <span class="text-secondary text-small">of {{ adHocMembers.length }}</span>
        </div>
        <AppButton
          color="primary"
          size="small"
          type="button"
          class="min-w-unset flex-shrink-0 ms-auto"
          data-testid="button-add-reviewer"
          @click="showPicker = true"
        >
          Add Reviewer
        </AppButton>
      </div>
      <ul v-if="adHocMembers.length > 0" class="list-group list-group-flush reviewer-list-body">
        <li
          v-for="member in adHocMembers"
          :key="member.userId"
          class="list-group-item d-flex align-items-center justify-content-between"
          :data-testid="`li-adhoc-reviewer-${member.userId}`"
        >
          <span class="text-small text-truncate">{{ memberName(member.userId) }}</span>
          <button
            type="button"
            class="chip-remove ms-2 lh-1 flex-shrink-0"
            :aria-label="`Remove ${memberName(member.userId)}`"
            :data-testid="`button-remove-adhoc-reviewer-${member.userId}`"
            @click="handleRemove(member.userId)"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </li>
      </ul>
    </div>

    <SelectGroupMembersModal
      v-model:show="showPicker"
      :already-added="alreadyAdded"
      @confirm="handlePickerConfirm"
    />
  </div>
</template>
