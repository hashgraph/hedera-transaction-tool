// @vitest-environment happy-dom
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

const mocks = vi.hoisted(() => ({
  user: {
    personal: { id: 'user-1' },
    selectedOrganization: { id: 'org-1', serverUrl: 'http://org', jwtToken: 'jwt' },
    refetchUserState: vi.fn(),
  },
  toast: { success: vi.fn(), error: vi.fn() },
  getPassword: vi.fn(),
  passwordModalOpened: vi.fn(),
  changeOrganizationPassword: vi.fn(),
  getOrganizationCredentials: vi.fn(),
}));

vi.mock('@renderer/stores/storeUser', () => ({ default: () => mocks.user }));
vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: { inject: () => mocks.toast },
}));
vi.mock('@renderer/composables/usePersonalPassword', () => ({
  default: () => ({
    getPassword: mocks.getPassword,
    passwordModalOpened: mocks.passwordModalOpened,
  }),
}));
vi.mock('@renderer/services/organization/passwordChange', () => ({
  changeOrganizationPassword: mocks.changeOrganizationPassword,
}));
vi.mock('@renderer/services/organizationCredentials', () => ({
  getOrganizationCredentials: mocks.getOrganizationCredentials,
}));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@renderer/utils')>()),
  assertIsLoggedInOrganization: vi.fn(),
  assertUserLoggedIn: vi.fn(),
}));

import { AutoFocusFirstInputDirective } from '@renderer/utils/autoFocus';
import NewPassword from '@renderer/pages/AccountSetup/components/NewPassword.vue';

const STRONG = 'Str0ng!Passw0rd#2026';

const stubs = {
  AppButton: {
    props: ['disabled', 'loading'],
    template: '<button v-bind="$attrs" :disabled="disabled"><slot /></button>',
  },
  AppPasswordInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<input type="password" v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
};

const mountForm = () => {
  const handleContinue = vi.fn();
  const wrapper = mount(NewPassword, {
    props: { handleContinue },
    global: { stubs, directives: { 'focus-first-input': AutoFocusFirstInputDirective } },
    attachTo: document.body,
  });
  const newInput = wrapper.find('input[placeholder="New Password"]');
  const confirmInput = wrapper.find('input[placeholder="Confirm New Password"]');
  return { wrapper, handleContinue, newInput, confirmInput };
};

