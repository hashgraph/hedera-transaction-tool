<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import useUserStore from '@renderer/stores/storeUser';

import { ToastManager } from '@renderer/utils/ToastManager';
import usePersonalPassword from '@renderer/composables/usePersonalPassword';

import { changeOrganizationPassword } from '@renderer/services/organization/passwordChange';
import { getOrganizationCredentials } from '@renderer/services/organizationCredentials';

import {
  assertIsLoggedInOrganization,
  assertUserLoggedIn,
  getErrorMessage,
  isPasswordStrong,
} from '@renderer/utils';

import AppButton from '@renderer/components/ui/AppButton.vue';
import AppPasswordInput from '@renderer/components/ui/AppPasswordInput.vue';

/* Props */
const props = defineProps<{
  handleContinue: () => void;
}>();

/* Stores */
const user = useUserStore();

/* Composables */
const toastManager = ToastManager.inject()
const { getPassword, passwordModalOpened } = usePersonalPassword();

/* State */
const newPassword = ref('');
const confirmPassword = ref('');

const newPasswordInvalid = ref(false);
const confirmPasswordInvalid = ref(false);

const isLoading = ref(false);

/* Computed */
// The single source of truth for whether the form can be submitted. The invalid flags above
// only drive the error messages (set on blur), so they must not be used for this.
const isFormValid = computed(
  () => isPasswordStrong(newPassword.value).result && confirmPassword.value === newPassword.value,
);

/* Handlers */
const handleFormSubmit = async () => {
  await handleChangePassword();
};

const handleChangePassword = async () => {
  if (!isFormValid.value) return;

  assertIsLoggedInOrganization(user.selectedOrganization);
  assertUserLoggedIn(user.personal);
  const personalPassword = getPassword(handleChangePassword, {
    subHeading: 'New password will be encrypted with this password',
  });
  if (passwordModalOpened(personalPassword)) return;

  try {
    isLoading.value = true;

    // The temporary password was stored at sign in, so the user doesn't have to re-enter it
    const credentials = await getOrganizationCredentials(
      user.selectedOrganization.id,
      user.personal.id,
      personalPassword || null,
    );
    if (!credentials?.password) {
      throw new Error('User credentials for this organization not found');
    }

    const isUpdated = await changeOrganizationPassword({
      serverUrl: user.selectedOrganization.serverUrl,
      organizationId: user.selectedOrganization.id,
      userId: user.personal.id,
      email: credentials.email,
      currentPassword: credentials.password,
      newPassword: newPassword.value,
      personalPassword: personalPassword || null,
    });

    if (!isUpdated) {
      throw new Error('User credentials for this organization not found');
    }

    await user.refetchUserState();

    props.handleContinue();

    toastManager.success('Password changed successfully');
  } catch (error) {
    toastManager.error(getErrorMessage(error, 'Failed to change password'));
  } finally {
    isLoading.value = false;
  }
};

const handleNewPasswordBlur = (value: string) => {
  // Invalid if not strong, but don't show the message if empty as the button is disabled anyway
  newPasswordInvalid.value = !isPasswordStrong(value).result && value.length > 0;
};

const handleConfirmPasswordBlur = (value: string) => {
  confirmPasswordInvalid.value = value.length > 0 && value !== newPassword.value;
};

/* Watchers */
watch(newPassword, pass => {
  if (isPasswordStrong(pass).result || pass.length === 0) {
    newPasswordInvalid.value = false;
  }
  if (confirmPassword.value === pass) {
    confirmPasswordInvalid.value = false;
  }
});

watch(confirmPassword, pass => {
  if (pass === newPassword.value) {
    confirmPasswordInvalid.value = false;
  }
});
</script>

<template>
  <div class="fill-remaining flex-start flex-column mt-4">
    <h1 class="text-display text-bold text-center">New Password</h1>
    <p class="text-main text-center mt-5">Please enter new password</p>
    <form
      v-focus-first-input
      @submit.prevent="handleFormSubmit"
      class="row justify-content-center w-100 mt-5"
    >
      <div class="col-12 col-md-8 col-lg-6">
        <AppPasswordInput
          v-model="newPassword"
          :filled="true"
          :class="{ 'is-invalid': newPasswordInvalid }"
          placeholder="New Password"
          @blur="handleNewPasswordBlur($event.target.value)"
        />
        <div v-if="newPasswordInvalid" class="invalid-feedback">Invalid password.</div>
        <div class="mt-4">
          <AppPasswordInput
            v-model="confirmPassword"
            :filled="true"
            :class="{ 'is-invalid': confirmPasswordInvalid }"
            placeholder="Confirm New Password"
            @blur="handleConfirmPasswordBlur($event.target.value)"
          />
          <div v-if="confirmPasswordInvalid" class="invalid-feedback">Passwords do not match.</div>
        </div>
        <AppButton
          color="primary"
          size="large"
          type="submit"
          class="w-100 mt-5 d-flex align-items-center justify-content-center"
          :loading="isLoading"
          :disabled="!isFormValid"
          >Continue</AppButton
        >
      </div>
    </form>
  </div>
</template>
