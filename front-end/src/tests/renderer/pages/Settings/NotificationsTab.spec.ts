// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import { NotificationType } from '@shared/interfaces';

import NotificationsTab from '@renderer/pages/Settings/components/NotificationsTab.vue';

const flags = vi.hoisted(() => ({ reviewer: true }));
const store = vi.hoisted(() => ({
  notificationsPreferences: {},
  inAppPreferences: {},
  updatePreferences: vi.fn(),
}));

vi.mock('@shared/constants', async importOriginal => ({
  ...(await importOriginal<object>()),
  get FEATURE_REVIEWER_ENABLED() {
    return flags.reviewer;
  },
}));
vi.mock('@renderer/stores/storeNotifications', () => ({ default: vi.fn(() => store) }));
vi.mock('@renderer/composables/useRedirectOnOnlyOrganization', () => ({ default: vi.fn() }));

const SwitchStub = {
  props: ['checked', 'name'],
  emits: ['update:checked'],
  template: '<input type="checkbox" :data-name="name" :checked="checked" />',
};

const mountTab = () => mount(NotificationsTab, { global: { stubs: { AppSwitch: SwitchStub } } });

describe('NotificationsTab.vue', () => {
  beforeEach(() => {
    flags.reviewer = true;
    store.updatePreferences.mockReset();
    store.notificationsPreferences = {
      [NotificationType.TRANSACTION_EXECUTED]: true,
      [NotificationType.TRANSACTION_REVIEWER_REJECTION]: false,
    };
  });

  test('shows the reviewer rejection toggle with its stored email value', () => {
    Object.assign(store.notificationsPreferences, {
      [NotificationType.TRANSACTION_REVIEWER_REJECTION]: true,
    });
    const wrapper = mountTab();
    const toggle = wrapper.find('[data-name="reviewer-rejection"]');
    expect(toggle.exists()).toBe(true);
    expect((toggle.element as HTMLInputElement).checked).toBe(true);
  });

  test('toggling it updates the email preference', () => {
    const wrapper = mountTab();
    const reviewer = wrapper
      .findAllComponents(SwitchStub)
      .find(c => c.props('name') === 'reviewer-rejection')!;
    reviewer.vm.$emit('update:checked', true);

    expect(store.updatePreferences).toHaveBeenCalledWith({
      type: NotificationType.TRANSACTION_REVIEWER_REJECTION,
      email: true,
    });
  });

  test('hides the toggle when the reviewer feature is off', () => {
    flags.reviewer = false;
    const wrapper = mountTab();
    expect(wrapper.find('[data-name="reviewer-rejection"]').exists()).toBe(false);
  });
});
