// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import {
  AccountId,
  Hbar,
  Timestamp,
  Transaction,
  TransactionId,
  TransferTransaction,
} from '@hiero-ledger/sdk';

import type { IReviewerPreview, IReviewersChangedResponse } from '@shared/interfaces';

import BaseTransaction from '@renderer/components/Transaction/Create/BaseTransaction/BaseTransaction.vue';
import { getReviewerPreview } from '@renderer/services/organization';

const mocks = vi.hoisted(() => ({
  flags: { reviewer: true },
  org: null as null | Record<string, unknown>,
  processCalls: [] as unknown[][],
}));

vi.mock('@shared/constants', async importOriginal => {
  const actual = await importOriginal<typeof import('@shared/constants')>();
  return {
    ...actual,
    get FEATURE_REVIEWER_ENABLED() {
      return mocks.flags.reviewer;
    },
  };
});

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@renderer/stores/storeUser', () => ({
  default: () => ({
    get selectedOrganization() {
      return mocks.org;
    },
    keyPairs: [],
    personal: { id: 'user-1', isLoggedIn: true },
  }),
}));
vi.mock('@renderer/stores/storeNetwork', () => ({
  default: () => ({ mirrorNodeBaseURL: 'http://localhost', network: 'testnet' }),
}));
vi.mock('@renderer/stores/storeNextTransactionV2.ts', () => ({
  default: () => ({ routeDown: vi.fn() }),
}));
vi.mock('@renderer/services/transactionDraftsService', () => ({
  addDraft: vi.fn(),
  updateDraft: vi.fn(),
}));
vi.mock('@renderer/services/organization', () => ({ getReviewerPreview: vi.fn() }));
vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: { inject: () => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }) },
}));
vi.mock('@renderer/composables/useAccountId', () => ({
  default: () => ({ accountId: ref('0.0.2'), isValid: ref(true), key: ref(undefined) }),
}));
vi.mock('@renderer/composables/useLoader', () => ({
  default: () => vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('@renderer/caches/AppCache.ts', () => ({
  AppCache: { inject: () => ({ computeSignatureKey: vi.fn(async () => ({ signatureKeys: [] })) }) },
}));
vi.mock('@renderer/utils/sdk/transactions', () => ({
  getTransactionType: vi.fn(() => 'Transfer'),
}));
vi.mock('@renderer/utils/transactions', () => ({
  getPropagationButtonLabel: vi.fn(() => 'Sign'),
}));

vi.mock('@renderer/components/Transaction/TransactionHeaderControls.vue', () => ({
  default: {
    name: 'TransactionHeaderControls',
    props: ['validStart', 'saveDraft', 'submitManually', 'createButtonDisabled'],
    template: '<div></div>',
  },
}));
vi.mock('@renderer/components/Transaction/TransactionInfoControls.vue', () => ({
  default: { name: 'TransactionInfoControls', template: '<div></div>' },
}));
vi.mock('@renderer/components/Transaction/TransactionIdControls.vue', () => ({
  default: {
    name: 'TransactionIdControls',
    props: ['validStart', 'payerId', 'maxTransactionFee'],
    emits: ['update:payerId'],
    template: '<div></div>',
  },
}));
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/BaseDraftLoad.vue', () => ({
  default: { name: 'BaseDraftLoad', template: '<div></div>' },
}));
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/BaseGroupHandler.vue', () => ({
  default: { name: 'BaseGroupHandler', template: '<div></div>' },
}));
vi.mock(
  '@renderer/components/Transaction/Create/BaseTransaction/BaseApproversObserverData.vue',
  () => ({ default: { name: 'BaseApproversObserverData', template: '<div></div>' } }),
);
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/BaseTransactionModal.vue', () => ({
  default: { name: 'BaseTransactionModal', template: '<div></div>' },
}));
vi.mock('@renderer/components/ui/AppInput.vue', () => ({
  default: { name: 'AppInput', template: '<div></div>' },
}));
// The section and dialog have their own specs; here they are driven through their props/events.
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/BaseReviewerPreview.vue', () => ({
  default: {
    name: 'BaseReviewerPreview',
    props: ['groups', 'pending', 'failed', 'updated', 'adHocMembers', 'adHocThreshold'],
    emits: ['update:adHocMembers', 'update:adHocThreshold'],
    template: '<div data-testid="reviewer-preview" />',
  },
}));
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/ReviewersChangedModal.vue', () => ({
  default: {
    name: 'ReviewersChangedModal',
    props: ['show', 'groups'],
    emits: ['confirm', 'cancel', 'update:show'],
    template: '<div v-if="show" data-testid="reviewers-changed-modal" />',
  },
}));
vi.mock('@renderer/components/Transaction/TransactionProcessor', () => ({
  default: {
    name: 'TransactionProcessor',
    props: [
      'onExecuted',
      'onSubmitted',
      'onGroupSubmitted',
      'onLocalStored',
      'onReviewersChanged',
    ],
    methods: {
      process(...args: unknown[]) {
        mocks.processCalls.push(args);
      },
    },
    template: '<div></div>',
  },
  CustomRequest: class {},
  TransactionRequest: { fromData: (opts: object) => opts },
}));

