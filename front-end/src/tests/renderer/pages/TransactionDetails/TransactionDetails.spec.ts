// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defineComponent } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';

import { type ITransactionFull, TransactionStatus } from '@shared/interfaces';
import TransactionDetails from '@renderer/pages/TransactionDetails/TransactionDetails.vue';
import { ToastManager } from '@renderer/utils/ToastManager.ts';
import useWebsocketSubscription from '@renderer/composables/useWebsocketSubscription';
import { getTransaction } from '@renderer/services/transactionService';
import { getGroup } from '@renderer/services/transactionGroupsService';
import { isLoggedInOrganization } from '@renderer/utils';

const toastManager = new ToastManager();

const { lookupMock, forgetMock, computeSignatureKeyMock, loggerErrorMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  forgetMock: vi.fn(),
  computeSignatureKeyMock: vi.fn().mockResolvedValue(null),
  loggerErrorMock: vi.fn(),
}));

const userStore = {
  selectedOrganization: {
    userId: 1,
    serverUrl: 'https://org.example.com',
    admin: false,
  },
};

const contactsStore = {
  contacts: [] as unknown[],
};

const notificationsStore = {
  currentOrganizationNotifications: [] as unknown[],
  markAsReadIds: vi.fn().mockResolvedValue(undefined),
};

const routerMock = {
  currentRoute: {
    value: {
      params: {
        id: '101',
      },
    },
  },
  back: vi.fn(),
  push: vi.fn(),
  previousTab: undefined as string | undefined,
};

const routeMock = { query: {} as Record<string, string> };

vi.mock('@hiero-ledger/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@hiero-ledger/sdk')>();
  class Transaction {
    static fromBytes = vi.fn(() => new Transaction());
    _signerPublicKeys: unknown[] = [];
    transactionValidDuration = 0;
    transactionMemo = '';
    transactionId = { toString: () => 'tx-id' };
  }
  return { ...actual, Transaction };
});

vi.mock('vue-router', () => ({
  useRouter: vi.fn(() => routerMock),
  useRoute: vi.fn(() => routeMock),
  onBeforeRouteLeave: vi.fn(),
}));

vi.mock('@renderer/utils/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    error: loggerErrorMock,
    info: vi.fn(),
    log: vi.fn(),
    warn: vi.fn(),
  }),
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: vi.fn(() => userStore),
}));

vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({
    network: 'testnet',
    mirrorNodeBaseURL: 'https://mirror.example.com',
  })),
}));

vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => contactsStore),
}));

vi.mock('@renderer/stores/storeNotifications.ts', () => ({
  default: vi.fn(() => notificationsStore),
}));

vi.mock('@renderer/composables/useSetDynamicLayout', () => ({
  default: vi.fn(),
  LOGGED_IN_LAYOUT: 'LOGGED_IN_LAYOUT',
}));

vi.mock('@renderer/composables/useWebsocketSubscription', () => ({
  default: vi.fn(),
}));

vi.mock('@shared/constants', async importOriginal => {
  const actual = await importOriginal<typeof import('@shared/constants')>();
  return { ...actual, FEATURE_REVIEWER_ENABLED: true };
});

vi.mock('@renderer/caches/AppCache.ts', () => ({
  AppCache: {
    inject: () => ({
      backendTransaction: { lookup: lookupMock, forget: forgetMock },
      computeSignatureKey: computeSignatureKeyMock,
    }),
  },
}));

vi.mock('@renderer/services/organization', () => ({
  getTransactionGroupById: vi.fn(),
}));

vi.mock('@renderer/services/transactionService', () => ({
  getTransaction: vi.fn(),
}));

vi.mock('@renderer/services/transactionGroupsService', () => ({
  getGroup: vi.fn(),
}));

vi.mock('@renderer/utils/sdk/transactions', () => ({
  getTransactionPayerId: vi.fn(() => null),
  getTransactionType: vi.fn(() => 'CRYPTO_TRANSFER'),
  getTransactionValidStart: vi.fn(() => new Date()),
}));

