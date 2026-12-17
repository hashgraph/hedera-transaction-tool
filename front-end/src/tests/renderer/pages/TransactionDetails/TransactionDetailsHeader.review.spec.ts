// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';

import { TransactionStatus } from '@shared/interfaces';
import TransactionDetailsHeader from '@renderer/pages/TransactionDetails/components/TransactionDetailsHeader.vue';
import { ToastManager } from '@renderer/utils/ToastManager.ts';
import { usersPublicRequiredToSign } from '@renderer/utils';

const userStore = vi.hoisted(() => ({
  personal: { id: 'user-id', isLoggedIn: true },
  selectedOrganization: { userId: 7, serverUrl: 'https://org', userKeys: [] },
  keyPairs: [{ public_key: 'pk1' }] as { public_key: string }[],
}));

vi.mock('@shared/constants', async importOriginal => ({
  ...(await importOriginal<object>()),
  FEATURE_REVIEWER_ENABLED: true,
}));
const routerMock = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn() }));
const nextStore = vi.hoisted(() => ({
  contextStack: [] as string[],
  hasNext: false,
  currentCollection: null as unknown[] | null,
  currentIndex: -1,
  routeToNext: vi.fn(),
  routeUp: vi.fn(),
}));

vi.mock('vue-router', () => ({ useRouter: () => routerMock }));
vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({ mirrorNodeBaseURL: '' })),
}));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => ({ contacts: [{ user: { id: 1 }, userKeys: [{ id: 77 }] }] })),
}));
vi.mock('@renderer/stores/storeNextTransactionV2.ts', () => ({
  default: vi.fn(() => nextStore),
}));
const claimMock = vi.hoisted(() => ({ getStoredClaim: vi.fn() }));
vi.mock('@renderer/services/claimService', () => claimMock);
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
        SplitSignButtonDropdown: SplitButtonStub,
        BreadCrumb: true,
        ReviewTransactionController: true,
        CreatorSignatureConfirmModal: true,
      },
    },
  });

// Renders what the real split button does for the header: a submit button with the action's
// label, which the header's form handler reads.
const SplitButtonStub = defineComponent({
  name: 'SplitSignButtonDropdown',
  props: {
    actionText: String,
    actionNextText: String,
    actionDescription: String,
    actionNextDescription: String,
    claimKey: String,
    mainButtonTestId: String,
    disabled: Boolean,
    loading: Boolean,
    loadingText: String,
  },
  template:
    '<button type="submit" :data-testid="mainButtonTestId" :data-action="actionText" :disabled="disabled">{{ actionText }}</button>',
});

