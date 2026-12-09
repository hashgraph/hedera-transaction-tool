// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive } from 'vue';

import ProfileTab from '@renderer/pages/Settings/components/ProfileTab.vue';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  userStore: {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
    personal: { id: 'local-user-id', useKeychain: false, email: 'local@example.com' } as {
      id: string;
      useKeychain: boolean;
      email?: string;
    } | null,
    selectedOrganization: null as null | {
      id: string;
      nickname: string;
      serverUrl: string;
      key: string;
      email?: string;
      admin?: boolean;
      canViewReports?: boolean;
    },
    logout: vi.fn(),
    refetchAccounts: vi.fn(),
    refetchKeys: vi.fn(),
    setPassword: vi.fn(),
    selectOrganization: vi.fn(),
    refetchOrganizationTokens: vi.fn(),
  },
  getPasswordAsync: vi.fn(),
  changePasswordUser: vi.fn(),
  organizationChangePassword: vi.fn(),
  organizationLogin: vi.fn(),
  encryptOrganizationPassword: vi.fn(),
  updateOrganizationCredentials: vi.fn(),
  organizationLogout: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  getApiKeyStatus: vi.fn(),
  createApiKey: vi.fn(),
  regenerateApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: vi.fn(() => ({
    push: mocks.routerPush,
  })),
}));

vi.mock('@renderer/stores/storeUser', () => {
  // vi.mock factories run lazily (on first import of the mocked module), after this
  // file's own top-level `reactive` import is live - unlike `vi.hoisted` callbacks.
  // Reassigning mocks.userStore to the reactive-wrapped version means a later
  // `mocks.userStore.selectedOrganization = x` mutates the same proxy the mounted
  // component reads from, so watchers/computeds relying on it actually fire - same as
  // the real Pinia store.
  mocks.userStore = reactive(mocks.userStore);
  return {
    default: vi.fn(() => mocks.userStore),
  };
});

vi.mock('@renderer/composables/useLoader', () => ({
  default: vi.fn(() => async (callback: () => Promise<void>) => callback()),
}));

vi.mock('@renderer/composables/user/useDateTimeSetting.ts', () => ({
  default: vi.fn(() => ({
    isUtcSelected: { value: false },
  })),
}));

vi.mock('@renderer/composables/usePersonalPassword', () => ({
  default: vi.fn(() => ({
    getPasswordAsync: mocks.getPasswordAsync,
  })),
}));

vi.mock('@renderer/services/userService', () => ({
  changePassword: mocks.changePasswordUser,
}));

vi.mock('@renderer/services/organization/auth', () => ({
  changePassword: mocks.organizationChangePassword,
  login: mocks.organizationLogin,
}));

vi.mock('@renderer/services/organizationCredentials', () => ({
  encryptOrganizationPassword: mocks.encryptOrganizationPassword,
  updateOrganizationCredentials: mocks.updateOrganizationCredentials,
}));

vi.mock('@renderer/services/organization', () => ({
  logout: mocks.organizationLogout,
  getApiKeyStatus: mocks.getApiKeyStatus,
  createApiKey: mocks.createApiKey,
  regenerateApiKey: mocks.regenerateApiKey,
  revokeApiKey: mocks.revokeApiKey,
}));

vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: {
    inject: vi.fn(() => ({
      error: mocks.toastError,
      success: mocks.toastSuccess,
    })),
  },
}));

