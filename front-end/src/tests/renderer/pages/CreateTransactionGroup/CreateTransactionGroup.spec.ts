// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { reactive } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';

import CreateTransactionGroup from '@renderer/pages/CreateTransactionGroup/CreateTransactionGroup.vue';

const mocks = vi.hoisted(() => ({
  route: { query: {} },
  userStore: {
    keyPairs: [],
    personal: { id: 'local-user-id' },
    selectedOrganization: null as { serverUrl: string } | null,
  },
  toastError: vi.fn(),
  getDisplayTransactionType: vi.fn(),
  transactionGroupStore: {
    description: '',
    groupItems: [] as any[],
    groupValidStart: new Date('2026-01-01T00:00:00.000Z'),
    sequential: false,
    clearGroup: vi.fn(),
    duplicateGroupItem: vi.fn(),
    fetchGroup: vi.fn(),
    getRequiredKeys: vi.fn(() => []),
    isModified: vi.fn(() => false),
    removeGroupItem: vi.fn(),
    removeAllGroupItems: vi.fn(),
    saveGroup: vi.fn(),
    setModified: vi.fn(),
    updateTransactionValidStarts: vi.fn(),
  },
}));

vi.mock('vue-router', () => ({
  onBeforeRouteLeave: vi.fn(),
  useRoute: vi.fn(() => mocks.route),
  useRouter: vi.fn(() => ({
    previousTab: 'Drafts',
    push: vi.fn(),
  })),
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: vi.fn(() => mocks.userStore),
}));

vi.mock('@renderer/stores/storeTransactionGroup', () => ({
  default: vi.fn(() => reactive(mocks.transactionGroupStore)),
}));

vi.mock('@renderer/stores/storeNextTransactionV2.ts', () => ({
  default: vi.fn(() => ({
    routeDown: vi.fn(),
  })),
}));

vi.mock('@renderer/composables/useSetDynamicLayout', () => ({
  default: vi.fn(),
  LOGGED_IN_LAYOUT: 'LOGGED_IN_LAYOUT',
}));

vi.mock('@renderer/composables/user/useDateTimeSetting.ts', () => ({
  default: vi.fn(() => ({
    dateTimeSettingLabel: 'UTC Time',
  })),
}));

vi.mock('@renderer/services/transactionGroupsService', () => ({
  deleteGroup: vi.fn(),
}));

vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: {
    inject: vi.fn(() => ({
      error: mocks.toastError,
    })),
  },
}));

vi.mock('@renderer/utils', () => ({
  assertUserLoggedIn: vi.fn(),
  formatHbarTransfers: vi.fn(() => ''),
  getErrorMessage: vi.fn((error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
  ),
  getPropagationButtonLabel: vi.fn(() => 'Sign and Submit'),
  isLoggedInOrganization: vi.fn((organization: unknown) => organization !== null),
  redirectToPreviousTransactionsTab: vi.fn(),
}));

vi.mock('@renderer/utils/sdk/transactions', () => ({
  getDisplayTransactionType: (...args: unknown[]) => mocks.getDisplayTransactionType(...args),
}));

vi.mock('@hiero-ledger/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@hiero-ledger/sdk')>();
  return {
    ...actual,
    KeyList: class KeyList {},
    PublicKey: {
      fromString: vi.fn(),
    },
    Transaction: {
      fromBytes: vi.fn(),
    },
    TransferTransaction: class TransferTransaction {},
  };
});

