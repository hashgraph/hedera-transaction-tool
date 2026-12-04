<script setup lang="ts">
import useUserStore from '@renderer/stores/storeUser';

import { isLoggedInOrganization } from '@renderer/utils';

import UsersGroup from '@renderer/components/Organization/UsersGroup.vue';

/* Props */
defineProps<{
  observers: number[];
}>();

/* Emits */
defineEmits<{
  (event: 'update:observers', value: number[]): void;
}>();

/* Stores */
const user = useUserStore();
</script>
<template>
  <template v-if="isLoggedInOrganization(user.selectedOrganization)">
    <div class="row mt-6">
      <div class="form-group col-12 col-xxxl-8">
        <label class="form-label">Observers</label>
        <UsersGroup
          :userIds="observers"
          @update:userIds="$emit('update:observers', $event)"
          :addable="true"
          :editable="true"
        />
      </div>
    </div>
  </template>
</template>
