// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { reactive } from 'vue';
import { mount } from '@vue/test-utils';

import AutoLoginInOrganization from '@renderer/components/Organization/AutoLoginInOrganization.vue';

const mocks = vi.hoisted(() => ({
  userStore: {},
  refetchOrganizations: vi.fn(),
  selectOrganization: vi.fn(),
  tryAutoSignIn: vi.fn(),
}));

vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => mocks.userStore) }));
vi.mock('@renderer/stores/storeOrganizationConnection', () => ({
  default: vi.fn(() => ({ getConnectionStatus: vi.fn(() => 'connected') })),
}));
vi.mock('@renderer/composables/usePersonalPassword', () => ({
  default: () => ({ getPassword: vi.fn(() => null), passwordModalOpened: vi.fn(() => false) }),
}));
vi.mock('@renderer/composables/useVersionCheck', () => ({
  default: () => ({ performInitialVersionCheck: vi.fn() }),
}));
vi.mock('@renderer/services/organizationCredentials', () => ({
  tryAutoSignIn: mocks.tryAutoSignIn,
}));

const mountComponent = () =>
  mount(AutoLoginInOrganization, {
    global: { stubs: { AppModal: true, AppButton: true } },
  });

describe('AutoLoginInOrganization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.userStore = reactive({
      personal: { isLoggedIn: true, id: 'user-1', useKeychain: true },
      organizations: [
        { id: 'org-1', nickname: 'Org', isServerActive: true, loginRequired: true, isLoading: false },
      ],
      refetchOrganizations: mocks.refetchOrganizations,
      selectOrganization: mocks.selectOrganization,
      selectedOrganization: null,
    });
  });

  test('propagates sign-in errors', async () => {
    mocks.tryAutoSignIn.mockRejectedValue(new Error('boom'));
    const wrapper = mountComponent();

    await expect(wrapper.vm.triggerReauthentication()).rejects.toThrow('boom');
    expect(mocks.refetchOrganizations).not.toHaveBeenCalled();
  });

  test('refetches organizations after a successful sign in', async () => {
    mocks.tryAutoSignIn.mockResolvedValue([]);
    const wrapper = mountComponent();

    await wrapper.vm.triggerReauthentication();

    expect(mocks.refetchOrganizations).toHaveBeenCalled();
  });

  test('re-selects the stale logged-out selected org after sign in', async () => {
    mocks.tryAutoSignIn.mockResolvedValue([]);
    const selected = {
      id: 'org-1',
      isServerActive: true,
      loginRequired: true,
      isLoading: false,
    };
    (mocks.userStore as { selectedOrganization: unknown }).selectedOrganization = selected;
    const wrapper = mountComponent();

    await wrapper.vm.triggerReauthentication();

    expect(mocks.selectOrganization).toHaveBeenCalledWith(selected);
  });

  test('does not re-select when nothing is selected', async () => {
    mocks.tryAutoSignIn.mockResolvedValue([]);
    const wrapper = mountComponent();

    await wrapper.vm.triggerReauthentication();

    expect(mocks.selectOrganization).not.toHaveBeenCalled();
  });

  test('does not re-select an organization that is already logged in', async () => {
    mocks.tryAutoSignIn.mockResolvedValue([]);
    (mocks.userStore as { selectedOrganization: unknown }).selectedOrganization = {
      id: 'org-1',
      isServerActive: true,
      loginRequired: false,
      isLoading: false,
    };
    const wrapper = mountComponent();

    await wrapper.vm.triggerReauthentication();

    expect(mocks.selectOrganization).not.toHaveBeenCalled();
  });
});
