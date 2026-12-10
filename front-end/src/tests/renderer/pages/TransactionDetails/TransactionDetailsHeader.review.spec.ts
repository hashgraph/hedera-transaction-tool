// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';

import { TransactionStatus } from '@shared/interfaces';
import TransactionDetailsHeader from '@renderer/pages/TransactionDetails/components/TransactionDetailsHeader.vue';
import { ToastManager } from '@renderer/utils/ToastManager.ts';

const userStore = vi.hoisted(() => ({
  personal: { id: 'user-id' },
  selectedOrganization: { userId: 7, serverUrl: 'https://org', userKeys: [] },
  keyPairs: [{ public_key: 'pk1' }] as { public_key: string }[],
}));

vi.mock('@shared/constants', async importOriginal => ({
  ...(await importOriginal<object>()),
  FEATURE_REVIEWER_ENABLED: true,
}));
vi.mock('vue-router', () => ({ useRouter: () => ({ back: vi.fn() }) }));
vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({ mirrorNodeBaseURL: '' })),
}));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => ({ contacts: [{ user: { id: 1 }, userKeys: [{ id: 77 }] }] })),
}));
vi.mock('@renderer/stores/storeNextTransactionV2.ts', () => ({
  default: vi.fn(() => ({ contextStack: [], hasNext: false })),
}));
vi.mock('@renderer/services/organization', () => ({
  getUserShouldApprove: vi.fn().mockResolvedValue(false),
}));
vi.mock('@hiero-ledger/sdk', async importOriginal => ({
  ...(await importOriginal<object>()),
  Transaction: { fromBytes: vi.fn(() => ({})) },
}));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<object>()),
  hexToUint8Array: vi.fn(() => new Uint8Array()),
  isLoggedInOrganization: vi.fn(() => true),
  usersPublicRequiredToSign: vi.fn().mockResolvedValue([]),
}));
vi.mock('@renderer/utils/sdk/transactions.ts', () => ({ getTransactionType: vi.fn() }));

const AppButtonStub = defineComponent({
  props: { type: { type: String, default: 'button' } },
  template: '<button v-bind="$attrs" :type="type"><slot /></button>',
});

const member = (userId: number, keyId: number, accepted: boolean | null) => ({
  userId,
  userKey: { id: keyId, publicKey: `pk${keyId}` },
  accepted,
  note: null,
  signature: null,
  actionedAt: null,
});

const mountHeader = (
  members: ReturnType<typeof member>[],
  status = TransactionStatus.READY_FOR_REVIEW,
  reviewBlocked = false,
) =>
  mount(TransactionDetailsHeader, {
    props: {
      organizationTransaction: {
        id: 1,
        transactionId: 'x',
        creatorKeyId: 77,
        status,
        isManual: false,
        reviewerLists: [{ id: 1, name: 'A', description: null, threshold: 1, members }],
      } as any,
      localTransaction: null,
      sdkTransaction: null,
      onAction: vi.fn().mockResolvedValue(undefined),
      reviewBlocked,
    },
    global: {
      provide: { [ToastManager.injectKey]: new ToastManager() },
      stubs: {
        AppButton: AppButtonStub,
        AppDropDown: true,
        NextTransactionCursor: true,
        SplitSignButtonDropdown: true,
        BreadCrumb: true,
        ReviewTransactionController: true,
        CreatorSignatureConfirmModal: true,
      },
    },
  });

describe('TransactionDetailsHeader.vue review actions', () => {
  beforeEach(() => {
    userStore.keyPairs = [{ public_key: 'pk1' }];
  });

  test('shows an enabled Accept as the primary action for a pending reviewer', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const accept = wrapper.find('[data-testid="button-accept-review"]');
    expect(accept.exists()).toBe(true);
    expect(accept.attributes('disabled')).toBeUndefined();
    expect(wrapper.find('[data-testid="button-sign-org-transaction"]').exists()).toBe(false);
  });

  test('shows Reject beside Accept rather than only in the dropdown', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    expect(wrapper.find('[data-testid="button-reject-review"]').exists()).toBe(true);
  });

  test('disables Accept when none of the needed keys are available', async () => {
    userStore.keyPairs = [];
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    expect(wrapper.find('[data-testid="button-accept-review"]').attributes('disabled')).toBeDefined();
    // Reject is always shown with Accept, just disabled too
    const reject = wrapper.find('[data-testid="button-reject-review"]');
    expect(reject.exists()).toBe(true);
    expect(reject.attributes('disabled')).toBeDefined();
  });

  test('explains in a tooltip on the buttons when none of the needed keys are available', async () => {
    userStore.keyPairs = [];
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const buttons = wrapper.find('[data-testid="div-review-buttons"]');
    expect(buttons.attributes('data-bs-toggle')).toBe('tooltip');
    expect(buttons.attributes('data-bs-title')).toContain('available on this device');
  });

  test('has no tooltip when a needed key is available', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const buttons = wrapper.find('[data-testid="div-review-buttons"]');
    expect(buttons.attributes('data-bs-toggle')).toBeUndefined();
    expect(buttons.attributes('data-bs-title')).toBeUndefined();
  });

  test('shows no review action when the user has already reviewed', async () => {
    const wrapper = mountHeader([member(7, 1, true)]);
    await flushPromises();
    expect(wrapper.find('[data-testid="button-accept-review"]').exists()).toBe(false);
  });

  test('shows no review action once the review phase is over', async () => {
    const wrapper = mountHeader([member(7, 1, null)], TransactionStatus.WAITING_FOR_SIGNATURES);
    await flushPromises();
    expect(wrapper.find('[data-testid="button-accept-review"]').exists()).toBe(false);
  });

  test.each([
    ['button-accept-review', true],
    ['button-reject-review', false],
  ])('clicking %s starts the review controller with accepted=%s', async (testId, accepted) => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
    expect(controller.props('activate')).toBe(false);

    await wrapper.find(`[data-testid="${testId}"]`).trigger('click');

    expect(controller.props('activate')).toBe(true);
    expect(controller.props('accepted')).toBe(accepted);
  });

  test('lets the review controller release the flag once it is done, so a review can start again', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });

    await wrapper.find('[data-testid="button-accept-review"]').trigger('click');
    expect(controller.props('activate')).toBe(true);

    controller.vm.$emit('update:activate', false);
    await flushPromises();
    expect(controller.props('activate')).toBe(false);

    await wrapper.find('[data-testid="button-reject-review"]').trigger('click');
    expect(controller.props('activate')).toBe(true);
    expect(controller.props('accepted')).toBe(false);
  });

  test('does not start a review when the buttons are disabled for lack of a key', async () => {
    userStore.keyPairs = [];
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
    // A disabled button cannot be clicked
    await wrapper.find('[data-testid="button-accept-review"]').trigger('click');
    expect(controller.props('activate')).toBe(false);
  });

  test('leaves the approver Reject out of the review buttons', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    expect(wrapper.find('[data-testid="button-reject-org-transaction"]').exists()).toBe(false);
  });

  test('disables Accept and Reject, but keeps them visible, when the review data is inconsistent', async () => {
    const wrapper = mountHeader([member(7, 1, null)], TransactionStatus.READY_FOR_REVIEW, true);
    await flushPromises();

    for (const testId of ['button-accept-review', 'button-reject-review']) {
      const button = wrapper.find(`[data-testid="${testId}"]`);
      expect(button.exists()).toBe(true);
      expect(button.attributes('disabled')).toBeDefined();
    }
    const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
    await wrapper.find('[data-testid="button-accept-review"]').trigger('click');
    expect(controller.props('activate')).toBe(false);
  });
});
