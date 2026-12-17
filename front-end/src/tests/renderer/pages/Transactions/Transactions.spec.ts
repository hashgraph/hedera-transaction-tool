// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import Transactions from '@renderer/pages/Transactions/Transactions.vue';

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routerReplace: vi.fn(),
  importTransactionFile: vi.fn(),
  fetchBySdkId: vi.fn(),
  forget: vi.fn(),
  importSignatures: vi.fn(),
  userStore: {
    selectedOrganization: null as any,
  },
  notificationsStore: {
    notifications: {} as Record<string, any[]>,
  },
}));

vi.mock('@shared/constants', async () => {
  const actual = await vi.importActual('@shared/constants');
  return { ...actual, FEATURE_REVIEWER_ENABLED: true };
});

vi.mock('vue-router', () => ({
  useRouter: vi.fn(() => ({
    currentRoute: {
      value: {
        query: {
          tab: 'Drafts',
        },
      },
    },
    push: mocks.routerPush,
    replace: mocks.routerReplace,
  })),
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: vi.fn(() => mocks.userStore),
}));

vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({
    network: 'testnet',
  })),
}));

vi.mock('@renderer/stores/storeNotifications', () => ({
  default: vi.fn(() => mocks.notificationsStore),
}));

vi.mock('@renderer/composables/useSetDynamicLayout', () => ({
  default: vi.fn(),
  LOGGED_IN_LAYOUT: 'LOGGED_IN_LAYOUT',
}));

vi.mock('@renderer/composables/useLoader', () => ({
  default: vi.fn(() => async (callback: () => Promise<void>) => callback()),
}));

vi.mock('@renderer/services/organization/transactionNode.ts', () => ({
  getTransactionNodes: vi.fn(async () => []),
}));

vi.mock('@renderer/services/transactionFileService.ts', () => ({
  importTransactionFile: mocks.importTransactionFile,
}));

vi.mock('@renderer/services/organization', () => ({
  importSignatures: mocks.importSignatures,
}));

vi.mock('@hiero-ledger/sdk', async () => {
  const actual = await vi.importActual<typeof import('@hiero-ledger/sdk')>('@hiero-ledger/sdk');
  return {
    ...actual,
    Transaction: {
      fromBytes: vi.fn(() => ({ transactionId: { toString: () => '0.0.2@1700000000.000000000' } })),
    },
    SignatureMap: { _fromTransaction: vi.fn(() => ({})) },
  };
});

vi.mock('@renderer/caches/backend/BackendTransactionCache.ts', () => {
  class BackendTransactionCache {
    static inject = vi.fn(() => ({
      lookup: vi.fn(),
    }));

    lookup = vi.fn();
    fetchBySdkId = mocks.fetchBySdkId;
    forget = mocks.forget;
  }

  return {
    BackendTransactionCache,
  };
});

vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: {
    inject: vi.fn(() => ({
      error: vi.fn(),
      success: vi.fn(),
    })),
  },
}));

vi.mock('@renderer/utils', () => ({
  assertIsLoggedInOrganization: vi.fn(),
  createLogger: vi.fn(() => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  })),
  hexToUint8Array: vi.fn(() => new Uint8Array()),
  isLoggedInOrganization: vi.fn((organization: unknown) => organization !== null),
  isOrganizationActive: vi.fn((organization: unknown) => organization !== null),
}));