vi.mock('@renderer/utils', () => ({
  assertUserLoggedIn: vi.fn(),
  getErrorMessage: vi.fn((error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  ),
  isLoggedInOrganization: vi.fn((organization: unknown) => organization !== null),
  isPasswordStrong: vi.fn((value: string) => ({
    length: value.length >= 10,
    result: value.length >= 10,
  })),
  isUserLoggedIn: vi.fn((user: unknown) => user !== null),
  toggleAuthTokenInSessionStorage: vi.fn(),
}));

const stubs = {
  AppButton: {
    props: ['disabled', 'type'],
    template: '<button v-bind="$attrs" :disabled="disabled" :type="type"><slot /></button>',
  },
  AppCustomIcon: {
    template: '<div />',
  },
  AppModal: {
    props: ['show'],
    template: '<div v-if="show"><slot /></div>',
  },
  AppPasswordInput: {
    props: ['modelValue'],
    template:
      '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" @blur="$emit(\'blur\', $event)" />',
  },
  ResetDataModal: {
    template: '<div />',
  },
};

const ORG = {
  id: 'org-1',
  nickname: 'Acme',
  serverUrl: 'https://acme.example',
  key: 'org-key',
  email: 'org@acme.example',
};

const STRONG_OLD = 'old-password';
const STRONG_NEW = 'new-strong-password';

// Now that the mocked user store is reactive (see the storeUser mock above), a
// component left mounted from a prior test keeps its watchers live and reacts to
// later tests' store mutations too, inflating mock call counts across the suite -
// so every mounted wrapper must be unmounted before the next test runs.
let activeWrapper: ReturnType<typeof mount> | null = null;
afterEach(() => {
  activeWrapper?.unmount();
  activeWrapper = null;
});

const mountProfile = () => {
  activeWrapper = mount(ProfileTab, { global: { stubs } });
  return activeWrapper;
};

const setPasswords = async (wrapper: ReturnType<typeof mountProfile>, current: string, next: string) => {
  await wrapper.find('[data-testid="input-current-password"]').setValue(current);
  await wrapper.find('[data-testid="input-new-password"]').setValue(next);
};

const openConfirm = async (wrapper: ReturnType<typeof mountProfile>) => {
  await wrapper.find('form').trigger('submit');
};

const clickConfirm = async (wrapper: ReturnType<typeof mountProfile>) => {
  await wrapper.find('[data-testid="button-confirm-change-password"]').trigger('click');
  await flushPromises();
};

describe('settings profile coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.organizationLogin.mockResolvedValue({ id: 1, jwtToken: 'new-jwt' });
    mocks.updateOrganizationCredentials.mockResolvedValue(true);
    // Second encrypt call in the org flow is the fresh JWT; first (the password) is overridden per test
    mocks.encryptOrganizationPassword.mockImplementation(async (value: string) => `enc:${value}`);
    mocks.userStore.personal = { id: 'local-user-id', useKeychain: false, email: 'local@example.com' };
    mocks.userStore.selectedOrganization = null;

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(),
      },
    });
  });

  describe('local user (no organization) flow', () => {
    test('renders password form for email/password users', () => {
      const wrapper = mountProfile();

      expect(wrapper.find('[data-testid="input-current-password"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="input-new-password"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="button-change-password"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="button-logout"]').exists()).toBe(true);
    });

    test('keeps change password disabled for weak new password', async () => {
      const wrapper = mountProfile();

      await setPasswords(wrapper, STRONG_OLD, '123456789');

      expect(
        wrapper.find('[data-testid="button-change-password"]').attributes('disabled'),
      ).toBeDefined();
    });

    test('shows invalid password inline message on blur', async () => {
      const wrapper = mountProfile();

      await wrapper.find('[data-testid="input-new-password"]').setValue('123456789');
      await wrapper.find('[data-testid="input-new-password"]').trigger('blur');

      expect(wrapper.text()).toContain('Invalid password');
    });

    test('opens confirmation modal when password form is valid', async () => {
      const wrapper = mountProfile();

      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);

      expect(wrapper.text()).toContain('Change Password?');
      expect(wrapper.find('[data-testid="button-confirm-change-password"]').exists()).toBe(true);
    });

    test('happy path: calls user changePassword, refetches keys, clears fields, opens success modal', async () => {
      mocks.changePasswordUser.mockResolvedValueOnce(undefined);
      mocks.userStore.refetchKeys.mockResolvedValueOnce(undefined);
      mocks.userStore.refetchAccounts.mockResolvedValueOnce(undefined);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.changePasswordUser).toHaveBeenCalledWith(
        'local-user-id',
        STRONG_OLD,
        STRONG_NEW,
      );
      expect(mocks.userStore.setPassword).toHaveBeenCalledWith(STRONG_NEW);
      expect(mocks.userStore.refetchKeys).toHaveBeenCalled();
      expect(mocks.userStore.refetchAccounts).toHaveBeenCalled();
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe('');
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe('');
      expect(wrapper.text()).toContain('Password Changed Successfully');
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    test('error path: surfaces toast and preserves the form when changePassword throws', async () => {
      mocks.changePasswordUser.mockRejectedValueOnce(new Error('Wrong current password'));

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.toastError).toHaveBeenCalledWith('Wrong current password');
      expect(mocks.userStore.setPassword).not.toHaveBeenCalled();
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_OLD);
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_NEW);
      expect(wrapper.text()).not.toContain('Password Changed Successfully');
    });
  });

  describe('organization flow', () => {
    beforeEach(() => {
      mocks.userStore.selectedOrganization = { ...ORG };
    });

    test('happy path (keychain mode): encrypts first, then rotates BE, then writes encrypted blob to local DB', async () => {
      mocks.userStore.personal = { id: 'local-user-id', useKeychain: true };

      const encryptedBlob = 'encrypted-blob';
      mocks.getPasswordAsync.mockResolvedValueOnce(null);
      mocks.encryptOrganizationPassword.mockResolvedValueOnce(encryptedBlob);
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(true);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      const encryptOrder = mocks.encryptOrganizationPassword.mock.invocationCallOrder[0];
      const beOrder = mocks.organizationChangePassword.mock.invocationCallOrder[0];
      const dbOrder = mocks.updateOrganizationCredentials.mock.invocationCallOrder[0];
      expect(encryptOrder).toBeLessThan(beOrder);
      expect(beOrder).toBeLessThan(dbOrder);

      expect(mocks.encryptOrganizationPassword).toHaveBeenCalledWith(STRONG_NEW, undefined);
      expect(mocks.organizationChangePassword).toHaveBeenCalledWith(
        ORG.serverUrl,
        STRONG_OLD,
        STRONG_NEW,
      );
      expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
        ORG.id,
        'local-user-id',
        undefined,
        encryptedBlob,
        'enc:new-jwt',
        undefined,
        true,
      );

      expect(wrapper.text()).toContain('Password Changed Successfully');
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe('');
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe('');
      expect(mocks.toastError).not.toHaveBeenCalled();
    });

    test('signs in again with the new password and refreshes the in-memory tokens', async () => {
      mocks.getPasswordAsync.mockResolvedValueOnce(null);
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(true);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.organizationLogin).toHaveBeenCalledWith(ORG.serverUrl, ORG.email, STRONG_NEW);
      expect(mocks.userStore.refetchOrganizationTokens).toHaveBeenCalledTimes(1);
    });

    test('happy path (non-keychain): forwards the cached personal password as encryption key', async () => {
      mocks.userStore.personal = { id: 'local-user-id', useKeychain: false };
      mocks.getPasswordAsync.mockResolvedValueOnce('cached-personal-password');
      mocks.encryptOrganizationPassword.mockResolvedValueOnce('encrypted');
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(true);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.encryptOrganizationPassword).toHaveBeenCalledWith(
        STRONG_NEW,
        'cached-personal-password',
      );
    });

    test.each([
      ['Keychain access denied or unavailable'],
      ['No encryption method available'],
    ])(
      'encrypt failure mode "%s" surfaces to the toast and aborts before BE / DB',
      async message => {
        mocks.getPasswordAsync.mockResolvedValueOnce(null);
        mocks.encryptOrganizationPassword.mockRejectedValueOnce(new Error(message));

        const wrapper = mountProfile();
        await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
        await openConfirm(wrapper);
        await clickConfirm(wrapper);

        expect(mocks.organizationChangePassword).not.toHaveBeenCalled();
        expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
        expect(mocks.toastError).toHaveBeenCalledWith(message);

        expect(
          (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement)
            .value,
        ).toBe(STRONG_OLD);
        expect(
          (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
        ).toBe(STRONG_NEW);
        expect(wrapper.text()).toContain('Change Password?');
        expect(wrapper.text()).not.toContain('Password Changed Successfully');
      },
    );

    test('BE rotation failure after encrypt: DB never written, fields preserved', async () => {
      mocks.getPasswordAsync.mockResolvedValueOnce(null);
      mocks.encryptOrganizationPassword.mockResolvedValueOnce('encrypted');
      mocks.organizationChangePassword.mockRejectedValueOnce(new Error('Invalid old password'));

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.encryptOrganizationPassword).toHaveBeenCalled();
      expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledWith('Invalid old password');
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_OLD);
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_NEW);
    });

    test('DB write returns false -> raises domain error toast and preserves fields', async () => {
      mocks.getPasswordAsync.mockResolvedValueOnce(null);
      mocks.encryptOrganizationPassword.mockResolvedValueOnce('encrypted');
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(false);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.toastError).toHaveBeenCalledWith('Failed to update organization credentials');
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_OLD);
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_NEW);
    });

    test('DB write rejects (IPC error) -> surfaces the thrown message and preserves fields', async () => {
      mocks.getPasswordAsync.mockResolvedValueOnce(null);
      mocks.encryptOrganizationPassword.mockResolvedValueOnce('encrypted');
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockRejectedValueOnce(
        new Error('Failed to update organization credentials'),
      );

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.toastError).toHaveBeenCalledWith('Failed to update organization credentials');
      expect(wrapper.text()).not.toContain('Password Changed Successfully');
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_OLD);
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_NEW);
    });

    test('user cancels the personal-password modal: no encrypt / BE / DB, no toast, fields preserved', async () => {
      mocks.getPasswordAsync.mockResolvedValueOnce(false);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.encryptOrganizationPassword).not.toHaveBeenCalled();
      expect(mocks.organizationChangePassword).not.toHaveBeenCalled();
      expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
      expect(mocks.toastError).not.toHaveBeenCalled();
      expect(
        (wrapper.find('[data-testid="input-current-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_OLD);
      expect(
        (wrapper.find('[data-testid="input-new-password"]').element as HTMLInputElement).value,
      ).toBe(STRONG_NEW);
    });

    test('personal-password modal submit: linear flow runs the full encrypt / BE / DB sequence', async () => {
      mocks.getPasswordAsync.mockResolvedValueOnce('entered-personal-password');
      mocks.encryptOrganizationPassword.mockResolvedValueOnce('encrypted-blob');
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(true);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);
      await clickConfirm(wrapper);

      expect(mocks.encryptOrganizationPassword).toHaveBeenCalledWith(
        STRONG_NEW,
        'entered-personal-password',
      );
      expect(mocks.organizationChangePassword).toHaveBeenCalledWith(
        ORG.serverUrl,
        STRONG_OLD,
        STRONG_NEW,
      );
      expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
        ORG.id,
        'local-user-id',
        undefined,
        'encrypted-blob',
        'enc:new-jwt',
        undefined,
        true,
      );
      expect(wrapper.text()).toContain('Password Changed Successfully');
    });

    test('confirm modal stays in loading state while getPasswordAsync is pending (no flicker between modals)', async () => {
      // Arrange: getPasswordAsync hangs until we resolve it manually, simulating the
      // personal-password modal being open on top of the confirm modal.
      let resolvePersonal: (value: string | false | null) => void = () => {};
      mocks.getPasswordAsync.mockReturnValueOnce(
        new Promise(resolve => {
          resolvePersonal = resolve;
        }),
      );
      mocks.encryptOrganizationPassword.mockResolvedValueOnce('encrypted');
      mocks.organizationChangePassword.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(true);

      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);

      wrapper.find('[data-testid="button-confirm-change-password"]').trigger('click');
      await flushPromises();

      expect(wrapper.text()).toContain('Change Password?');
      const confirmButton = wrapper.find('[data-testid="button-confirm-change-password"]');
      expect(confirmButton.attributes('disabled')).toBeDefined();

      resolvePersonal('entered-personal-password');
      await flushPromises();

      expect(wrapper.text()).toContain('Password Changed Successfully');
    });

    test('clicking Confirm with empty fields throws "Password cannot be empty" without side effects', async () => {
      const wrapper = mountProfile();
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);

      await wrapper.find('[data-testid="input-current-password"]').setValue('');
      await wrapper.find('[data-testid="input-new-password"]').setValue('');

      await clickConfirm(wrapper);

      expect(mocks.encryptOrganizationPassword).not.toHaveBeenCalled();
      expect(mocks.organizationChangePassword).not.toHaveBeenCalled();
      expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledWith('Password cannot be empty');
    });

    test('clicking Confirm after the new password becomes invalid raises the strength error', async () => {
      const wrapper = mountProfile();
      // Open the modal with a strong new password.
      await setPasswords(wrapper, STRONG_OLD, STRONG_NEW);
      await openConfirm(wrapper);

      const newPasswordInput = wrapper.find('[data-testid="input-new-password"]');
      await newPasswordInput.setValue('short');
      await newPasswordInput.trigger('blur');

      await clickConfirm(wrapper);

      expect(mocks.encryptOrganizationPassword).not.toHaveBeenCalled();
      expect(mocks.organizationChangePassword).not.toHaveBeenCalled();
      expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
      expect(mocks.toastError).toHaveBeenCalledWith(
        'Password must be at least 10 characters long',
      );
    });
  });

  describe('logout flow', () => {
    test('organization logout: logs out, clears local credentials, re-selects the org', async () => {
      mocks.userStore.selectedOrganization = { ...ORG };
      mocks.organizationLogout.mockResolvedValueOnce(undefined);
      mocks.updateOrganizationCredentials.mockResolvedValueOnce(true);

      const wrapper = mountProfile();
      await wrapper.find('[data-testid="button-logout"]').trigger('click');
      await flushPromises();

      expect(mocks.organizationLogout).toHaveBeenCalledWith(ORG.serverUrl);
      expect(mocks.updateOrganizationCredentials).toHaveBeenCalledWith(
        ORG.id,
        'local-user-id',
        undefined,
        '',
        null,
      );
      expect(mocks.userStore.selectOrganization).toHaveBeenCalledWith({
        id: ORG.id,
        nickname: ORG.nickname,
        serverUrl: ORG.serverUrl,
        key: ORG.key,
      });
    });

    test('local-user logout: clears HTX_USER from localStorage, calls store.logout, pushes to login route', async () => {
      mocks.userStore.selectedOrganization = null;
      const removeItemSpy = vi.spyOn(window.localStorage, 'removeItem');

      const wrapper = mountProfile();
      await wrapper.find('[data-testid="button-logout"]').trigger('click');
      await flushPromises();

      expect(removeItemSpy).toHaveBeenCalledWith('htx_user');
      expect(mocks.userStore.logout).toHaveBeenCalled();
      expect(mocks.routerPush).toHaveBeenCalledWith({ name: 'login' });
      expect(mocks.organizationLogout).not.toHaveBeenCalled();
    });

    test('organization logout no-ops when there is no logged-in personal user', async () => {
      mocks.userStore.selectedOrganization = { ...ORG };
      mocks.userStore.personal = null;

      const wrapper = mountProfile();
      await wrapper.find('[data-testid="button-logout"]').trigger('click');
      await flushPromises();

      expect(mocks.organizationLogout).not.toHaveBeenCalled();
      expect(mocks.updateOrganizationCredentials).not.toHaveBeenCalled();
      expect(mocks.userStore.selectOrganization).not.toHaveBeenCalled();
    });
  });

  describe('keychain-only personal user (no organization)', () => {
    test('renders the Reset Application form instead of the password change form', () => {
      mocks.userStore.personal = { id: 'local-user-id', useKeychain: true };
      mocks.userStore.selectedOrganization = null;

      const wrapper = mountProfile();

      expect(wrapper.text()).toContain('Reset Application');
      expect(wrapper.find('[data-testid="input-current-password"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="input-new-password"]').exists()).toBe(false);
    });
  });

  describe('email display', () => {
    test('shows personal email for non-keychain user', () => {
      mocks.userStore.personal = { id: 'local-user-id', useKeychain: false, email: 'local@example.com' };
      mocks.userStore.selectedOrganization = null;

      const wrapper = mountProfile();

      expect(wrapper.text()).toContain('Email');
      expect(wrapper.text()).toContain('local@example.com');
    });

    test('shows organization email when an org is selected', () => {
      mocks.userStore.selectedOrganization = { ...ORG };

      const wrapper = mountProfile();

      expect(wrapper.text()).toContain('Email');
      expect(wrapper.text()).toContain('org@acme.example');
    });

    test('falls back to personal email when org has no email', () => {
      mocks.userStore.selectedOrganization = { ...ORG, email: undefined };

      const wrapper = mountProfile();

      expect(wrapper.text()).toContain('Email');
      expect(wrapper.text()).toContain('local@example.com');
    });

    test('does not render email section for keychain-only user with no org', () => {
      mocks.userStore.personal = { id: 'local-user-id', useKeychain: true };
      mocks.userStore.selectedOrganization = null;

      const wrapper = mountProfile();

      expect(wrapper.text()).not.toContain('Email');
    });
  });

  describe('API key management', () => {
    test('hides the API key section for a local (non-organization) user', () => {
      mocks.userStore.selectedOrganization = null;

      const wrapper = mountProfile();

      expect(wrapper.text()).not.toContain('API Key');
      expect(mocks.getApiKeyStatus).not.toHaveBeenCalled();
    });

    test('hides the API key section for an org member without report access', () => {
      mocks.userStore.selectedOrganization = { ...ORG, admin: false, canViewReports: false };

      const wrapper = mountProfile();

      expect(wrapper.text()).not.toContain('API Key');
      expect(mocks.getApiKeyStatus).not.toHaveBeenCalled();
    });

    test('shows a loader while the key status is being fetched, for an admin', async () => {
      mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
      let resolveStatus: (value: unknown) => void = () => {};
      mocks.getApiKeyStatus.mockReturnValueOnce(
        new Promise(resolve => {
          resolveStatus = resolve;
        }),
      );

      const wrapper = mountProfile();
      await flushPromises();

      expect(wrapper.find('[data-testid="div-loader"]').exists()).toBe(true);

      resolveStatus({
        hasKey: false,
        keyId: null,
        createdAt: null,
        lastUsedAt: null,
        revokedAt: null,
        revokedReason: null,
        idleExpiryDays: 180,
      });
      await flushPromises();

      expect(wrapper.find('[data-testid="div-loader"]').exists()).toBe(false);
    });

    test('shows the API key section for a member with report access, even without admin', async () => {
      mocks.userStore.selectedOrganization = { ...ORG, admin: false, canViewReports: true };
      mocks.getApiKeyStatus.mockResolvedValueOnce({
        hasKey: false,
        keyId: null,
        createdAt: null,
        lastUsedAt: null,
        revokedAt: null,
        revokedReason: null,
        idleExpiryDays: 180,
      });

      const wrapper = mountProfile();
      await flushPromises();

      expect(wrapper.text()).toContain('API Key');
      expect(mocks.getApiKeyStatus).toHaveBeenCalledWith(ORG.serverUrl);
    });

    describe('no existing key', () => {
      beforeEach(() => {
        mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
        mocks.getApiKeyStatus.mockResolvedValue({
          hasKey: false,
          keyId: null,
          createdAt: null,
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
      });

      test('shows the empty-state message and a Generate button', async () => {
        const wrapper = mountProfile();
        await flushPromises();

        expect(wrapper.find('[data-testid="p-no-api-key"]').text()).toBe(
          "You don't have an API key yet.",
        );
        expect(wrapper.find('[data-testid="button-generate-api-key"]').exists()).toBe(true);
      });

      test('generating a key reveals it once and refreshes the status', async () => {
        const wrapper = mountProfile();
        await flushPromises();

        mocks.createApiKey.mockResolvedValueOnce({ key: 'brand-new-key' });
        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: true,
          keyId: 'key-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });

        await wrapper.find('[data-testid="button-generate-api-key"]').trigger('click');
        await flushPromises();

        expect(mocks.createApiKey).toHaveBeenCalledWith(ORG.serverUrl);
        expect(wrapper.find('[data-testid="span-revealed-api-key"]').text()).toBe(
          'brand-new-key',
        );
        expect(mocks.getApiKeyStatus).toHaveBeenCalledTimes(2);
      });

      test('surfaces an error toast when key generation fails', async () => {
        mocks.createApiKey.mockRejectedValueOnce(new Error('Server rejected request'));

        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-generate-api-key"]').trigger('click');
        await flushPromises();

        expect(mocks.toastError).toHaveBeenCalledWith('Server rejected request');
        expect(wrapper.find('[data-testid="span-revealed-api-key"]').exists()).toBe(false);
      });
    });

    describe('revealed key', () => {
      beforeEach(() => {
        mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
        mocks.getApiKeyStatus.mockResolvedValue({
          hasKey: false,
          keyId: null,
          createdAt: null,
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
        mocks.createApiKey.mockResolvedValue({ key: 'brand-new-key' });
      });

      test('copies the revealed key to the clipboard', async () => {
        const wrapper = mountProfile();
        await flushPromises();
        await wrapper.find('[data-testid="button-generate-api-key"]').trigger('click');
        await flushPromises();

        await wrapper.find('[data-testid="button-copy-api-key"]').trigger('click');

        expect(navigator.clipboard.writeText).toHaveBeenCalledWith('brand-new-key');
        expect(mocks.toastSuccess).toHaveBeenCalledWith('API key copied to clipboard');
      });

      test('shows an error toast instead of a success toast when the clipboard write fails', async () => {
        vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(
          new Error('clipboard denied'),
        );

        const wrapper = mountProfile();
        await flushPromises();
        await wrapper.find('[data-testid="button-generate-api-key"]').trigger('click');
        await flushPromises();

        await wrapper.find('[data-testid="button-copy-api-key"]').trigger('click');
        await flushPromises();

        expect(mocks.toastSuccess).not.toHaveBeenCalledWith('API key copied to clipboard');
        expect(mocks.toastError).toHaveBeenCalledWith('clipboard denied');
      });

      test('dismissing the revealed key falls back to the active-key summary', async () => {
        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: false,
          keyId: null,
          createdAt: null,
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        }).mockResolvedValueOnce({
          hasKey: true,
          keyId: 'key-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });

        const wrapper = mountProfile();
        await flushPromises();
        await wrapper.find('[data-testid="button-generate-api-key"]').trigger('click');
        await flushPromises();

        await wrapper.find('[data-testid="button-dismiss-revealed-api-key"]').trigger('click');
        await flushPromises();

        expect(wrapper.find('[data-testid="span-revealed-api-key"]').exists()).toBe(false);
        expect(wrapper.find('[data-testid="p-api-key-id"]').text()).toBe('key-1');
      });
    });

    describe('active key', () => {
      beforeEach(() => {
        mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
        mocks.getApiKeyStatus.mockResolvedValue({
          hasKey: true,
          keyId: 'key-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: '2026-01-05T00:00:00.000Z',
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
      });

      test('shows created/last-used/key-id details and no generate button', async () => {
        const wrapper = mountProfile();
        await flushPromises();

        expect(wrapper.find('[data-testid="p-api-key-created-at"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="p-api-key-last-used-at"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="p-api-key-id"]').text()).toBe('key-1');
        expect(wrapper.find('[data-testid="button-generate-api-key"]').exists()).toBe(false);
      });

      test('regenerating replaces the key after confirmation', async () => {
        mocks.regenerateApiKey.mockResolvedValueOnce({ key: 'regenerated-key' });

        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-regenerate-api-key"]').trigger('click');
        await flushPromises();
        await wrapper
          .find('[data-testid="regenerate-api-key-confirm"]')
          .trigger('click');
        await flushPromises();

        expect(mocks.regenerateApiKey).toHaveBeenCalledWith(ORG.serverUrl);
        expect(wrapper.find('[data-testid="span-revealed-api-key"]').text()).toBe(
          'regenerated-key',
        );
        expect(mocks.getApiKeyStatus).toHaveBeenCalledTimes(2);
      });

      test('cancelling the regenerate confirmation makes no service call', async () => {
        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-regenerate-api-key"]').trigger('click');
        await flushPromises();
        const cancelButton = wrapper
          .findAll('button')
          .find(btn => btn.text() === 'Cancel');
        await cancelButton?.trigger('click');
        await flushPromises();

        expect(mocks.regenerateApiKey).not.toHaveBeenCalled();
      });

      test('surfaces an error toast when regeneration fails', async () => {
        mocks.regenerateApiKey.mockRejectedValueOnce(new Error('Regeneration failed'));

        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-regenerate-api-key"]').trigger('click');
        await flushPromises();
        await wrapper
          .find('[data-testid="regenerate-api-key-confirm"]')
          .trigger('click');
        await flushPromises();

        expect(mocks.toastError).toHaveBeenCalledWith('Regeneration failed');
      });

      test('revoking clears the key and refreshes the status after confirmation', async () => {
        mocks.revokeApiKey.mockResolvedValueOnce(undefined);
        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: true,
          keyId: 'key-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: '2026-01-05T00:00:00.000Z',
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        }).mockResolvedValueOnce({
          hasKey: true,
          keyId: 'key-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: '2026-01-05T00:00:00.000Z',
          revokedAt: '2026-01-06T00:00:00.000Z',
          revokedReason: 'user',
          idleExpiryDays: 180,
        });

        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-revoke-api-key"]').trigger('click');
        await flushPromises();
        await wrapper.find('[data-testid="revoke-api-key-confirm"]').trigger('click');
        await flushPromises();

        expect(mocks.revokeApiKey).toHaveBeenCalledWith(ORG.serverUrl);
        expect(mocks.toastSuccess).toHaveBeenCalledWith('API key revoked successfully');
        expect(wrapper.find('[data-testid="p-api-key-revoked-reason"]').text()).toBe(
          'Revoked by you',
        );
      });

      test('cancelling the revoke confirmation makes no service call', async () => {
        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-revoke-api-key"]').trigger('click');
        await flushPromises();
        const cancelButton = wrapper
          .findAll('button')
          .find(btn => btn.text() === 'Cancel');
        await cancelButton?.trigger('click');
        await flushPromises();

        expect(mocks.revokeApiKey).not.toHaveBeenCalled();
      });

      test('surfaces an error toast when revocation fails', async () => {
        mocks.revokeApiKey.mockRejectedValueOnce(new Error('Revocation failed'));

        const wrapper = mountProfile();
        await flushPromises();

        await wrapper.find('[data-testid="button-revoke-api-key"]').trigger('click');
        await flushPromises();
        await wrapper.find('[data-testid="revoke-api-key-confirm"]').trigger('click');
        await flushPromises();

        expect(mocks.toastError).toHaveBeenCalledWith('Revocation failed');
      });
    });

    describe('revoked key reasons', () => {
      beforeEach(() => {
        mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
      });

      test.each([
        ['user', 'Revoked by you'],
        ['permission_removed', 'Revoked — report access permission removed'],
        ['inactivity', 'Revoked — unused for 180 days'],
        ['something_unexpected', 'Revoked'],
      ])('maps revokedReason "%s" to "%s"', async (revokedReason, expectedLabel) => {
        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: true,
          keyId: 'key-1',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: '2026-01-06T00:00:00.000Z',
          revokedReason,
          idleExpiryDays: 180,
        });

        const wrapper = mountProfile();
        await flushPromises();

        expect(wrapper.find('[data-testid="p-api-key-revoked-reason"]').text()).toBe(
          expectedLabel,
        );
      });
    });

    test('surfaces an error toast when the initial status fetch fails', async () => {
      mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
      mocks.getApiKeyStatus.mockRejectedValueOnce(new Error('Could not reach server'));

      const wrapper = mountProfile();
      await flushPromises();

      expect(mocks.toastError).toHaveBeenCalledWith('Could not reach server');
      expect(wrapper.find('[data-testid="p-no-api-key"]').exists()).toBe(true);
    });

    describe('switching organizations while mounted', () => {
      test('resets the revealed key and reloads status for the newly selected organization', async () => {
        mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: false,
          keyId: null,
          createdAt: null,
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
        mocks.createApiKey.mockResolvedValueOnce({ key: 'org-a-key' });

        const wrapper = mountProfile();
        await flushPromises();
        await wrapper.find('[data-testid="button-generate-api-key"]').trigger('click');
        await flushPromises();

        expect(wrapper.find('[data-testid="span-revealed-api-key"]').text()).toBe('org-a-key');

        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: true,
          keyId: 'other-org-key',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
        mocks.userStore.selectedOrganization = {
          ...ORG,
          id: 'org-2',
          serverUrl: 'https://other.example',
          admin: true,
          canViewReports: false,
        };
        await flushPromises();

        expect(wrapper.find('[data-testid="span-revealed-api-key"]').exists()).toBe(false);
        expect(mocks.getApiKeyStatus).toHaveBeenLastCalledWith('https://other.example');
        expect(wrapper.find('[data-testid="p-api-key-id"]').text()).toBe('other-org-key');
      });

      test('ignores a status response for an organization that is no longer selected', async () => {
        mocks.userStore.selectedOrganization = { ...ORG, admin: true, canViewReports: false };
        let resolveFirstStatus: (value: unknown) => void = () => {};
        mocks.getApiKeyStatus.mockReturnValueOnce(
          new Promise(resolve => {
            resolveFirstStatus = resolve;
          }),
        );

        const wrapper = mountProfile();
        await flushPromises();

        mocks.getApiKeyStatus.mockResolvedValueOnce({
          hasKey: true,
          keyId: 'other-org-key',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
        mocks.userStore.selectedOrganization = {
          ...ORG,
          id: 'org-2',
          serverUrl: 'https://other.example',
          admin: true,
          canViewReports: false,
        };
        await flushPromises();

        // The first (org-1) request finally resolves after org-2 is already selected -
        // its stale result must not overwrite org-2's status.
        resolveFirstStatus({
          hasKey: true,
          keyId: 'org-1-key',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
          revokedAt: null,
          revokedReason: null,
          idleExpiryDays: 180,
        });
        await flushPromises();

        expect(wrapper.find('[data-testid="p-api-key-id"]').text()).toBe('other-org-key');
      });
    });
  });
});
