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

import type { IReviewerPreview } from '@shared/interfaces';

import BaseTransaction from '@renderer/components/Transaction/Create/BaseTransaction/BaseTransaction.vue';
import { getReviewerPreview } from '@renderer/services/organization';

const mocks = vi.hoisted(() => ({
  flags: { reviewer: true },
  org: null as null | Record<string, unknown>,
  processCalls: [] as unknown[][],
  groupAddCalls: [] as unknown[][],
  fetchedAdHoc: undefined as { members: unknown[]; threshold?: number } | null | undefined,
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
vi.mock('@renderer/services/transactionDraftsService', async importOriginal => ({
  ...(await importOriginal<typeof import('@renderer/services/transactionDraftsService')>()),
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
  default: {
    name: 'BaseGroupHandler',
    emits: ['fetchedAdHocReviewers'],
    mounted(this: { $emit: (event: string, value: unknown) => void }) {
      if (mocks.fetchedAdHoc !== undefined) this.$emit('fetchedAdHocReviewers', mocks.fetchedAdHoc);
    },
    methods: {
      addGroupItem(...args: unknown[]) {
        mocks.groupAddCalls.push(args);
      },
      editGroupItem() {},
    },
    template: '<div></div>',
  },
}));
vi.mock(
  '@renderer/components/Transaction/Create/BaseTransaction/BaseObserverData.vue',
  () => ({ default: { name: 'BaseObserverData', template: '<div></div>' } }),
);
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/BaseTransactionModal.vue', () => ({
  default: { name: 'BaseTransactionModal', template: '<div></div>' },
}));
vi.mock('@renderer/components/ui/AppInput.vue', () => ({
  default: { name: 'AppInput', template: '<div></div>' },
}));
// The section has its own spec; here it is driven through its props/events.
vi.mock('@renderer/components/Transaction/Create/BaseTransaction/BaseReviewerPreview.vue', () => ({
  default: {
    name: 'BaseReviewerPreview',
    props: ['groups', 'pending', 'failed', 'adHocMembers', 'adHocThreshold', 'previewUnavailable'],
    emits: ['update:adHocMembers', 'update:adHocThreshold'],
    template: '<div data-testid="reviewer-preview" />',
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
const preview = (...ids: number[]): IReviewerPreview => ({ groups: ids.map(group) });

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
// process(request, observers, adHocReviewers)
const lastAdHoc = () => mocks.processCalls.at(-1)?.[2];

// Lets the mount-time 500ms settle plus the preview debounce and request.
const settle = async () => {
  await vi.advanceTimersByTimeAsync(DEBOUNCE + 50);
  await flushPromises();
};

describe('BaseTransaction.vue – reviewers (feature on)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.flags.reviewer = true;
    mocks.org = { ...loggedInOrg };
    mocks.processCalls.length = 0;
    mocks.groupAddCalls.length = 0;
    mocks.fetchedAdHoc = undefined;
    getPreviewMock.mockReset().mockResolvedValue(preview(1));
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

    test('does not ask while the form cannot build a transaction yet', async () => {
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

    test('is shown for a custom request with the preview marked unavailable, and nothing is asked', async () => {
      const wrapper = mountBase({ customRequest: {} });
      await settle();

      expect(section(wrapper).exists()).toBe(true);
      expect(wrapper.findComponent({ name: 'BaseReviewerPreview' }).props('previewUnavailable')).toBe(true);
      expect(getPreviewMock).not.toHaveBeenCalled();
    });

    test('is not marked unavailable for an ordinary create', async () => {
      const wrapper = mountBase();
      await settle();

      expect(wrapper.findComponent({ name: 'BaseReviewerPreview' }).props('previewUnavailable')).toBeFalsy();
    });
  });

  describe('groups', () => {
    const members = [{ userId: 2, userKeyId: 20 }];
    // addGroupItem(description, payerId, validStart, observers, adHocReviewers, isManual, path)
    const adHocOf = (call: unknown[]) => call[4];

    test('adding to a group carries the ad-hoc reviewers the creator chose', async () => {
      const wrapper = mountBase();
      await settle();
      section(wrapper).vm.$emit('update:adHocMembers', members);
      section(wrapper).vm.$emit('update:adHocThreshold', 1);
      await flushPromises();

      header(wrapper).vm.$emit('add-to-group');

      expect(mocks.groupAddCalls).toHaveLength(1);
      expect(adHocOf(mocks.groupAddCalls[0])).toEqual({ members, threshold: 1 });
    });

    test('adding to a group without ad-hoc reviewers carries none', async () => {
      const wrapper = mountBase();
      await settle();

      header(wrapper).vm.$emit('add-to-group');

      expect(adHocOf(mocks.groupAddCalls[0])).toBeNull();
    });

    test('carries no reviewers when the feature is off', async () => {
      mocks.flags.reviewer = false;
      const wrapper = mountBase();
      await settle();

      header(wrapper).vm.$emit('add-to-group');

      expect(adHocOf(mocks.groupAddCalls[0])).toBeNull();
    });

    test('editing a group item restores the ad-hoc reviewers it was saved with', async () => {
      mocks.fetchedAdHoc = { members, threshold: 1 };
      const wrapper = mountBase();
      await settle();

      expect(section(wrapper).props('adHocMembers')).toEqual(members);
      expect(section(wrapper).props('adHocThreshold')).toBe(1);
    });

    test('editing a group item with no saved reviewers leaves the picker empty', async () => {
      mocks.fetchedAdHoc = null;
      const wrapper = mountBase();
      await settle();

      expect(section(wrapper).props('adHocMembers')).toEqual([]);
      expect(section(wrapper).props('adHocThreshold')).toBeNull();
    });
  });

  describe('Create button', () => {
    test('is never held by the preview, even while it is loading', async () => {
      getPreviewMock.mockReturnValue(new Promise(() => {}));
      const wrapper = mountBase();

      expect(header(wrapper).props('createButtonDisabled')).toBe(false); // debouncing
      await vi.advanceTimersByTimeAsync(DEBOUNCE + 50);
      expect(header(wrapper).props('createButtonDisabled')).toBe(false); // request in flight
    });

    test('is not held when the preview fails', async () => {
      getPreviewMock.mockRejectedValue(new Error('down'));
      const wrapper = mountBase();
      await settle();

      expect(header(wrapper).props('createButtonDisabled')).toBe(false);
      expect(section(wrapper).props('failed')).toBe(true);
    });
  });

  describe('creating', () => {
    test('creates without waiting for the preview', async () => {
      getPreviewMock.mockReturnValue(new Promise(() => {}));
      const wrapper = mountBase();

      await submit(wrapper);

      expect(mocks.processCalls).toHaveLength(1);
    });

    test('creates when the preview failed', async () => {
      getPreviewMock.mockRejectedValue(new Error('down'));
      const wrapper = mountBase();
      await settle();

      await submit(wrapper);

      expect(mocks.processCalls).toHaveLength(1);
      expect(lastAdHoc()).toBeNull();
    });

    test('sends no ad-hoc reviewers when none were added', async () => {
      const wrapper = mountBase();
      await settle();

      await submit(wrapper);

      expect(lastAdHoc()).toBeNull();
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

      expect(lastAdHoc()).toEqual({ members, threshold: 2 });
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

      expect(lastAdHoc()).toEqual({ members, threshold: 1 });
    });
  });
});

describe('BaseTransaction.vue – reviewers (feature off)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.flags.reviewer = false;
    mocks.org = { ...loggedInOrg };
    mocks.processCalls.length = 0;
    getPreviewMock.mockReset().mockResolvedValue(preview(1));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('shows nothing and asks nothing', async () => {
    const wrapper = mountBase();
    await settle();

    expect(section(wrapper).exists()).toBe(false);
    expect(getPreviewMock).not.toHaveBeenCalled();
    expect(header(wrapper).props('createButtonDisabled')).toBe(false);
  });

  test('creates exactly as before: no reviewer options passed to the processor', async () => {
    const wrapper = mountBase();
    await settle();

    await submit(wrapper);

    expect(mocks.processCalls).toHaveLength(1);
    expect(mocks.processCalls[0][2]).toBeUndefined();
  });
});