vi.mock('@renderer/utils', () => ({
  getAccountIdWithChecksum: vi.fn((id: string) => id),
  getAccountNicknameFromId: vi.fn(async () => null),
  getCreatorSignatureStatus: vi.fn(() => 'verified'),
  getErrorMessage: vi.fn((error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  ),
  getStatusFromCode: vi.fn(() => null),
  getUInt8ArrayFromBytesString: vi.fn(() => new Uint8Array([1, 2])),
  hexToUint8Array: vi.fn(() => new Uint8Array([1, 2])),
  isLoggedInOrganization: vi.fn(() => true),
  openTransactionInHashscan: vi.fn(),
}));

vi.mock('@renderer/components/Transaction/Details/txTypeComponentMapping', () => ({
  default: {
    CRYPTO_TRANSFER: defineComponent({ template: '<div data-testid="tx-specific-stub" />' }),
  },
}));

const baseTransaction: Partial<ITransactionFull> = {
  id: 101,
  name: 'tx',
  description: '',
  transactionId: '0.0.101@123456.0001',
  type: 'CRYPTO_TRANSFER' as never,
  status: TransactionStatus.WAITING_FOR_SIGNATURES,
  statusCode: undefined,
  transactionBytes: '0102',
  creatorKeyId: 77,
  creatorEmail: 'creator@example.com',
  createdAt: new Date().toISOString(),
  validStart: new Date().toISOString(),
  mirrorNetwork: 'testnet',
  isManual: false,
  signers: [],
  observers: [],
  reviewerLists: [],
};

const makeOrgTransaction = (overrides: Partial<ITransactionFull> = {}): ITransactionFull =>
  ({
    ...baseTransaction,
    ...overrides,
  }) as ITransactionFull;

const mountTransactionDetails = async (orgTransaction: ITransactionFull) => {
  lookupMock.mockResolvedValue(orgTransaction);

  const wrapper = mount(TransactionDetails, {
    global: {
      provide: {
        [ToastManager.injectKey]: toastManager,
      },
      stubs: {
        TransactionDetailsHeader: true,
        TransactionDetailsStatusStepper: true,
        SignatureStatus: true,
        UsersGroup: true,
        ExpiringBadge: true,
        AppLoader: true,
        DateTimeString: true,
        TransactionId: true,
      },
    },
  });

  await flushPromises();

  return wrapper;
};

describe('TransactionDetails.vue review warnings', () => {
  beforeEach(() => {
    lookupMock.mockReset();
    forgetMock.mockReset();
    computeSignatureKeyMock.mockReset().mockResolvedValue(null);
    toastManager.reset();
    routerMock.previousTab = undefined;
  });

  test('a status-update event for this transaction drops the cached entry and refetches', async () => {
    await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_EXECUTION }),
    );
    expect(lookupMock).toHaveBeenCalledTimes(1);

    lookupMock.mockResolvedValue(makeOrgTransaction({ status: TransactionStatus.EXECUTED }));
    const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
      payload?: unknown,
    ) => Promise<void>;
    await onAction([{ transactionIds: [101], groupIds: [], eventType: 'status_update' }]);
    await flushPromises();

    expect(forgetMock).toHaveBeenCalledWith(101, 'https://org.example.com');
    expect(lookupMock).toHaveBeenCalledTimes(2);
    expect(forgetMock.mock.invocationCallOrder[0]).toBeLessThan(
      lookupMock.mock.invocationCallOrder[1],
    );
  });

  test('an event for a different transaction does not touch the cache', async () => {
    await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_EXECUTION }),
    );
    const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
      payload?: unknown,
    ) => Promise<void>;

    await onAction([{ transactionIds: [999], groupIds: [], eventType: 'status_update' }]);
    await flushPromises();

    expect(forgetMock).not.toHaveBeenCalled();
    expect(lookupMock).toHaveBeenCalledTimes(1);
  });

  test('a failed refetch after a websocket event toasts the real id and does not redirect or reject', async () => {
    await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_EXECUTION }),
    );
    toastManager.reset();
    lookupMock.mockRejectedValue(new Error('network blip'));
    const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
      payload?: unknown,
    ) => Promise<void>;

    await expect(
      onAction([{ transactionIds: [101], groupIds: [], eventType: 'status_update' }]),
    ).resolves.toBeUndefined();
    await flushPromises();

    expect(
      toastManager.findEntry('Failed to load transaction 0.0.101@123456.0001', 'error'),
    ).not.toBeNull();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  test('a failed legacy (payload-less) refetch also toasts instead of rejecting', async () => {
    await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_EXECUTION }),
    );
    toastManager.reset();
    lookupMock.mockRejectedValue(new Error('network blip'));
    const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
      payload?: unknown,
    ) => Promise<void>;

    await expect(onAction()).resolves.toBeUndefined();
    await flushPromises();

    expect(
      toastManager.findEntry('Failed to load transaction 0.0.101@123456.0001', 'error'),
    ).not.toBeNull();
  });

  test('an event for a different transaction does not toast even if lookups would fail', async () => {
    await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_EXECUTION }),
    );
    toastManager.reset();
    lookupMock.mockRejectedValue(new Error('network blip'));
    const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
      payload?: unknown,
    ) => Promise<void>;

    await onAction([{ transactionIds: [999], groupIds: [], eventType: 'status_update' }]);
    await flushPromises();

    expect(
      toastManager.findEntry('Failed to load transaction 0.0.101@123456.0001', 'error'),
    ).toBeNull();
  });

  test('shows no banner when there is no rejection and the transaction is not pending review', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_SIGNATURES, reviewerLists: [] }),
    );

    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  test('shows the awaiting-review warning when pending review with no rejections', async () => {
    routerMock.previousTab = 'Ready to Sign';
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW, reviewerLists: [] }),
    );

    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.classes()).toContain('alert-warning');
    expect(alert.text()).toContain('This transaction is awaiting review');
  });

  test('hides the awaiting-review warning when not opened from the Ready to Sign tab', async () => {
    for (const tab of ['In Progress', 'Ready for Review', undefined]) {
      routerMock.previousTab = tab;
      const wrapper = await mountTransactionDetails(
        makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW, reviewerLists: [] }),
      );
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    }
  });

  test('shows the in-progress rejection banner with the note when pending review and rejected', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: [
          {
            id: 1,
            name: null,
            description: null,
            threshold: 1,
            members: [
              {
                userId: 1,
                userKey: null,
                accepted: false,
                signature: null,
                note: 'bad idea',
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );

    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.classes()).toContain('alert-danger');
    expect(alert.text()).toContain('This transaction was rejected by a reviewer');

    const text = alert.find('p.text-small');
    expect(text.classes()).toContain('text-bold');

    const items = alert.findAll('li');
    expect(items).toHaveLength(1);
    expect(items[0].text()).toBe('bad idea');

    // Only the rejection banner renders, not a separate pending-review warning.
    expect(wrapper.findAll('[role="alert"]')).toHaveLength(1);
  });

  test('shows the resolved-style rejection banner without a note when fully resolved', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.EXECUTED,
        reviewerLists: [
          {
            id: 1,
            name: null,
            description: null,
            threshold: 1,
            members: [
              {
                userId: 1,
                userKey: null,
                accepted: false,
                signature: null,
                note: null,
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );

    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.classes()).toContain('bg-danger-subtle');
    expect(alert.text()).toContain('A reviewer rejected this transaction');

    const text = alert.find('p.text-small');
    expect(text.classes()).not.toContain('text-bold');

    expect(alert.findAll('li')).toHaveLength(0);
  });

  test('only lists rejection notes that are non-empty, across multiple reviewer lists', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: [
          {
            id: 1,
            name: null,
            description: null,
            threshold: 1,
            members: [
              {
                userId: 1,
                userKey: null,
                accepted: false,
                signature: null,
                note: 'first note',
                actionedAt: null,
              },
              {
                userId: 2,
                userKey: null,
                accepted: false,
                signature: null,
                note: null,
                actionedAt: null,
              },
            ],
          },
          {
            id: 2,
            name: null,
            description: null,
            threshold: 1,
            members: [
              {
                userId: 3,
                userKey: null,
                accepted: false,
                signature: null,
                note: 'second note',
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );

    const alert = wrapper.find('[role="alert"]');
    const items = alert.findAll('li').map(li => li.text());
    expect(items).toEqual(['first note', 'second note']);
  });
});

describe('TransactionDetails.vue descriptions', () => {
  const groupItem = (description: string) =>
    ({ groupId: 5, group: { id: 5, description } }) as unknown as ITransactionFull['groupItem'];
  const txField = (w: Awaited<ReturnType<typeof mountTransactionDetails>>) =>
    w.find('[data-testid="p-description-field"]');
  const groupField = (w: Awaited<ReturnType<typeof mountTransactionDetails>>) =>
    w.find('[data-testid="p-group-description-field"]');

  beforeEach(() => {
    lookupMock.mockReset();
    computeSignatureKeyMock.mockReset().mockResolvedValue(null);
    toastManager.reset();
    routerMock.previousTab = undefined;
  });

  test('shows nothing when neither the transaction nor a group has a description', async () => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction());

    expect(txField(wrapper).exists()).toBe(false);
    expect(groupField(wrapper).exists()).toBe(false);
  });

  test('shows the transaction description for an organization transaction outside a group', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ description: 'Pay vendor' }),
    );

    expect(txField(wrapper).text()).toBe('Pay vendor');
    expect(groupField(wrapper).exists()).toBe(false);
  });

  test('shows only the group description when the transaction has none', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ groupItem: groupItem('Monthly payouts') }),
    );

    expect(groupField(wrapper).text()).toBe('Monthly payouts');
    expect(txField(wrapper).exists()).toBe(false);
  });

  test('shows the group description above the transaction description when both exist', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ description: 'Pay vendor', groupItem: groupItem('Monthly payouts') }),
    );

    expect(txField(wrapper).text()).toBe('Pay vendor');
    expect(groupField(wrapper).text()).toBe('Monthly payouts');
    const html = wrapper.html();
    expect(html.indexOf('p-group-description-field')).toBeLessThan(
      html.indexOf('p-description-field'),
    );
  });

  test('shows the descriptions for a local transaction in a group', async () => {
    vi.mocked(isLoggedInOrganization).mockReturnValue(false);
    vi.mocked(getTransaction).mockResolvedValue({
      id: 'local-1',
      body: '0102',
      description: 'Local tx',
      group_id: 3,
      transaction_id: '0.0.101@123456.0001',
      created_at: new Date().toISOString(),
    } as never);
    vi.mocked(getGroup).mockResolvedValue({ id: 3, description: 'Local group' } as never);

    try {
      const wrapper = await mountTransactionDetails(makeOrgTransaction());

      expect(txField(wrapper).text()).toBe('Local tx');
      expect(groupField(wrapper).text()).toBe('Local group');
    } finally {
      vi.mocked(isLoggedInOrganization).mockReturnValue(true);
    }
  });
});