describe('AccountSetup NewPassword.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPassword.mockReturnValue('personal-pass');
    mocks.passwordModalOpened.mockReturnValue(false);
    mocks.changeOrganizationPassword.mockResolvedValue(true);
    mocks.getOrganizationCredentials.mockResolvedValue({ email: 'a@b.com', password: 'temp-pass' });
  });

  test('focuses the new password field when the page loads', async () => {
    const { wrapper, newInput } = mountForm();
    await flushPromises();

    expect(document.activeElement).toBe(newInput.element);
    wrapper.unmount();
  });

  test('does not ask for the temporary password again', () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    expect(wrapper.find('input[placeholder="Enter Temporary Password"]').exists()).toBe(false);
    expect(newInput.exists()).toBe(true);
    expect(confirmInput.exists()).toBe(true);
  });

  test('disables Continue until the new password is strong and confirmed', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();
    const button = wrapper.find('button[type="submit"]');

    expect(button.attributes('disabled')).toBeDefined();

    await newInput.setValue(STRONG);
    expect(button.attributes('disabled')).toBeDefined();

    await confirmInput.setValue('different');
    expect(button.attributes('disabled')).toBeDefined();

    await confirmInput.setValue(STRONG);
    expect(button.attributes('disabled')).toBeUndefined();
  });

  test('shows a mismatch message on blur and clears it once the values match', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue('different');
    await confirmInput.trigger('blur');
    expect(wrapper.text()).toContain('Passwords do not match.');

    await confirmInput.setValue(STRONG);
    expect(wrapper.text()).not.toContain('Passwords do not match.');
  });

  test('changes the password using the stored temporary password', async () => {
    const { wrapper, handleContinue, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.getOrganizationCredentials).toHaveBeenCalledWith(
      'org-1',
      'user-1',
      'personal-pass',
    );
    expect(mocks.changeOrganizationPassword).toHaveBeenCalledWith({
      serverUrl: 'http://org',
      organizationId: 'org-1',
      userId: 'user-1',
      email: 'a@b.com',
      currentPassword: 'temp-pass',
      newPassword: STRONG,
      personalPassword: 'personal-pass',
    });
    expect(handleContinue).toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledWith('Password changed successfully');
  });

  test('errors without calling the server when no stored credentials exist', async () => {
    mocks.getOrganizationCredentials.mockResolvedValue(null);
    const { wrapper, handleContinue, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.changeOrganizationPassword).not.toHaveBeenCalled();
    expect(mocks.toast.error).toHaveBeenCalledWith(
      'User credentials for this organization not found',
    );
    expect(handleContinue).not.toHaveBeenCalled();
  });

  test('does nothing while the personal password modal is open', async () => {
    mocks.getPassword.mockReturnValue(null);
    mocks.passwordModalOpened.mockReturnValue(true);
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.getOrganizationCredentials).not.toHaveBeenCalled();
    expect(mocks.changeOrganizationPassword).not.toHaveBeenCalled();
  });

  test('errors and does not continue when the stored credentials fail to update', async () => {
    mocks.changeOrganizationPassword.mockResolvedValue(false);
    const { wrapper, handleContinue, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.toast.error).toHaveBeenCalledWith(
      'User credentials for this organization not found',
    );
    expect(handleContinue).not.toHaveBeenCalled();
    expect(mocks.user.refetchUserState).not.toHaveBeenCalled();
  });

  test('shows the server error when changing the password fails', async () => {
    mocks.changeOrganizationPassword.mockRejectedValue(new Error('Server rejected'));
    const { wrapper, handleContinue, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.toast.error).toHaveBeenCalledWith('Server rejected');
    expect(mocks.user.refetchUserState).not.toHaveBeenCalled();
    expect(handleContinue).not.toHaveBeenCalled();
  });

  test('flags a weak new password on blur and clears it once strong', async () => {
    const { wrapper, newInput } = mountForm();

    await newInput.setValue('weak');
    await newInput.trigger('blur');
    expect(wrapper.text()).toContain('Invalid password.');

    await newInput.setValue(STRONG);
    expect(wrapper.text()).not.toContain('Invalid password.');
  });

  test('does not flag empty fields on blur', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.trigger('blur');
    await confirmInput.trigger('blur');

    expect(wrapper.text()).not.toContain('Invalid password.');
    expect(wrapper.text()).not.toContain('Passwords do not match.');
  });

  test('clears the mismatch message when the new password is edited to match', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue('different');
    await confirmInput.trigger('blur');
    expect(wrapper.text()).toContain('Passwords do not match.');

    await newInput.setValue('different');
    expect(wrapper.text()).not.toContain('Passwords do not match.');
  });

  test('keeps the mismatch message when the new password changes but still differs', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue('different');
    await confirmInput.trigger('blur');
    await newInput.setValue(STRONG + '!');

    expect(wrapper.text()).toContain('Passwords do not match.');
  });

  test('does not submit a mismatched password even if no field has been blurred', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue('different');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.getOrganizationCredentials).not.toHaveBeenCalled();
    expect(mocks.changeOrganizationPassword).not.toHaveBeenCalled();
  });

  test('does not submit a weak password even if no field has been blurred', async () => {
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue('weak');
    await confirmInput.setValue('weak');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.getOrganizationCredentials).not.toHaveBeenCalled();
    expect(mocks.changeOrganizationPassword).not.toHaveBeenCalled();
  });

  test('does not submit an empty form', async () => {
    const { wrapper } = mountForm();

    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.getPassword).not.toHaveBeenCalled();
    expect(mocks.changeOrganizationPassword).not.toHaveBeenCalled();
  });

  test('passes null/undefined for the personal password when none is required', async () => {
    mocks.getPassword.mockReturnValue(null);
    mocks.passwordModalOpened.mockReturnValue(false);
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(mocks.getOrganizationCredentials).toHaveBeenCalledWith('org-1', 'user-1', null);
    expect(mocks.changeOrganizationPassword).toHaveBeenCalledWith(
      expect.objectContaining({ personalPassword: null }),
    );
  });

  test('clears the weak password message when the field is emptied', async () => {
    const { wrapper, newInput } = mountForm();

    await newInput.setValue('weak');
    await newInput.trigger('blur');
    expect(wrapper.text()).toContain('Invalid password.');

    await newInput.setValue('');
    expect(wrapper.text()).not.toContain('Invalid password.');
  });

  test('keeps the weak password message while the value is still weak', async () => {
    const { wrapper, newInput } = mountForm();

    await newInput.setValue('weak');
    await newInput.trigger('blur');
    await newInput.setValue('weaker');

    expect(wrapper.text()).toContain('Invalid password.');
  });

  test('refetches user state only after the password change has completed', async () => {
    const order: string[] = [];
    mocks.changeOrganizationPassword.mockImplementation(async () => {
      order.push('change');
      return true;
    });
    mocks.user.refetchUserState.mockImplementation(async () => void order.push('state'));
    const { wrapper, newInput, confirmInput } = mountForm();

    await newInput.setValue(STRONG);
    await confirmInput.setValue(STRONG);
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(order).toEqual(['change', 'state']);
  });
});
