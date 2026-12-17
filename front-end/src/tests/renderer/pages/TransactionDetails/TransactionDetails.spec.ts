// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { defineComponent, reactive } from 'vue';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';

import { type ITransactionFull, TransactionStatus } from '@shared/interfaces';
import TransactionDetails from '@renderer/pages/TransactionDetails/TransactionDetails.vue';
import { Transaction as SDKTransaction } from '@hiero-ledger/sdk';
import { ToastManager } from '@renderer/utils/ToastManager.ts';
import useWebsocketSubscription from '@renderer/composables/useWebsocketSubscription';
import { getTransaction } from '@renderer/services/transactionService';
import { getGroup } from '@renderer/services/transactionGroupsService';
import { getStatusFromCode, isLoggedInOrganization } from '@renderer/utils';

const toastManager = new ToastManager();

const { lookupMock, forgetMock, computeSignatureKeyMock, loggerErrorMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  forgetMock: vi.fn(),
  computeSignatureKeyMock: vi.fn().mockResolvedValue(null),
  loggerErrorMock: vi.fn(),
}));

// Pages from earlier tests must not react to the reactive stores below
enableAutoUnmount(afterEach);

const userStore = reactive({
  keyPairs: [] as unknown[],
  selectedOrganization: {
    userId: 1,
    serverUrl: 'https://org.example.com',
    admin: false,
  },
});

const contactsStore = {
  contacts: [] as unknown[],
  getContact: () => undefined,
};

// Reactive so a test can change the store while the page is mounted
const notificationsStore = reactive({
  currentOrganizationNotifications: [] as unknown[],
  markAsReadIds: vi.fn().mockResolvedValue(undefined),
});

const routerMock = {
  back: vi.fn(),
  push: vi.fn(),
  previousTab: undefined as string | undefined,
};

const routeMock = { params: { id: '101' }, query: {} as Record<string, string> };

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

const hashCheckMock = vi.hoisted(() => vi.fn());
vi.mock('@renderer/services/reviewerReviewService', async importOriginal => ({
  ...(await importOriginal<object>()),
  checkReviewHashConsistency: hashCheckMock,
}));

// The signature check itself is covered in the shared spec. Here a record verifies exactly when the
// transaction's hash is the "good" one, so tests choose the outcome with the hash they give it.
const GOOD_HASH = '0xgood';
const verifySignatureMock = vi.hoisted(() => vi.fn());
vi.mock('@renderer/utils/reviewerReviewVerification', async importOriginal => ({
  ...(await importOriginal<object>()),
  verifyReviewSignature: verifySignatureMock,
}));
const resetReviewVerification = () => {
  hashCheckMock.mockReset().mockResolvedValue('consistent');
  verifySignatureMock
    .mockReset()
    .mockImplementation((_id, hash) => (hash === GOOD_HASH ? 'verified' : 'invalid'));
};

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
  getOrganizationUserId: vi.fn((org: { userId?: number } | null) => org?.userId ?? null),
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

// Someone else still has to review, so the viewer isn't the one with something to do
const pendingOtherReviewer = [
  {
    id: 1,
    name: null,
    description: null,
    threshold: 1,
    members: [
      { userId: 2, userKey: null, accepted: null, signature: null, note: null, actionedAt: null },
    ],
  },
];

