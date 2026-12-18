import { beforeEach, describe, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import ReviewTransactionController from '@renderer/pages/TransactionDetails/ReviewTransactionController.vue';
import { ToastManager } from '@renderer/utils/ToastManager';

const submitMock = vi.hoisted(() => vi.fn());
const signMock = vi.hoisted(() => vi.fn());
const forgetMock = vi.hoisted(() => vi.fn());
const callbackMock = vi.hoisted(() => vi.fn());

vi.mock('@renderer/caches/AppCache', () => ({
  AppCache: { inject: () => ({ backendTransaction: { forgetTransaction: forgetMock } }) },
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: vi.fn(() => ({
    personal: { id: 'p1' },
    selectedOrganization: { userId: 7, serverUrl: 'http://org' },
    keyPairs: [{ public_key: 'pk1' }],
  })),
}));
vi.mock('@renderer/services/organization', () => ({ submitTransactionReview: submitMock }));
vi.mock('@renderer/services/reviewerReviewService', async importOriginal => ({
  ...(await importOriginal<object>()),
  signReviewAttestations: signMock,
  checkReviewHashConsistency: vi.fn().mockResolvedValue('consistent'),
}));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<object>()),
  assertUserLoggedIn: vi.fn(),
  assertIsLoggedInOrganization: vi.fn(),
}));

const transaction = {
  id: 5,
  transactionId: '0.0.1@1.0',
  reviewerLists: [
    {
      id: 1,
      name: 'A',
      description: null,
      threshold: 1,
      members: [
        {
          userId: 7,
          userKey: { id: 1, publicKey: 'pk1' },
          accepted: null,
          note: null,
          signature: null,
        },
        {
          userId: 7,
          userKey: { id: 2, publicKey: 'pk2' },
          accepted: null,
          note: null,
          signature: null,
        },
      ],
    },
  ],
} as any;

// Expose the ActionController's callback so the test can run what it would run
const ActionControllerStub = {
  props: ['actionCallback', 'activate', 'progressText', 'progressTitle'],
  emits: ['update:activate'],
  template: '<div data-testid="ac" />',
};
const AppModalStub = {
  props: ['show'],
  emits: ['update:show'],
  template: '<div><slot /></div>',
};

const mountController = (accepted: boolean, tx: unknown = transaction) =>
  mount(ReviewTransactionController, {
    props: { transaction: tx as never, accepted, callback: callbackMock, activate: false },
    global: {
      provide: { [ToastManager.injectKey]: { success: vi.fn(), error: vi.fn() } },
      stubs: { ActionController: ActionControllerStub, AppModal: AppModalStub },
    },
  });