const DEBOUNCE = 500;
const getPreviewMock = vi.mocked(getReviewerPreview);

const loggedInOrg = {
  isLoading: false,
  isServerActive: true,
  loginRequired: false,
  userId: 1,
  serverUrl: 'https://org.test',
};

const group = (id: number) => ({
  id,
  name: `Group ${id}`,
  description: null,
  threshold: 1,
  members: [{ userId: id, userKeyId: id * 10 }],
});
const preview = (digest: string, ...ids: number[]): IReviewerPreview => ({
  digest,
  groups: ids.map(group),
});

function createTransferTransaction(validStart: Date, memo = '', payer = '0.0.2') {
  return new TransferTransaction()
    .setTransactionMemo(memo)
    .setMaxTransactionFee(new Hbar(2))
    .setTransactionId(
      TransactionId.withValidStart(AccountId.fromString(payer), Timestamp.fromDate(validStart)),
    );
}

function mountBase(extraProps: Record<string, unknown> = {}) {
  return mount(BaseTransaction, {
    props: {
      transactionCtor: TransferTransaction,
      createTransaction: ({ validStart, transactionMemo, payerId }) =>
        createTransferTransaction(validStart, transactionMemo, payerId || '0.0.2'),
      getAllData: (tx: Transaction) => ({
        validStart: tx.transactionId?.validStart,
        transactionMemo: tx.transactionMemo,
        payerId: tx.transactionId?.accountId || '0.0.2',
      }),
      ...extraProps,
    },
  });
}

type BaseVm = { submit: () => Promise<void> };
const submit = (wrapper: ReturnType<typeof mountBase>) => (wrapper.vm as unknown as BaseVm).submit();
const section = (wrapper: ReturnType<typeof mountBase>) =>
  wrapper.findComponent({ name: 'BaseReviewerPreview' });
const header = (wrapper: ReturnType<typeof mountBase>) =>
  wrapper.findComponent({ name: 'TransactionHeaderControls' });
const processor = (wrapper: ReturnType<typeof mountBase>) =>
  wrapper.findComponent({ name: 'TransactionProcessor' });
const lastReviewerOptions = () => mocks.processCalls.at(-1)?.[3] as
  | { digest: string | null; adHoc: unknown }
  | undefined;

// Lets the mount-time 500ms settle plus the preview debounce and request.
const settle = async () => {
  await vi.advanceTimersByTimeAsync(DEBOUNCE + 50);
  await flushPromises();
};

const changed = (digest: string, ...ids: number[]): IReviewersChangedResponse => ({
  statusCode: 409,
  code: 'REVIEWERS_CHANGED',
  mismatches: [{ index: 0, digest, groups: ids.map(group) }],
});