const baseTransaction: Partial<ITransactionFull> = {
  id: 101,
  transactionHash: GOOD_HASH,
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
    resetReviewVerification();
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

  describe('reviewer rejection notifications', () => {
    const rejection = (id: number, entityId: number) => ({
      id,
      notification: { type: 'TRANSACTION_INDICATOR_REJECTED', entityId },
    });

    beforeEach(() => {
      notificationsStore.markAsReadIds.mockClear();
      notificationsStore.currentOrganizationNotifications = [];
    });

    test('marks this transaction\'s rejection notifications read when it is opened', async () => {
      notificationsStore.currentOrganizationNotifications = [
        rejection(7, 101),
        rejection(8, 999),
        { id: 9, notification: { type: 'TRANSACTION_INDICATOR_REVIEW', entityId: 101 } },
      ];

      await mountTransactionDetails(
        makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW }),
      );

      expect(notificationsStore.markAsReadIds).toHaveBeenCalledWith([7]);
      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalledWith(expect.arrayContaining([8]));
      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalledWith(expect.arrayContaining([9]));
    });

    test('leaves the rejection unread when the transaction fails to load', async () => {
      notificationsStore.currentOrganizationNotifications = [rejection(7, 101)];
      lookupMock.mockRejectedValue(new Error('network blip'));

      mount(TransactionDetails, {
        global: {
          provide: { [ToastManager.injectKey]: toastManager },
          stubs: { TransactionDetailsHeader: true, AppLoader: true },
        },
      });
      await flushPromises();

      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalled();
    });

    test('leaves the rejection unread when the transaction cannot be deserialized', async () => {
      notificationsStore.currentOrganizationNotifications = [rejection(7, 101)];
      vi.mocked(SDKTransaction.fromBytes).mockImplementationOnce(() => {
        throw new Error('bad bytes');
      });

      await mountTransactionDetails(
        makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW }),
      );

      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalled();
    });

    test('does not clear another organization\'s rejection after an organization switch', async () => {
      notificationsStore.currentOrganizationNotifications = [];
      await mountTransactionDetails(
        makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW }),
      );
      notificationsStore.markAsReadIds.mockClear();

      // The store flips to the new organization's notifications before the page unmounts
      userStore.selectedOrganization = {
        ...userStore.selectedOrganization,
        serverUrl: 'https://other.example.com',
      };
      notificationsStore.currentOrganizationNotifications = [rejection(7, 101)];
      await flushPromises();

      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalled();
      userStore.selectedOrganization.serverUrl = 'https://org.example.com';
    });

    test('keeps a load that finishes after an organization switch tied to its own organization', async () => {
      let finishLoad!: (tx: ITransactionFull) => void;
      lookupMock.mockReturnValue(new Promise<ITransactionFull>(resolve => (finishLoad = resolve)));
      mount(TransactionDetails, {
        global: {
          provide: { [ToastManager.injectKey]: toastManager },
          stubs: { TransactionDetailsHeader: true, AppLoader: true },
        },
      });

      // The selection moves to another organization while the lookup is still pending
      userStore.selectedOrganization = {
        ...userStore.selectedOrganization,
        serverUrl: 'https://other.example.com',
      };
      notificationsStore.currentOrganizationNotifications = [rejection(7, 101)];
      finishLoad(makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW }));
      await flushPromises();

      expect(lookupMock).toHaveBeenCalledWith(101, 'https://org.example.com');
      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalled();
      userStore.selectedOrganization.serverUrl = 'https://org.example.com';
    });

    test('does not call markAsReadIds when there is no rejection for this transaction', async () => {
      notificationsStore.currentOrganizationNotifications = [rejection(8, 999)];

      await mountTransactionDetails(
        makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW }),
      );

      expect(notificationsStore.markAsReadIds).not.toHaveBeenCalled();
    });
  });

  test('shows no banner when there is no rejection and the transaction is not pending review', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.WAITING_FOR_SIGNATURES, reviewerLists: [] }),
    );

    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  test.each(['In Progress', 'Ready for Execution'])(
    'shows the awaiting-review warning when opened from %s',
    async tab => {
      routerMock.previousTab = tab;
      const wrapper = await mountTransactionDetails(
        makeOrgTransaction({
          status: TransactionStatus.READY_FOR_REVIEW,
          reviewerLists: pendingOtherReviewer,
        }),
      );
      expect(wrapper.find('[data-testid="alert-pending-review"]').exists()).toBe(true);
    },
  );

  test('shows the warning from Ready for Review once the reviewer has acted', async () => {
    routerMock.previousTab = 'Ready for Review';
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: [
          {
            id: 1,
            name: null,
            description: null,
            threshold: 2,
            members: [
              {
                userId: 1,
                userKey: null,
                accepted: true,
                signature: 'aa',
                note: null,
                actionedAt: null,
              },
              {
                userId: 2,
                userKey: null,
                accepted: null,
                signature: null,
                note: null,
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );
    expect(wrapper.find('[data-testid="alert-pending-review"]').exists()).toBe(true);
  });

  test('does not show the awaiting-review warning from other tabs', async () => {
    routerMock.previousTab = 'History';
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW, reviewerLists: [] }),
    );
    expect(wrapper.find('[data-testid="alert-pending-review"]').exists()).toBe(false);
  });

  test('does not show the awaiting-review warning to a reviewer who still has a pending review', async () => {
    routerMock.previousTab = 'Ready to Sign';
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
                accepted: null,
                signature: null,
                note: null,
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );
    expect(wrapper.find('[data-testid="alert-pending-review"]').exists()).toBe(false);
  });

  test('shows the awaiting-review warning when pending review with no rejections', async () => {
    routerMock.previousTab = 'Ready to Sign';
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: pendingOtherReviewer,
      }),
    );

    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.classes()).toContain('alert-warning');
    expect(alert.text()).toContain('This transaction is awaiting review');
  });

  test('hides the awaiting-review warning when opened from other tabs or with no tab', async () => {
    for (const tab of ['History', undefined]) {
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
    expect(alert.text()).toContain('This transaction was rejected');

    const text = alert.find('p.text-small');
    expect(text.classes()).toContain('text-bold');

    const items = alert.findAll('li');
    expect(items).toHaveLength(1);
    expect(items[0].text()).toBe('User 1: bad idea');

    // Only the rejection banner renders, not a separate pending-review warning.
    expect(wrapper.findAll('[role="alert"]')).toHaveLength(1);
  });

  test('does not show the rejection banner for a rejection that fails verification', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        // A hash the signature doesn't match, so the rejection fails verification
        transactionHash: '0xbad',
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
                signature: 'aa',
                note: 'x',
                actionedAt: null,
              },
            ],
          },
        ],
      }),
    );

    expect(wrapper.text()).not.toContain('This transaction was rejected');
  });

  test('shows the resolved-style rejection banner, naming the reviewer, when fully resolved', async () => {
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
    expect(alert.text()).toContain('This transaction was rejected');

    const text = alert.find('p.text-small');
    expect(text.classes()).not.toContain('text-bold');

    // Still named, but with no note to show after the name
    expect(alert.findAll('li').map(li => li.text())).toEqual(['User 1']);
  });

  test('lists each rejection by name, with a note only when there is one, across reviewer lists', async () => {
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
    expect(items).toEqual(['User 1: first note', 'User 2', 'User 3: second note']);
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

describe('TransactionDetails.vue reviewer section and banners', () => {
  const lists = (accepted: boolean | null) => [
    {
      id: 1,
      name: 'Treasury',
      description: null,
      threshold: 1,
      members: [
        {
          userId: 2,
          userKey: null,
          accepted,
          signature: accepted === null ? null : 'aa',
          note: accepted === false ? 'nope' : null,
          actionedAt: null,
        },
      ],
    },
  ];

  beforeEach(() => {
    lookupMock.mockReset();
    resetReviewVerification();
    routerMock.previousTab = 'Ready to Sign';
  });

  test('renders the reviewer section only when the transaction has reviewer lists', async () => {
    const withLists = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: lists(null),
      }),
    );
    expect(withLists.find('[data-testid="section-reviewers"]').exists()).toBe(true);

    const without = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.READY_FOR_REVIEW, reviewerLists: [] }),
    );
    expect(without.find('[data-testid="section-reviewers"]').exists()).toBe(false);
  });

  test.each([
    ['awaiting-review', 'alert-pending-review', null],
    ['rejection', 'alert-review-rejection', false],
  ])('clicking the %s banner scrolls to the reviewer section', async (_name, testId, accepted) => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: lists(accepted),
      }),
    );
    await wrapper.find(`[data-testid="${testId}"]`).trigger('click');
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth' });

    scrollIntoView.mockClear();
    await wrapper.find(`[data-testid="${testId}"]`).trigger('keydown.enter');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  describe('review hash consistency', () => {
    const reviewed = () =>
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: lists(null),
      });

    test('shows no warning when the hash is consistent', async () => {
      const wrapper = await mountTransactionDetails(reviewed());
      expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
      expect(
        wrapper.findComponent({ name: 'TransactionDetailsHeader' }).props('reviewBlocked'),
      ).toBe(false);
    });

    test('shows a warning and blocks reviewing when the hash does not match', async () => {
      hashCheckMock.mockResolvedValue('mismatch');
      const wrapper = await mountTransactionDetails(reviewed());

      expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').text()).toContain(
        'inconsistent',
      );
      expect(
        wrapper.findComponent({ name: 'TransactionDetailsHeader' }).props('reviewBlocked'),
      ).toBe(true);
    });

    test('shows nothing when there was nothing to compare', async () => {
      hashCheckMock.mockResolvedValue('unchecked');
      const wrapper = await mountTransactionDetails(reviewed());
      expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
    });

    test('treats a failed check as nothing to compare rather than a mismatch', async () => {
      hashCheckMock.mockRejectedValue(new Error('bad bytes'));
      const wrapper = await mountTransactionDetails(reviewed());
      expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
    });

    test('clicking the warning scrolls to the reviewer section', async () => {
      const scrollIntoView = vi.fn();
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
      hashCheckMock.mockResolvedValue('mismatch');
      const wrapper = await mountTransactionDetails(
        makeOrgTransaction({
          status: TransactionStatus.WAITING_FOR_SIGNATURES,
          reviewerLists: lists(true),
        }),
      );

      await wrapper.find('[data-testid="alert-review-hash-mismatch"]').trigger('click');
      await flushPromises();

      expect(wrapper.find('[data-testid="reviewer-list-1"]').exists()).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth' });
    });

    test('a slower, older check does not overwrite a newer result', async () => {
      let resolveFirst: (status: string) => void = () => undefined;
      hashCheckMock.mockImplementationOnce(
        () => new Promise<string>(resolve => (resolveFirst = resolve)),
      );
      const wrapper = await mountTransactionDetails(reviewed());

      // A second load supersedes the first, still-pending check
      lookupMock.mockResolvedValue(reviewed());
      const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
        payload?: unknown,
      ) => Promise<void>;
      await onAction(undefined);
      await flushPromises();
      expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);

      // The old check finally reports a mismatch; it must be ignored
      resolveFirst('mismatch');
      await flushPromises();
      expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
    });
  });
});