describe('TransactionDetails.vue review warnings - flag gating', () => {
  beforeEach(() => {
    lookupMock.mockReset();
    computeSignatureKeyMock.mockReset().mockResolvedValue(null);
    toastManager.reset();
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock('@shared/constants');
  });

  test('hides the rejection banner when FEATURE_REVIEWER_ENABLED is off, even with a rejected reviewer', async () => {
    vi.doMock('@shared/constants', async importOriginal => {
      const actual = await importOriginal<typeof import('@shared/constants')>();
      return { ...actual, FEATURE_REVIEWER_ENABLED: false };
    });

    const { default: TransactionDetailsFlagOff } =
      await import('@renderer/pages/TransactionDetails/TransactionDetails.vue');

    lookupMock.mockResolvedValue(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: [
          {
            id: 1,
            name: null,
            description: null,
            threshold: 1,
            members: [
              {
                userId: 1,
                userKey: null,
                accepted: false,
                signature: null,
                note: 'bad idea',
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );

    const wrapper = mount(TransactionDetailsFlagOff, {
      global: {
        provide: {
          [ToastManager.injectKey]: toastManager,
        },
        stubs: {
          TransactionDetailsHeader: true,
          TransactionDetailsStatusStepper: true,
          SignatureStatus: true,
          UsersGroup: true,
          ExpiringBadge: true,
          AppLoader: true,
          DateTimeString: true,
          TransactionId: true,
        },
      },
    });

    await flushPromises();

    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });
});

describe('TransactionDetails.vue — fetch failure reporting and recovery', () => {
  const mountFailingDetails = async () => {
    const wrapper = mount(TransactionDetails, {
      global: {
        provide: {
          [ToastManager.injectKey]: toastManager,
        },
        stubs: {
          TransactionDetailsHeader: true,
          TransactionDetailsStatusStepper: true,
          SignatureStatus: true,
          UsersGroup: true,
          ExpiringBadge: true,
          AppLoader: true,
          DateTimeString: true,
          TransactionId: true,
        },
      },
    });

    await flushPromises();

    return wrapper;
  };

  beforeEach(() => {
    lookupMock.mockReset();
    computeSignatureKeyMock.mockReset().mockResolvedValue(null);
    toastManager.reset();
    routerMock.previousTab = undefined;
    routerMock.push.mockClear();
    routeMock.query = {};
    loggerErrorMock.mockClear();
  });

  test('shows the real transactionId carried from the list and logs both ids', async () => {
    routeMock.query = { txId: '0.0.101@123456.0001' };
    const cause = new Error('network blip');
    lookupMock.mockRejectedValue(cause);

    await mountFailingDetails();

    expect(
      toastManager.findEntry('Failed to load transaction 0.0.101@123456.0001', 'error'),
    ).not.toBeNull();
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Failed to load transaction',
      expect.objectContaining({ dbId: '101', sdkTransactionId: '0.0.101@123456.0001', cause }),
    );
  });

  test('shows a generic message (never the DB id) when no real transactionId is known, and logs the DB id', async () => {
    lookupMock.mockRejectedValue(new Error('network blip'));

    await mountFailingDetails();

    expect(
      toastManager.findEntry(
        'Failed to load transaction. Please contact your administrator.',
        'error',
      ),
    ).not.toBeNull();
    expect(toastManager.findEntry('101', 'error')).toBeNull();
    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Failed to load transaction',
      expect.objectContaining({ dbId: '101', sdkTransactionId: undefined }),
    );
  });

  test('logs both ids and toasts when computing the signature key fails, without redirecting', async () => {
    const cause = new Error('mirror node down');
    lookupMock.mockResolvedValue(makeOrgTransaction());
    computeSignatureKeyMock.mockRejectedValue(cause);

    await mountFailingDetails();

    expect(loggerErrorMock).toHaveBeenCalledWith(
      'Failed to compute signature key',
      expect.objectContaining({ dbId: '101', sdkTransactionId: '0.0.101@123456.0001', cause }),
    );
    expect(toastManager.findEntry('mirror node down', 'error')).not.toBeNull();
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  test('navigates back to the previous transactions tab after an initial load failure', async () => {
    routerMock.previousTab = 'Ready to Sign';
    lookupMock.mockRejectedValue(new Error('network blip'));

    await mountFailingDetails();

    expect(routerMock.push).toHaveBeenCalledWith({
      name: 'transactions',
      query: { tab: 'Ready to Sign' },
    });
  });

  test('navigates to the default transactions tab when there is no previous tab (e.g. a fresh session)', async () => {
    routerMock.previousTab = undefined;
    lookupMock.mockRejectedValue(new Error('network blip'));

    await mountFailingDetails();

    expect(routerMock.push).toHaveBeenCalledWith({
      name: 'transactions',
      query: { tab: undefined },
    });
  });
});
