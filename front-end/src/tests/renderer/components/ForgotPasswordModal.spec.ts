// @vitest-environment happy-dom
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';

const mocks = vi.hoisted(() => ({
  resetPassword: vi.fn(),
  verifyReset: vi.fn(),
  setPassword: vi.fn(),
  updateOrganizationCredentials: vi.fn(),
  comparePasswords: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  user: {} as Record<string, any>,
}));

vi.mock('@renderer/stores/storeUser', () => ({ default: () => mocks.user }));
vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: { inject: () => ({ success: mocks.toastSuccess, error: mocks.toastError }) },
}));
vi.mock('@renderer/services/organization', () => ({
  resetPassword: mocks.resetPassword,
  verifyReset: mocks.verifyReset,
  setPassword: mocks.setPassword,
}));
vi.mock('@renderer/services/organizationCredentials', () => ({
  updateOrganizationCredentials: mocks.updateOrganizationCredentials,
}));
vi.mock('@renderer/services/userService', () => ({ comparePasswords: mocks.comparePasswords }));

import ForgotPasswordModal from '@renderer/components/ForgotPasswordModal.vue';

const stubs = {
  AppModal: { props: ['show'], template: '<div v-if="show"><slot /></div>' },
  AppButton: {
    props: ['disabled'],
    template: '<button v-bind="$attrs" :disabled="disabled"><slot /></button>',
  },
  AppCustomIcon: true,
  AppInput: {
    props: ['modelValue'],
    template:
      '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  AppPasswordInput: {
    props: ['modelValue'],
    template:
      '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  OTPInput: {
    template: '<button type="button" class="otp" @click="$emit(\'otpChanged\', { value: \'123456\', isValid: true })" />',
    methods: { focus: () => undefined, setOTP: () => undefined },
  },
};

const NEW_PASSWORD = 'a-Strong-password-123!';

async function submit(wrapper: ReturnType<typeof mountModal>) {
  await wrapper.find('form').trigger('submit');
  await flushPromises();
}

function mountModal() {
  return mount(ForgotPasswordModal, { props: { show: true }, global: { stubs } });
}

// Walks the modal through the email, OTP and new password steps
async function resetThroughToNewPassword(wrapper: ReturnType<typeof mountModal>) {
  await wrapper.find('input[type="email"]').setValue('user@example.com');
  await submit(wrapper);

  await wrapper.find('.otp').trigger('click');
  await submit(wrapper);

  const inputs = wrapper.findAll('input');
  await inputs[inputs.length - 1].setValue(NEW_PASSWORD);
}

describe('ForgotPasswordModal.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.electronAPI = {
      local: { deepLink: { onOTPReceived: vi.fn(() => vi.fn()) } },
    } as unknown as typeof window.electronAPI;

    mocks.user = {
      personal: { id: 'user-1', isLoggedIn: true, useKeychain: true },
      selectedOrganization: {
        id: 'org-1',
        serverUrl: 'https://org.example.com',
        isLoading: false,
        isServerActive: true,
        loginRequired: true,
      },
    };
    mocks.resetPassword.mockResolvedValue('reset-token');
    mocks.verifyReset.mockResolvedValue('verified-token');
    mocks.setPassword.mockResolvedValue(undefined);
    mocks.updateOrganizationCredentials.mockResolvedValue(true);
  });

  test('clears the stored JWT (null) when storing the new password after a reset', async () => {
    const wrapper = mountModal();
    await resetThroughToNewPassword(wrapper);

    await submit(wrapper);

    expect(mocks.setPassword).toHaveBeenCalledWith(
      'https://org.example.com',
      NEW_PASSWORD,
      'verified-token',
    );
    // null clears the token the reset invalidated; undefined would leave it on disk
    expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      undefined,
      NEW_PASSWORD,
      null,
      '',
    );
    expect(wrapper.emitted('update:show')).toEqual([[false]]);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Password changed successfully');
  });

  test('does not touch stored credentials when the backend rejects the new password', async () => {
    mocks.setPassword.mockRejectedValue(new Error('nope'));
    const wrapper = mountModal();
    await resetThroughToNewPassword(wrapper);

    await submit(wrapper);

    expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalled();
  });
});