describe('TransactionDetails.vue blocks review until the hash check has finished', () => {
  beforeEach(() => {
    lookupMock.mockReset();
    computeSignatureKeyMock.mockReset().mockResolvedValue(null);
    resetReviewVerification();
    toastManager.reset();
    routerMock.previousTab = undefined;
  });

  const reviewBlocked = (wrapper: Awaited<ReturnType<typeof mountTransactionDetails>>) =>
    wrapper.findComponent({ name: 'TransactionDetailsHeader' }).props('reviewBlocked');

  test('review is blocked while the check is running, then allowed once it is consistent', async () => {
    let finish: (status: string) => void = () => undefined;
    hashCheckMock.mockImplementation(() => new Promise<string>(resolve => (finish = resolve)));
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: pendingOtherReviewer,
      }),
    );
    expect(reviewBlocked(wrapper)).toBe(true);

    finish('consistent');
    await flushPromises();
    expect(reviewBlocked(wrapper)).toBe(false);
  });

  test('review stays blocked, with the alert, when the check finds a mismatch', async () => {
    hashCheckMock.mockResolvedValue('mismatch');
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: pendingOtherReviewer,
      }),
    );
    expect(reviewBlocked(wrapper)).toBe(true);
    expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(true);
  });

  test('a transaction with nothing to check is not left blocked', async () => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction({ reviewerLists: [] }));
    expect(reviewBlocked(wrapper)).toBe(false);
  });

  test('a refetch keeps the last result while it re-checks, so the buttons do not flicker', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: pendingOtherReviewer,
      }),
    );
    expect(reviewBlocked(wrapper)).toBe(false);

    hashCheckMock.mockImplementation(() => new Promise(() => undefined));
    lookupMock.mockResolvedValue(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: pendingOtherReviewer,
      }),
    );
    const onAction = vi.mocked(useWebsocketSubscription).mock.calls.at(-1)![1] as (
      payload?: unknown,
    ) => Promise<void>;
    await onAction();
    await flushPromises();

    expect(reviewBlocked(wrapper)).toBe(false);
  });
});