describe('ReviewTransactionController.vue', () => {
  beforeEach(() => {
    forgetMock.mockReset();
    callbackMock.mockReset().mockResolvedValue(undefined);
    submitMock.mockReset().mockResolvedValue(undefined);
    signMock.mockReset().mockResolvedValue([{ userKeyId: 1, signature: 'aa' }]);
  });

  test('accept signs with only the locally available key and submits without a note', async () => {
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    const ac = wrapper.findComponent(ActionControllerStub);
    expect(ac.props('activate')).toBe(true);
    await ac.props('actionCallback')(null);

    expect(signMock.mock.calls[0][3]).toEqual([{ userKeyId: 1, publicKey: 'pk1' }]);
    expect(signMock.mock.calls[0][2]).toBeNull();
    expect(submitMock).toHaveBeenCalledWith('http://org', 5, true, null, [
      { userKeyId: 1, signature: 'aa' },
    ]);
  });

  test('drops the cached transaction before refreshing so the page shows the new review', async () => {
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();
    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    expect(forgetMock).toHaveBeenCalledWith(transaction, 'http://org');
    expect(forgetMock.mock.invocationCallOrder[0]).toBeLessThan(
      callbackMock.mock.invocationCallOrder[0],
    );
  });

  test('reject asks for a note first and submits it trimmed', async () => {
    const wrapper = mountController(false);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    const ac = wrapper.findComponent(ActionControllerStub);
    expect(ac.props('activate')).toBe(false);

    await wrapper.find('[data-testid="textarea-reject-note"]').setValue('  too risky ');
    await wrapper.find('[data-testid="button-confirm-reject-review"]').trigger('click');
    await flushPromises();
    expect(ac.props('activate')).toBe(true);

    await ac.props('actionCallback')(null);
    expect(submitMock).toHaveBeenCalledWith('http://org', 5, false, 'too risky', expect.any(Array));
  });

  test('still clears the cache and refreshes when the submit fails', async () => {
    submitMock.mockRejectedValue(new Error('boom'));
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')(null),
    ).rejects.toThrow('boom');

    expect(forgetMock).toHaveBeenCalledTimes(1);
    expect(callbackMock).toHaveBeenCalledTimes(1);
    expect(callbackMock).toHaveBeenCalledWith(false);
  });

  test('reports the review as submitted only after it went through', async () => {
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(callbackMock).toHaveBeenCalledTimes(1);
    expect(callbackMock).toHaveBeenCalledWith(true);
  });

  test('reports a failed signing as not submitted', async () => {
    signMock.mockRejectedValue(new Error('no frozen bytes'));
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')(null),
    ).rejects.toThrow('no frozen bytes');

    expect(callbackMock).toHaveBeenCalledWith(false);
  });

  test('does not sign or submit when signing fails', async () => {
    signMock.mockRejectedValue(new Error('no frozen bytes'));
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')(null),
    ).rejects.toThrow('no frozen bytes');
    expect(submitMock).not.toHaveBeenCalled();
  });

  test('the reject confirm button is disabled until a non-blank note is entered', async () => {
    const wrapper = mountController(false);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    const confirm = wrapper.find('[data-testid="button-confirm-reject-review"]');
    expect(confirm.attributes('disabled')).toBeDefined();
    await wrapper.find('[data-testid="textarea-reject-note"]').setValue('   ');
    expect(confirm.attributes('disabled')).toBeDefined();
    await wrapper.find('[data-testid="textarea-reject-note"]').setValue('real reason');
    expect(confirm.attributes('disabled')).toBeUndefined();
  });

  test('cancelling the note dialog does not start the action and clears activate', async () => {
    const wrapper = mountController(false);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    await wrapper.find('button.w-100').trigger('click');
    await flushPromises();

    expect(wrapper.findComponent(ActionControllerStub).props('activate')).toBe(false);
    expect(wrapper.emitted('update:activate')?.at(-1)).toEqual([false]);
    expect(submitMock).not.toHaveBeenCalled();
  });

  test('a blank note never starts the reject, even if confirm is somehow triggered', async () => {
    const wrapper = mountController(false);
    await wrapper.setProps({ activate: true });
    await flushPromises();
    await wrapper.find('[data-testid="textarea-reject-note"]').setValue('   ');

    (wrapper.vm as unknown as { handleNoteConfirm: () => void }).handleNoteConfirm();
    await flushPromises();

    expect(wrapper.findComponent(ActionControllerStub).props('activate')).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  test('has nothing to review without a transaction: reports the failure and still refreshes', async () => {
    const wrapper = mountController(true, null);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')(null),
    ).rejects.toThrow('Transaction is not available');

    expect(signMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    expect(forgetMock).not.toHaveBeenCalled();
    expect(callbackMock).toHaveBeenCalledTimes(1);
    expect(callbackMock).toHaveBeenCalledWith(false);
  });

  test("releases the parent's activate flag when the action controller finishes", async () => {
    const wrapper = mountController(true);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    wrapper.findComponent(ActionControllerStub).vm.$emit('update:activate', false);
    await flushPromises();

    expect(wrapper.emitted('update:activate')?.at(-1)).toEqual([false]);
  });

  test('closing the note dialog by other means (not Cancel) keeps the review from starting', async () => {
    const wrapper = mountController(false);
    await wrapper.setProps({ activate: true });
    await flushPromises();

    wrapper.findComponent(AppModalStub).vm.$emit('update:show', false);
    await flushPromises();

    expect(wrapper.findComponent(ActionControllerStub).props('activate')).toBe(false);
    expect(submitMock).not.toHaveBeenCalled();
  });

  test.each([
    [true, 'Accept transaction', 'Accepting transaction 0.0.1@1.0'],
    [false, 'Reject transaction', 'Rejecting transaction 0.0.1@1.0'],
  ])('describes the action in progress (accepted=%s)', (accepted, title, text) => {
    const wrapper = mountController(accepted);
    const ac = wrapper.findComponent(ActionControllerStub);
    expect(ac.props('progressTitle')).toBe(title);
    expect(ac.props('progressText')).toBe(text);
  });

  test('describes the action in progress even before the transaction has loaded', () => {
    const wrapper = mountController(true, null);
    expect(wrapper.findComponent(ActionControllerStub).props('progressText')).toBe(
      'Accepting transaction ',
    );
  });
});