describe('CreateTransactionGroup.vue', () => {
  beforeEach(() => {
    mocks.toastError.mockReset();
    mocks.route.query = {};
    mocks.transactionGroupStore.fetchGroup.mockReset();
    mocks.userStore.selectedOrganization = null;
    mocks.transactionGroupStore.description = '';
    mocks.transactionGroupStore.groupItems = [];
    mocks.transactionGroupStore.sequential = false;
    mocks.transactionGroupStore.clearGroup.mockReset();
    mocks.transactionGroupStore.removeAllGroupItems.mockReset();
    mocks.transactionGroupStore.setModified.mockReset();
    mocks.transactionGroupStore.updateTransactionValidStarts.mockReset();
    mocks.getDisplayTransactionType.mockReset();
    mocks.getDisplayTransactionType.mockImplementation(() => 'Account Create');
  });

  function mountCreateTransactionGroup(errorHandler?: (error: unknown) => void) {
    return mount(CreateTransactionGroup, {
      global: {
        config: {
          errorHandler,
        },
        stubs: {
          AppButton: {
            inheritAttrs: false,
            props: ['disabled', 'type'],
            template: '<button v-bind="$attrs" :disabled="disabled" :type="type"><slot /></button>',
          },
          AppCheckBox: {
            emits: ['update:checked'],
            inheritAttrs: false,
            props: ['checked'],
            template:
              '<input v-bind="$attrs" type="checkbox" :checked="checked" @change="$emit(\'update:checked\', $event.target.checked)" />',
          },
          AppInput: {
            emits: ['update:modelValue'],
            inheritAttrs: false,
            props: ['modelValue', 'limit'],
            template:
              '<input v-bind="$attrs" :value="modelValue" :maxlength="limit" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
          AppModal: {
            inheritAttrs: false,
            props: ['show'],
            template: '<div v-if="show" v-bind="$attrs"><slot /></div>',
          },
          DateTimeString: {
            inheritAttrs: false,
            props: ['date', 'compact', 'wrap'],
            template:
              '<span class="date-time-string-stub" :data-date="date ? new Date(date).toISOString() : \'\'"></span>',
          },
          EmptyTransactions: {
            template:
              '<div data-testid="p-empty-transaction-text">There are no Transactions at the moment.</div>',
          },
          ImportCSVController: {
            emits: ['update:description'],
            template:
              '<button data-testid="csv-import-stub" @click="$emit(\'update:description\', \'From CSV\')" />',
          },
          RunningClockDatePicker: {
            template: '<div />',
          },
          SaveTransactionGroupModal: {
            template: '<div />',
          },
          TransactionGroupProcessor: {
            template: '<div />',
          },
          TransactionSelectionModal: {
            template: '<div />',
          },
        },
      },
    });
  }

  test('shows empty group state and disables Sign and Submit when no transactions exist', () => {
    const wrapper = mountCreateTransactionGroup();

    expect(wrapper.find('[data-testid="p-empty-transaction-text"]').text()).toContain(
      'There are no Transactions at the moment.',
    );
    expect(wrapper.find('[data-testid="button-sign-submit"]').attributes('disabled')).toBeDefined();
  });

  test('shows validation toast when submitting with blank group description', async () => {
    mocks.transactionGroupStore.groupItems = [
      {
        rowKey: 'test-item-1',
        description: 'transaction',
        payerAccountId: '0.0.2',
        transactionBytes: new Uint8Array([1]),
        type: 'Account Create',
        validStart: new Date(),
      },
    ];

    const wrapper = mountCreateTransactionGroup();
    await wrapper.find('[data-testid="button-sign-submit"]').trigger('click');

    expect(mocks.toastError).toHaveBeenCalledWith('Group Description Required');
  });

  test('throws save validation when group description is blank', async () => {
    const errors: unknown[] = [];
    mocks.transactionGroupStore.groupItems = [
      {
        rowKey: 'test-item-1',
        description: 'transaction',
        payerAccountId: '0.0.2',
        transactionBytes: new Uint8Array([1]),
        type: 'Account Create',
        validStart: new Date(),
      },
    ];

    const wrapper = mountCreateTransactionGroup(error => errors.push(error));
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(errors[0]).toMatchObject({
      message: 'Please enter a group description',
    });
    expect(mocks.transactionGroupStore.saveGroup).not.toHaveBeenCalled();
  });

  test('throws save validation when a group has zero transactions', async () => {
    const errors: unknown[] = [];

    const wrapper = mountCreateTransactionGroup(error => errors.push(error));
    await wrapper
      .find('[data-testid="input-transaction-group-description"]')
      .setValue('group without transactions');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(errors[0]).toMatchObject({
      message: 'Please add at least one transaction to the group',
    });
    expect(mocks.transactionGroupStore.saveGroup).not.toHaveBeenCalled();
  });

  test('clears transactions after confirming Delete All', async () => {
    mocks.transactionGroupStore.groupItems = [
      {
        rowKey: 'test-item-1',
        description: 'transaction',
        payerAccountId: '0.0.2',
        transactionBytes: new Uint8Array([1]),
        type: 'Account Create',
        validStart: new Date(),
      },
    ];

    const wrapper = mountCreateTransactionGroup();
    await wrapper.find('[data-testid="button-delete-all"]').trigger('click');
    await wrapper.find('[data-testid="button-confirm-delete-all"]').trigger('click');

    expect(mocks.transactionGroupStore.removeAllGroupItems).toHaveBeenCalled();
    expect(mocks.transactionGroupStore.clearGroup).not.toHaveBeenCalled();
  });

  describe('group description sync', () => {
    const descriptionInput = (wrapper: ReturnType<typeof mountCreateTransactionGroup>) =>
      wrapper.find('[data-testid="input-transaction-group-description"]');

    test('typing updates the store and marks the group modified', async () => {
      const wrapper = mountCreateTransactionGroup();
      await descriptionInput(wrapper).setValue('Typed');

      expect(mocks.transactionGroupStore.description).toBe('Typed');
      expect(mocks.transactionGroupStore.setModified).toHaveBeenCalled();
    });

    test('a description set programmatically (CSV import) reaches the store', async () => {
      const wrapper = mountCreateTransactionGroup();
      await wrapper.find('[data-testid="csv-import-stub"]').trigger('click');
      await flushPromises();

      expect(descriptionInput(wrapper).element).toHaveProperty('value', 'From CSV');
      expect(mocks.transactionGroupStore.description).toBe('From CSV');
    });

    test('picking a CSV without a description row leaves the field and store empty', async () => {
      mocks.transactionGroupStore.clearGroup.mockImplementation(() => {
        reactive(mocks.transactionGroupStore).description = '';
      });
      mocks.userStore.selectedOrganization = { serverUrl: 'https://org.example.com' };
      const wrapper = mountCreateTransactionGroup();
      await descriptionInput(wrapper).setValue('Typed');

      await wrapper.find('input[type="file"]').trigger('change');
      await flushPromises();

      // The CSV stub emits nothing here, like a file with no "Transaction Description" row.
      expect(mocks.transactionGroupStore.clearGroup).toHaveBeenCalled();
      expect(mocks.transactionGroupStore.description).toBe('');
      expect(descriptionInput(wrapper).element).toHaveProperty('value', '');
    });

    test('picking a CSV with a description row replaces the typed description', async () => {
      mocks.transactionGroupStore.clearGroup.mockImplementation(() => {
        reactive(mocks.transactionGroupStore).description = '';
      });
      mocks.userStore.selectedOrganization = { serverUrl: 'https://org.example.com' };
      const wrapper = mountCreateTransactionGroup();
      await descriptionInput(wrapper).setValue('Typed');

      await wrapper.find('input[type="file"]').trigger('change');
      await wrapper.find('[data-testid="csv-import-stub"]').trigger('click');
      await flushPromises();

      expect(mocks.transactionGroupStore.description).toBe('From CSV');
      expect(descriptionInput(wrapper).element).toHaveProperty('value', 'From CSV');
    });

    test('Delete All keeps the description', async () => {
      mocks.transactionGroupStore.groupItems = [
        {
          rowKey: 'test-item-1',
          description: 'transaction',
          payerAccountId: '0.0.2',
          transactionBytes: new Uint8Array([1]),
          type: 'Account Create',
          validStart: new Date(),
        },
      ];
      const wrapper = mountCreateTransactionGroup();
      await descriptionInput(wrapper).setValue('Typed');
      await wrapper.find('[data-testid="button-delete-all"]').trigger('click');
      await wrapper.find('[data-testid="button-confirm-delete-all"]').trigger('click');

      expect(mocks.transactionGroupStore.description).toBe('Typed');
    });

    test('a loaded draft shows its description without marking the group modified', async () => {
      mocks.route.query = { id: 'draft-1' };
      mocks.transactionGroupStore.fetchGroup.mockImplementation(async () => {
        reactive(mocks.transactionGroupStore).description = 'From draft';
      });
      const wrapper = mountCreateTransactionGroup();
      await flushPromises();

      expect(mocks.transactionGroupStore.fetchGroup).toHaveBeenCalledWith(
        'draft-1',
        expect.anything(),
      );
      expect(descriptionInput(wrapper).element).toHaveProperty('value', 'From draft');
      expect(mocks.transactionGroupStore.description).toBe('From draft');
      expect(mocks.transactionGroupStore.setModified).not.toHaveBeenCalled();
    });

    test('clearing the store description also clears the field', async () => {
      const wrapper = mountCreateTransactionGroup();
      await descriptionInput(wrapper).setValue('Typed');

      reactive(mocks.transactionGroupStore).description = '';
      await flushPromises();

      expect(descriptionInput(wrapper).element).toHaveProperty('value', '');
    });
  });

  test('check maxLength is set on description <input>', () => {
    const wrapper = mountCreateTransactionGroup();
    const element = wrapper.find('[data-testid="input-transaction-group-description"]').element;
    expect(element instanceof HTMLInputElement).toBe(true);
    const input = element as HTMLInputElement;
    expect(input.maxLength).toBe(4000);
  });

  describe('group item row', () => {
    const baseItem = {
      rowKey: 'row-item-0',
      description: '',
      payerAccountId: '0.0.2',
      transactionBytes: new Uint8Array([1, 2, 3]),
      type: 'Account Create Transaction',
      validStart: new Date('2026-05-22T15:30:45.000Z'),
    };

    test('renders type via getDisplayTransactionType (not the raw groupItem.type)', () => {
      mocks.transactionGroupStore.groupItems = [baseItem];
      mocks.getDisplayTransactionType.mockReturnValue('Account Create');

      const wrapper = mountCreateTransactionGroup();

      expect(mocks.getDisplayTransactionType).toHaveBeenCalledWith(baseItem.type, false, true);
      expect(wrapper.find('[data-testid="span-transaction-type-0"]').text()).toBe('Account Create');
    });

    test('renders empty description area when no description and no memo', () => {
      mocks.transactionGroupStore.groupItems = [
        { ...baseItem, description: '', transactionMemo: '' },
      ];

      const wrapper = mountCreateTransactionGroup();

      expect(wrapper.find('[data-testid="span-transaction-timestamp-0"]').text()).toBe('');
    });

    test('falls back to precomputed transactionMemo when description is empty', () => {
      mocks.transactionGroupStore.groupItems = [
        { ...baseItem, description: '', transactionMemo: 'memo-from-bytes' },
      ];

      const wrapper = mountCreateTransactionGroup();

      expect(wrapper.find('[data-testid="span-transaction-timestamp-0"]').text()).toBe(
        'memo-from-bytes',
      );
    });

    test('renders the valid start cell with a DateTimeString bound to groupItem.validStart', () => {
      mocks.transactionGroupStore.groupItems = [baseItem];

      const wrapper = mountCreateTransactionGroup();

      const validStartCell = wrapper.find('[data-testid="span-transaction-valid-start-0"]');
      expect(validStartCell.exists()).toBe(true);
      const dateStub = validStartCell.find('.date-time-string-stub');
      expect(dateStub.exists()).toBe(true);
      expect(dateStub.attributes('data-date')).toBe(baseItem.validStart.toISOString());
    });

    test('renders action buttons in order Duplicate, Edit, Delete with tooltips on icon buttons', () => {
      mocks.transactionGroupStore.groupItems = [baseItem];

      const wrapper = mountCreateTransactionGroup();

      const duplicate = wrapper.find('[data-testid="button-transaction-duplicate-0"]');
      const edit = wrapper.find('[data-testid="button-transaction-edit-0"]');
      const del = wrapper.find('[data-testid="button-transaction-delete-0"]');

      expect(duplicate.exists()).toBe(true);
      expect(edit.exists()).toBe(true);
      expect(del.exists()).toBe(true);

      const buttonsContainer = duplicate.element.parentElement as HTMLElement;
      const orderedTestIds = Array.from(buttonsContainer.children).map(child =>
        child.getAttribute('data-testid'),
      );
      expect(orderedTestIds).toEqual([
        'button-transaction-duplicate-0',
        'button-transaction-edit-0',
        'button-transaction-delete-0',
      ]);

      expect(duplicate.attributes('data-bs-title')).toBe('Duplicate Transaction');
      expect(del.attributes('data-bs-title')).toBe('Delete Transaction');
    });

    test('shows the Manual badge for a manual item in a non-sequential group', () => {
      mocks.transactionGroupStore.sequential = false;
      mocks.transactionGroupStore.groupItems = [{ ...baseItem, isManual: true }];

      const wrapper = mountCreateTransactionGroup();

      expect(wrapper.find('[data-testid="span-transaction-type-0"] .badge').text()).toBe('Manual');
    });

    test('omits the Manual badge for a non-manual item', () => {
      mocks.transactionGroupStore.sequential = false;
      mocks.transactionGroupStore.groupItems = [{ ...baseItem, isManual: false }];

      const wrapper = mountCreateTransactionGroup();

      expect(wrapper.find('[data-testid="span-transaction-type-0"] .badge').exists()).toBe(false);
    });

    test('hides the Manual badge once the group is switched to sequential, without clearing isManual', () => {
      mocks.transactionGroupStore.sequential = true;
      mocks.transactionGroupStore.groupItems = [{ ...baseItem, isManual: true }];

      const wrapper = mountCreateTransactionGroup();

      expect(wrapper.find('[data-testid="span-transaction-type-0"] .badge').exists()).toBe(false);
      expect(mocks.transactionGroupStore.groupItems[0].isManual).toBe(true);
    });
  });
});