describe('TransactionDetails.vue status badges, description and older data', () => {
  beforeEach(() => {
    lookupMock.mockReset();
    computeSignatureKeyMock.mockReset().mockResolvedValue(null);
    resetReviewVerification();
    toastManager.reset();
    routerMock.previousTab = undefined;
    vi.mocked(isLoggedInOrganization).mockReturnValue(true);
    vi.mocked(getStatusFromCode).mockReturnValue(null);
  });

  const failedBadge = (wrapper: Awaited<ReturnType<typeof mountTransactionDetails>>) =>
    wrapper.find('.badge.bg-danger');
  const manualBadge = (wrapper: Awaited<ReturnType<typeof mountTransactionDetails>>) =>
    wrapper.find('.badge.bg-info');

  test('shows the description of an organization transaction, trimmed', async () => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction({ description: '  pay vendors ' }));
    expect(wrapper.find('[data-testid="p-description-field"]').text()).toBe('pay vendors');
  });

  test('shows no description section for a blank description', async () => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction({ description: '   ' }));
    expect(wrapper.find('[data-testid="p-description-field"]').exists()).toBe(false);
  });

  test('shows a failed transaction with its status name when the code is known', async () => {
    vi.mocked(getStatusFromCode).mockReturnValue('INSUFFICIENT_PAYER_BALANCE');
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.FAILED, statusCode: 10 }),
    );
    expect(failedBadge(wrapper).text()).toBe('INSUFFICIENT_PAYER_BALANCE');
  });

  test('shows a failed transaction as plain FAILED when the code is unknown', async () => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction({ status: TransactionStatus.FAILED }));
    expect(failedBadge(wrapper).text()).toBe('FAILED');
  });

  test.each([
    TransactionStatus.NEW,
    TransactionStatus.WAITING_FOR_SIGNATURES,
    TransactionStatus.WAITING_FOR_EXECUTION,
    TransactionStatus.READY_FOR_REVIEW,
  ])('flags a manual transaction as Manual while it is in progress (%s)', async status => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction({ status, isManual: true }));
    expect(manualBadge(wrapper).text()).toBe('Manual');
  });

  test.each([
    ['not manual', TransactionStatus.WAITING_FOR_SIGNATURES, false],
    ['already executed', TransactionStatus.EXECUTED, true],
    ['canceled', TransactionStatus.CANCELED, true],
  ])('does not flag a transaction as Manual when it is %s', async (_n, status, isManual) => {
    const wrapper = await mountTransactionDetails(makeOrgTransaction({ status, isManual }));
    expect(manualBadge(wrapper).exists()).toBe(false);
  });

  test('a failed manual transaction shows as failed, not manual', async () => {
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({ status: TransactionStatus.FAILED, isManual: true }),
    );
    expect(failedBadge(wrapper).exists()).toBe(true);
    expect(manualBadge(wrapper).exists()).toBe(false);
  });

  test('copes with a server that sends no reviewer lists: no reviewer section, no review banners', async () => {
    routerMock.previousTab = 'Ready to Sign';
    const wrapper = await mountTransactionDetails(
      makeOrgTransaction({
        status: TransactionStatus.READY_FOR_REVIEW,
        reviewerLists: undefined,
      }),
    );
    expect(wrapper.find('[data-testid="section-reviewers"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="alert-review-rejection"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="alert-pending-review"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="alert-review-hash-mismatch"]').exists()).toBe(false);
  });

  test('a transaction opened from the local database has no reviewers and shows no review banners', async () => {
    vi.mocked(isLoggedInOrganization).mockReturnValue(false);
    vi.mocked(getTransaction).mockResolvedValue({
      id: 'local-1',
      body: '0102',
      description: 'local only',
      transaction_id: '0.0.1@1.0',
    } as never);

    const wrapper = mount(TransactionDetails, {
      global: {
        provide: { [ToastManager.injectKey]: toastManager },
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

    expect(wrapper.find('[data-testid="p-description-field"]').text()).toBe('local only');
    expect(wrapper.find('[data-testid="section-reviewers"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="alert-review-rejection"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="alert-pending-review"]').exists()).toBe(false);
    expect(lookupMock).not.toHaveBeenCalled();
  });
});