// Accept is a submit button: the header reads which one was used from the form's submitter
const clickAccept = async (wrapper: ReturnType<typeof mountHeader>) => {
  const button = wrapper.find('[data-testid="button-accept-review"]').element;
  wrapper.find('form').element.dispatchEvent(
    new SubmitEvent('submit', {
      submitter: button as HTMLElement,
      bubbles: true,
      cancelable: true,
    }),
  );
  await flushPromises();
};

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
    expect(
      wrapper.find('[data-testid="button-accept-review"]').attributes('disabled'),
    ).toBeDefined();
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

  test('gives Accept its own remembered choice, apart from Sign', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const accept = wrapper.findAllComponents({ name: 'SplitSignButtonDropdown' })[0];
    expect(accept.props('actionText')).toBe('Accept');
    expect(accept.props('actionNextText')).toBe('Accept & Next');
    expect(accept.props('claimKey')).toBe('go_next_after_review');
  });

  test.each([
    ['button-accept-review', true],
    ['button-reject-review', false],
  ])('clicking %s starts the review controller with accepted=%s', async (testId, accepted) => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
    expect(controller.props('activate')).toBe(false);

    if (testId === 'button-accept-review') {
      await clickAccept(wrapper);
    } else {
      await wrapper.find(`[data-testid="${testId}"]`).trigger('click');
    }

    expect(controller.props('activate')).toBe(true);
    expect(controller.props('accepted')).toBe(accepted);
  });

  test('lets the review controller release the flag once it is done, so a review can start again', async () => {
    const wrapper = mountHeader([member(7, 1, null)]);
    await flushPromises();
    const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });

    await clickAccept(wrapper);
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

  describe('Sign while a review is pending', () => {
    const SIGN_STUB = '[data-action="Sign"]';

    test('hides Sign for someone who can sign but still has a review to do', async () => {
      vi.mocked(usersPublicRequiredToSign).mockResolvedValueOnce(['pk1']);
      const wrapper = mountHeader([member(7, 1, null)]);
      await flushPromises();

      expect(wrapper.find('[data-testid="button-accept-review"]').exists()).toBe(true);
      expect(wrapper.find(SIGN_STUB).exists()).toBe(false);
    });

    test('shows Sign, beside the disabled review buttons, when none of the needed keys are available', async () => {
      userStore.keyPairs = [];
      vi.mocked(usersPublicRequiredToSign).mockResolvedValueOnce(['pk1']);
      const wrapper = mountHeader([member(7, 1, null)]);
      await flushPromises();

      expect(
        wrapper.find('[data-testid="button-accept-review"]').attributes('disabled'),
      ).toBeDefined();
      expect(wrapper.find(SIGN_STUB).exists()).toBe(true);
    });

    test('shows Sign when the review data is inconsistent', async () => {
      vi.mocked(usersPublicRequiredToSign).mockResolvedValueOnce(['pk1']);
      const wrapper = mountHeader([member(7, 1, null)], TransactionStatus.READY_FOR_REVIEW, true);
      await flushPromises();

      expect(wrapper.find(SIGN_STUB).exists()).toBe(true);
    });

    test('hides Sign again once the review can be acted on', async () => {
      vi.mocked(usersPublicRequiredToSign).mockResolvedValueOnce(['pk1']);
      const wrapper = mountHeader([member(7, 1, null)], TransactionStatus.READY_FOR_REVIEW, true);
      await flushPromises();
      expect(wrapper.find(SIGN_STUB).exists()).toBe(true);

      await wrapper.setProps({ reviewBlocked: false });
      expect(wrapper.find(SIGN_STUB).exists()).toBe(false);
    });

    test('shows Sign once they have no review left to do', async () => {
      vi.mocked(usersPublicRequiredToSign).mockResolvedValueOnce(['pk1']);
      const wrapper = mountHeader([member(7, 1, true)]);
      await flushPromises();

      expect(wrapper.find('[data-testid="button-accept-review"]').exists()).toBe(false);
      expect(wrapper.find(SIGN_STUB).exists()).toBe(true);
    });
  });

  describe('after a review', () => {
    beforeEach(() => {
      routerMock.back.mockReset();
      routerMock.push.mockReset();
      nextStore.routeToNext.mockReset().mockResolvedValue(undefined);
      nextStore.routeUp.mockReset().mockResolvedValue(undefined);
      nextStore.hasNext = false;
      nextStore.currentCollection = null;
      nextStore.currentIndex = -1;
      claimMock.getStoredClaim.mockReset().mockResolvedValue(undefined);
    });

    const finishReview = async (reviewed: boolean) => {
      const wrapper = mountHeader([member(7, 1, null)]);
      await flushPromises();
      const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
      await (controller.props('callback') as (r: boolean) => Promise<void>)(reviewed);
      return wrapper;
    };

    // The Accept dropdown persists its choice as a claim, which the header reads on review
    const chooseNext = (goToNext: boolean) =>
      claimMock.getStoredClaim.mockResolvedValue(goToNext.toString());

    describe('Accept & Next (the default)', () => {
      test('moves on to the next transaction in the list', async () => {
        nextStore.hasNext = true;
        nextStore.currentCollection = [1, 2];
        nextStore.currentIndex = 0;

        await finishReview(true);

        expect(nextStore.routeToNext).toHaveBeenCalledTimes(1);
        expect(nextStore.routeUp).not.toHaveBeenCalled();
      });

      test('goes back up to the list after the last transaction', async () => {
        nextStore.hasNext = false;
        nextStore.currentCollection = [1, 2];
        nextStore.currentIndex = 1;

        await finishReview(true);

        expect(nextStore.routeUp).toHaveBeenCalledTimes(1);
        expect(nextStore.routeToNext).not.toHaveBeenCalled();
      });

      test('goes back one step when there is no list context to unwind', async () => {
        await finishReview(true);

        expect(routerMock.back).toHaveBeenCalledTimes(1);
        expect(nextStore.routeUp).not.toHaveBeenCalled();
        expect(nextStore.routeToNext).not.toHaveBeenCalled();
      });

      test('does not refresh the page it is leaving', async () => {
        nextStore.hasNext = true;
        nextStore.currentCollection = [1, 2];
        nextStore.currentIndex = 0;

        const wrapper = await finishReview(true);
        expect(wrapper.props('onAction')).not.toHaveBeenCalled();
      });
    });

    describe('plain Accept', () => {
      test('stays on the transaction and refreshes it, for Accept and Reject alike', async () => {
        nextStore.hasNext = true;
        nextStore.currentCollection = [1, 2];
        nextStore.currentIndex = 0;

        const wrapper = mountHeader([member(7, 1, null)]);
        await flushPromises();
        chooseNext(false);
        const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
        await (controller.props('callback') as (r: boolean) => Promise<void>)(true);

        expect(wrapper.props('onAction')).toHaveBeenCalledTimes(1);
        expect(nextStore.routeToNext).not.toHaveBeenCalled();
        expect(nextStore.routeUp).not.toHaveBeenCalled();
        expect(routerMock.back).not.toHaveBeenCalled();
      });
    });

    test('Reject follows the Accept choice: back to Accept & Next moves on again', async () => {
      nextStore.hasNext = true;
      nextStore.currentCollection = [1, 2];
      nextStore.currentIndex = 0;

      const wrapper = mountHeader([member(7, 1, null)]);
      await flushPromises();
      chooseNext(true);
      await wrapper.find('[data-testid="button-reject-review"]').trigger('click');
      const controller = wrapper.findComponent({ name: 'ReviewTransactionController' });
      await (controller.props('callback') as (r: boolean) => Promise<void>)(true);

      expect(nextStore.routeToNext).toHaveBeenCalledTimes(1);
    });

    test('stays on the page and refreshes when the review did not go through', async () => {
      nextStore.currentCollection = [1, 2];
      nextStore.currentIndex = 0;

      const wrapper = await finishReview(false);

      expect(wrapper.props('onAction')).toHaveBeenCalledTimes(1);
      expect(nextStore.routeUp).not.toHaveBeenCalled();
      expect(routerMock.back).not.toHaveBeenCalled();
    });

    test('does not refresh the page it is leaving after a successful review', async () => {
      const wrapper = await finishReview(true);
      expect(wrapper.props('onAction')).not.toHaveBeenCalled();
    });
  });
});