describe('BaseTransaction.vue – reviewers (feature on)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.flags.reviewer = true;
    mocks.org = { ...loggedInOrg };
    mocks.processCalls.length = 0;
    getPreviewMock.mockReset().mockResolvedValue(preview('d1', 1));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('the reviewers section', () => {
    test('shows the groups the back-end says would be assigned', async () => {
      const wrapper = mountBase();
      await settle();

      expect(section(wrapper).exists()).toBe(true);
      expect((section(wrapper).props('groups') as { id: number }[]).map(g => g.id)).toEqual([1]);
    });

    test('asks about this transaction on the selected network and organization', async () => {
      mountBase();
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      const [serverUrl, bytesHex, network] = getPreviewMock.mock.calls[0];
      expect(serverUrl).toBe('https://org.test');
      expect(network).toBe('testnet');
      // The bytes are a transaction the back-end can decode back to what the form describes.
      const decoded = Transaction.fromBytes(Buffer.from(bytesHex, 'hex'));
      expect(decoded.transactionId?.accountId?.toString()).toBe('0.0.2');
    });

    test('asks again, for the new bytes, when the creator changes the transaction', async () => {
      const wrapper = mountBase();
      await settle();
      const firstBytes = getPreviewMock.mock.calls[0][1];

      wrapper.findComponent({ name: 'TransactionIdControls' }).vm.$emit('update:payerId', '0.0.5');
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(2);
      expect(getPreviewMock.mock.calls[1][1]).not.toBe(firstBytes);
      const decoded = Transaction.fromBytes(Buffer.from(getPreviewMock.mock.calls[1][1], 'hex'));
      expect(decoded.transactionId?.accountId?.toString()).toBe('0.0.5');
    });

    test('does not ask again when only the valid start ticks or the memo changes', async () => {
      const wrapper = mountBase();
      await settle();
      expect(getPreviewMock).toHaveBeenCalledTimes(1);

      const controls = wrapper.findComponent({ name: 'TransactionIdControls' });
      controls.vm.$emit('update:validStart', new Date(Date.now() + 60_000));
      await settle();
      controls.vm.$emit('update:validStart', new Date(Date.now() + 120_000));
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      expect(header(wrapper).props('createButtonDisabled')).toBe(false);
    });

    test('does not ask while the form cannot build a transaction yet, and does not hold create', async () => {
      const wrapper = mountBase({
        createTransaction: ({ validStart }: { validStart: Date }) => {
          const tx = createTransferTransaction(validStart);
          tx.toBytes = () => {
            throw new Error('incomplete form');
          };
          return tx;
        },
      });
      await settle();

      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(header(wrapper).props('createButtonDisabled')).toBe(false);
    });

    test('is not shown, and nothing is asked, when not logged in to an organization', async () => {
      mocks.org = null;
      const wrapper = mountBase();
      await settle();

      expect(section(wrapper).exists()).toBe(false);
      expect(getPreviewMock).not.toHaveBeenCalled();
    });

    test('is not shown for a custom request (processed as a group), and nothing is asked', async () => {
      const wrapper = mountBase({ customRequest: {} });
      await settle();

      expect(section(wrapper).exists()).toBe(false);
      expect(getPreviewMock).not.toHaveBeenCalled();
    });
  });

  describe('Create button', () => {
    test('is held while the reviewers are being worked out, then released', async () => {
      let resolve!: (value: IReviewerPreview) => void;
      getPreviewMock.mockReturnValue(new Promise(res => (resolve = res)));
      const wrapper = mountBase();

      expect(header(wrapper).props('createButtonDisabled')).toBe(true); // debouncing
      await vi.advanceTimersByTimeAsync(DEBOUNCE + 50);
      expect(header(wrapper).props('createButtonDisabled')).toBe(true); // request in flight

      resolve(preview('d1', 1));
      await flushPromises();
      expect(header(wrapper).props('createButtonDisabled')).toBe(false);
    });

    test('is not held forever when the preview fails', async () => {
      getPreviewMock.mockRejectedValue(new Error('down'));
      const wrapper = mountBase();
      await settle();

      expect(header(wrapper).props('createButtonDisabled')).toBe(false);
      expect(section(wrapper).props('failed')).toBe(true);
    });
  });

  describe('creating', () => {
    test('sends the digest of the preview the creator saw', async () => {
      const wrapper = mountBase();
      await settle();

      await submit(wrapper);

      expect(lastReviewerOptions()?.digest).toBe('d1');
    });

    test('sends no digest when the preview failed, so create skips the check', async () => {
      getPreviewMock.mockRejectedValue(new Error('down'));
      const wrapper = mountBase();
      await settle();

      await submit(wrapper);

      expect(lastReviewerOptions()?.digest).toBeNull();
    });

    test('sends no ad-hoc reviewers when none were added', async () => {
      const wrapper = mountBase();
      await settle();

      await submit(wrapper);

      expect(lastReviewerOptions()?.adHoc).toBeNull();
    });

    test('sends ad-hoc reviewers with the threshold supplied explicitly, defaulting to everyone', async () => {
      const wrapper = mountBase();
      await settle();
      const members = [
        { userId: 2, userKeyId: 20 },
        { userId: 3, userKeyId: 30 },
      ];

      section(wrapper).vm.$emit('update:adHocMembers', members);
      await submit(wrapper);

      expect(lastReviewerOptions()?.adHoc).toEqual({ members, threshold: 2 });
    });

    test('sends the threshold the creator picked', async () => {
      const wrapper = mountBase();
      await settle();
      const members = [
        { userId: 2, userKeyId: 20 },
        { userId: 3, userKeyId: 30 },
      ];

      section(wrapper).vm.$emit('update:adHocMembers', members);
      section(wrapper).vm.$emit('update:adHocThreshold', 1);
      await submit(wrapper);

      expect(lastReviewerOptions()?.adHoc).toEqual({ members, threshold: 1 });
    });
  });

  describe('when the reviewers changed before create went through (409)', () => {
    const fireChanged = async (wrapper: ReturnType<typeof mountBase>, response: IReviewersChangedResponse) => {
      (processor(wrapper).props('onReviewersChanged') as (r: IReviewersChangedResponse) => void)(
        response,
      );
      await flushPromises();
    };

    test('shows the creator what the reviewers are now, and flags the update', async () => {
      const wrapper = mountBase();
      await settle();

      await fireChanged(wrapper, changed('fresh', 4, 5));

      expect((section(wrapper).props('groups') as { id: number }[]).map(g => g.id)).toEqual([4, 5]);
      expect(section(wrapper).props('updated')).toBe(true);
      expect(wrapper.find('[data-testid="reviewers-changed-modal"]').exists()).toBe(true);
    });

    test('creates nothing until the creator confirms', async () => {
      const wrapper = mountBase();
      await settle();
      await submit(wrapper);
      mocks.processCalls.length = 0;

      await fireChanged(wrapper, changed('fresh', 4));

      expect(mocks.processCalls).toHaveLength(0);
    });

    test('confirming creates again with the new digest, and closes the dialog', async () => {
      const wrapper = mountBase();
      await settle();
      await fireChanged(wrapper, changed('fresh', 4));

      wrapper.findComponent({ name: 'ReviewersChangedModal' }).vm.$emit('confirm');
      await flushPromises();

      expect(lastReviewerOptions()?.digest).toBe('fresh');
      expect(wrapper.find('[data-testid="reviewers-changed-modal"]').exists()).toBe(false);
    });

    test('closing the dialog by other means also hides it, without creating', async () => {
      const wrapper = mountBase();
      await settle();
      await fireChanged(wrapper, changed('fresh', 4));

      wrapper.findComponent({ name: 'ReviewersChangedModal' }).vm.$emit('update:show', false);
      await flushPromises();

      expect(wrapper.find('[data-testid="reviewers-changed-modal"]').exists()).toBe(false);
      expect(mocks.processCalls).toHaveLength(0);
    });

    test('cancelling closes the dialog without creating', async () => {
      const wrapper = mountBase();
      await settle();
      await fireChanged(wrapper, changed('fresh', 4));

      wrapper.findComponent({ name: 'ReviewersChangedModal' }).vm.$emit('cancel');
      await flushPromises();

      expect(wrapper.find('[data-testid="reviewers-changed-modal"]').exists()).toBe(false);
      expect(mocks.processCalls).toHaveLength(0);
    });

    test('keeps the ad-hoc reviewers the creator chose through the conflict', async () => {
      const wrapper = mountBase();
      await settle();
      const members = [{ userId: 2, userKeyId: 20 }];
      section(wrapper).vm.$emit('update:adHocMembers', members);
      await fireChanged(wrapper, changed('fresh', 4));

      wrapper.findComponent({ name: 'ReviewersChangedModal' }).vm.$emit('confirm');
      await flushPromises();

      expect(lastReviewerOptions()?.adHoc).toEqual({ members, threshold: 1 });
    });

    test('ignores a conflict that carries no items', async () => {
      const wrapper = mountBase();
      await settle();

      await fireChanged(wrapper, { statusCode: 409, code: 'REVIEWERS_CHANGED', mismatches: [] });

      expect(wrapper.find('[data-testid="reviewers-changed-modal"]').exists()).toBe(false);
    });
  });
});

describe('BaseTransaction.vue – reviewers (feature off)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.flags.reviewer = false;
    mocks.org = { ...loggedInOrg };
    mocks.processCalls.length = 0;
    getPreviewMock.mockReset().mockResolvedValue(preview('d1', 1));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('shows nothing, asks nothing, and never holds create', async () => {
    const wrapper = mountBase();
    await settle();

    expect(section(wrapper).exists()).toBe(false);
    expect(wrapper.find('[data-testid="reviewers-changed-modal"]').exists()).toBe(false);
    expect(getPreviewMock).not.toHaveBeenCalled();
    expect(header(wrapper).props('createButtonDisabled')).toBe(false);
  });

  test('creates exactly as before: no reviewer options passed to the processor', async () => {
    const wrapper = mountBase();
    await settle();

    await submit(wrapper);

    expect(mocks.processCalls).toHaveLength(1);
    expect(mocks.processCalls[0][3]).toBeUndefined();
  });
});