describe('Transactions.vue', () => {
  beforeEach(() => {
    mocks.routerPush.mockReset();
    mocks.routerReplace.mockReset();
    mocks.importTransactionFile.mockResolvedValue({
      kind: 'tx2', fileName: 'transactions.tx2', fileContent: { network: 'testnet', items: [] },
    });
    mocks.fetchBySdkId.mockReset();
    mocks.forget.mockReset();
    mocks.importSignatures.mockReset().mockResolvedValue([]);
    mocks.userStore.selectedOrganization = null;
    mocks.notificationsStore.notifications = {};
  });

  function mountTransactions() {
    return mount(Transactions, {
      global: {
        mocks: {
          $router: {
            push: mocks.routerPush,
          },
        },
        stubs: {
          AppButton: {
            template: '<button><slot /></button>',
          },
          AppDropDown: {
            props: ['items'],
            template:
              '<div data-testid="button-more-dropdown-sm"><button v-for="item in items" :key="item.value" :data-testid="`dropdown-item-${item.value}`" @click="$emit(\'select\', item.value)">{{ item.label }}</button></div>',
          },
          AppTabs: {
            props: ['items'],
            template:
              '<div data-testid="tabs"><span v-for="item in items" :key="item.title">{{ item.title }}<b v-if="item.notifications" :data-testid="`badge-${item.title}`">{{ item.notifications }}</b></span></div>',
          },
          Drafts: {
            template: '<div data-testid="drafts-tab" />',
          },
          ExportTransactionsModal: {
            template: '<div />',
          },
          History: {
            template: '<div />',
          },
          SignTransactionFileModal: {
            template: '<div data-testid="sign-transaction-file-modal" />',
          },
          TransactionImportModal: {
            template: '<div />',
          },
          TransactionNodeTable: {
            template: '<div />',
          },
          TransactionSelectionModal: {
            template: '<div data-testid="transaction-selection-modal" />',
          },
        },
      },
    });
  }

  test('shows personal transaction tabs and Create New dropdown options', () => {
    const wrapper = mountTransactions();

    expect(wrapper.find('[data-testid="tabs"]').text()).toContain('Drafts');
    expect(wrapper.find('[data-testid="tabs"]').text()).toContain('History');
    expect(wrapper.find('[data-testid="span-single-transaction"]').text()).toBe('Transaction');
    expect(wrapper.find('[data-testid="span-group-transaction"]').text()).toBe(
      'Transaction Group',
    );
  });

  test('counts review notifications on the Ready for Review tab only', () => {
    mocks.userStore.selectedOrganization = { serverUrl: 'https://org.example' };
    const review = (network: string) => ({
      notification: { type: 'TRANSACTION_INDICATOR_REVIEW', additionalData: { network } },
    });
    mocks.notificationsStore.notifications = {
      'https://org.example': [review('testnet'), review('testnet'), review('mainnet')],
    };

    const wrapper = mountTransactions();

    expect(wrapper.get('[data-testid="badge-Ready for Review"]').text()).toBe('2');
    expect(wrapper.find('[data-testid="badge-Ready to Sign"]').exists()).toBe(false);
  });

  describe('tab notification badges', () => {
    const ORG_URL = 'https://org.example';
    const BADGED_TABS = ['Ready for Review', 'Ready to Sign', 'Ready for Execution', 'History'];

    const indicator = (type: string, network = 'testnet') => ({
      notification: { type, additionalData: { network } },
    });

    // Which indicator types feed which tab (the History tab groups all terminal states)
    const tabIndicators: [string, string[]][] = [
      ['Ready for Review', ['TRANSACTION_INDICATOR_REVIEW']],
      ['Ready to Sign', ['TRANSACTION_INDICATOR_SIGN']],
      ['Ready for Execution', ['TRANSACTION_INDICATOR_EXECUTABLE']],
      [
        'History',
        [
          'TRANSACTION_INDICATOR_EXECUTED',
          'TRANSACTION_INDICATOR_EXPIRED',
          'TRANSACTION_INDICATOR_ARCHIVED',
          'TRANSACTION_INDICATOR_CANCELLED',
          'TRANSACTION_INDICATOR_FAILED',
        ],
      ],
    ];

    const badgeFor = (wrapper: ReturnType<typeof mountTransactions>, tab: string) => {
      const badge = wrapper.find(`[data-testid="badge-${tab}"]`);
      return badge.exists() ? badge.text() : null;
    };

    test.each(tabIndicators)('%s tab counts only its own indicator types', (tab, types) => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      // One of every indicator type, so anything that leaks into the wrong tab shows up
      const everyType = tabIndicators.flatMap(([, t]) => t);
      mocks.notificationsStore.notifications = {
        [ORG_URL]: everyType.map(type => indicator(type)),
      };

      const wrapper = mountTransactions();

      expect(badgeFor(wrapper, tab)).toBe(String(types.length));
      for (const other of BADGED_TABS.filter(t => t !== tab)) {
        const expected = tabIndicators.find(([t]) => t === other)![1].length;
        expect(badgeFor(wrapper, other)).toBe(String(expected));
      }
    });

    const rejection = (extra: Record<string, unknown> = {}, network = 'testnet') => ({
      notification: {
        type: 'TRANSACTION_INDICATOR_REJECTED',
        additionalData: { network, ...extra },
      },
    });

    test('a rejection with a pending review badges Ready for Review only', () => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        [ORG_URL]: [rejection({ reviewPending: true }), rejection({ reviewPending: true })],
      };

      const wrapper = mountTransactions();

      expect(badgeFor(wrapper, 'Ready for Review')).toBe('2');
      expect(badgeFor(wrapper, 'In Progress')).toBeNull();
    });

    test('a rejection without a pending review badges In Progress only', () => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        [ORG_URL]: [rejection(), rejection({ reviewPending: false }), rejection({}, 'mainnet')],
      };

      const wrapper = mountTransactions();

      expect(badgeFor(wrapper, 'In Progress')).toBe('2');
      expect(badgeFor(wrapper, 'Ready for Review')).toBeNull();
      for (const other of ['Drafts', 'Ready to Sign', 'Ready for Execution', 'History']) {
        expect(badgeFor(wrapper, other)).toBeNull();
      }
    });

    test('a pending-review rejection adds to the review indicators on Ready for Review', () => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        [ORG_URL]: [indicator('TRANSACTION_INDICATOR_REVIEW'), rejection({ reviewPending: true })],
      };

      expect(badgeFor(mountTransactions(), 'Ready for Review')).toBe('2');
    });

    test('Drafts and In Progress show no badge without a rejection', () => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        [ORG_URL]: tabIndicators.flatMap(([, types]) => types.map(type => indicator(type))),
      };

      const wrapper = mountTransactions();

      expect(badgeFor(wrapper, 'Drafts')).toBeNull();
      expect(badgeFor(wrapper, 'In Progress')).toBeNull();
    });

    test.each(tabIndicators)('%s tab ignores indicators from other networks', (tab, types) => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        [ORG_URL]: [indicator(types[0], 'mainnet'), indicator(types[0], 'previewnet')],
      };

      const wrapper = mountTransactions();

      expect(badgeFor(wrapper, tab)).toBeNull();
    });

    test('ignores non-indicator notification types', () => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        [ORG_URL]: [
          indicator('TRANSACTION_WAITING_FOR_SIGNATURES'),
          indicator('TRANSACTION_READY_FOR_EXECUTION'),
          indicator('TRANSACTION_CANCELLED'),
        ],
      };

      const wrapper = mountTransactions();

      for (const tab of BADGED_TABS) {
        expect(badgeFor(wrapper, tab)).toBeNull();
      }
    });

    test("does not count another organization's notifications", () => {
      mocks.userStore.selectedOrganization = { serverUrl: ORG_URL };
      mocks.notificationsStore.notifications = {
        'https://other.example': [indicator('TRANSACTION_INDICATOR_SIGN')],
      };

      const wrapper = mountTransactions();

      expect(badgeFor(wrapper, 'Ready to Sign')).toBeNull();
    });
  });

  test('opens transaction selection modal from the Create New menu', async () => {
    const wrapper = mountTransactions();

    await wrapper.find('[data-testid="span-single-transaction"]').trigger('click');

    expect(wrapper.find('[data-testid="transaction-selection-modal"]').exists()).toBe(true);
  });

  test('routes Transaction Group menu item to create-transaction-group', async () => {
    const wrapper = mountTransactions();

    await wrapper.find('[data-testid="span-group-transaction"]').trigger('click');

    expect(mocks.routerPush).toHaveBeenCalledWith('create-transaction-group');
  });

  test('opens sign transaction file modal after selecting a transaction file', async () => {
    const wrapper = mountTransactions();

    await wrapper.find('[data-testid="dropdown-item-signTransactionFile"]').trigger('click');

    expect(mocks.importTransactionFile).toHaveBeenCalledWith(true);
    expect(wrapper.find('[data-testid="sign-transaction-file-modal"]').exists()).toBe(true);
  });

  test('shows organization transaction tabs and import signatures action in organization mode', () => {
    mocks.userStore.selectedOrganization = {
      serverUrl: 'https://org.example.com',
    };

    const wrapper = mountTransactions();
    const tabsText = wrapper.find('[data-testid="tabs"]').text();

    expect(tabsText).toContain('Ready for Review');
    expect(tabsText).toContain('Ready to Sign');
    expect(tabsText).toContain('In Progress');
    expect(tabsText).toContain('Ready for Execution');
    expect(tabsText).toContain('History');
    expect(wrapper.find('[data-testid="dropdown-item-importSignaturesFromFile"]').exists()).toBe(
      true,
    );
  });

  describe('V2 signature file import', () => {
    const SDK_ID = '0.0.2@1700000000.000000000';
    const importFile = () =>
      mocks.importTransactionFile.mockResolvedValue({
        kind: 'tx2',
        fileName: 'transactions.tx2',
        fileContent: { network: 'testnet', items: [{ transactionBytes: '' }] },
      });

    test('resolves the file transaction through fetchBySdkId and forgets it by database id', async () => {
      mocks.userStore.selectedOrganization = { serverUrl: 'https://org.example.com' };
      importFile();
      mocks.fetchBySdkId.mockResolvedValue({ id: 42, transactionId: SDK_ID });

      const wrapper = mountTransactions();
      await wrapper.find('[data-testid="dropdown-item-importSignaturesFromFile"]').trigger('click');
      await flushPromises();

      expect(mocks.fetchBySdkId).toHaveBeenCalledWith(SDK_ID, 'https://org.example.com');
      expect(mocks.importSignatures).toHaveBeenCalledWith(
        mocks.userStore.selectedOrganization,
        [expect.objectContaining({ id: 42 })],
      );
      expect(mocks.forget).toHaveBeenCalledWith(42, 'https://org.example.com');
    });

    test('does not import when the transaction is unknown to the backend', async () => {
      mocks.userStore.selectedOrganization = { serverUrl: 'https://org.example.com' };
      importFile();
      mocks.fetchBySdkId.mockRejectedValue(new Error('404'));

      const wrapper = mountTransactions();
      await wrapper.find('[data-testid="dropdown-item-importSignaturesFromFile"]').trigger('click');
      await flushPromises();

      expect(mocks.importSignatures).not.toHaveBeenCalled();
      expect(mocks.forget).not.toHaveBeenCalled();
    });
  });
});
