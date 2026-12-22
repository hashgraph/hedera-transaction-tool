// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  AccountCreateTransaction,
  Hbar,
  Transaction,
  TransferTransaction,
} from '@hiero-ledger/sdk';
import type { IGroupItem } from '@renderer/services/organization/transactionGroup';
import { TransactionStatus, BackEndTransactionType } from '@shared/interfaces';
import TransactionGroupRow from '@renderer/pages/TransactionGroupDetails/TransactionGroupRow.vue';
import {
  assertIsLoggedInOrganization,
  isRequiredSigner,
  isSignableTransaction,
} from '@renderer/utils';

vi.mock('@renderer/stores/storeUser.ts', () => ({
  default: () => ({ selectedOrganization: null }),
}));
vi.mock('@renderer/stores/storeNetwork.ts', () => ({ default: () => ({}) }));
vi.mock('@renderer/caches/AppCache.ts', () => ({ AppCache: { inject: () => ({}) } }));
vi.mock('@renderer/composables/useRevealed.ts', () => ({
  default: vi.fn((_container: unknown, onRevealed: () => void) => onRevealed()),
}));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@renderer/utils')>()),
  assertIsLoggedInOrganization: vi.fn(),
  isRequiredSigner: vi.fn(),
  isSignableTransaction: vi.fn(),
}));

const groupItem = (transaction: Transaction): IGroupItem =>
  ({
    seq: 0,
    transactionId: 1,
    transaction: {
      id: 1,
      type:
        transaction instanceof TransferTransaction
          ? BackEndTransactionType.TRANSFER
          : BackEndTransactionType.ACCOUNT_CREATE,
      transactionBytes: Buffer.from(transaction.toBytes()).toString('hex'),
      status: TransactionStatus.WAITING_FOR_SIGNATURES,
      validStart: '2030-01-01T00:00:00Z',
    },
  }) as IGroupItem;

const render = (transaction: Transaction) =>
  mount(TransactionGroupRow, {
    props: { groupItem: groupItem(transaction), rowIndex: 0 },
    global: {
      stubs: { TransactionId: true, DateTimeString: true, SignSingleButton: true, AppButton: true },
    },
  });
const transfer = (entries: [string, string][]) => {
  const transaction = new TransferTransaction();
  for (const [account, amount] of entries)
    transaction.addHbarTransfer(account, Hbar.fromTinybars(amount));
  return transaction;
};
const summary = (wrapper: ReturnType<typeof render>) =>
  wrapper.get('[data-testid="group-transfer-summary"]').text();

describe('group transfer summary', () => {
  test('places the sender first even when SDK ordering puts the receiver first', () => {
    const wrapper = render(
      transfer([
        ['0.0.1002', '-10'],
        ['0.0.2', '10'],
      ]),
    );
    expect(summary(wrapper)).toBe('0.0.1002 → 10 tℏ → 0.0.2');
  });

  test('shows the total credit and the number of additional recipients', () => {
    const wrapper = render(
      transfer([
        ['0.0.2', '-10'],
        ['0.0.1002', '3'],
        ['0.0.1003', '2'],
        ['0.0.1004', '5'],
      ]),
    );
    expect(summary(wrapper)).toBe('0.0.2 → 10 tℏ → 0.0.1002 and 2 other accounts');
  });

  test('shows Multiple transfers for multiple senders', () => {
    const wrapper = render(
      transfer([
        ['0.0.2', '-4'],
        ['0.0.3', '-6'],
        ['0.0.1002', '3'],
        ['0.0.1003', '7'],
      ]),
    );
    expect(summary(wrapper)).toBe('Multiple transfers');
  });

  test('preserves amounts above JavaScript safe integer precision', () => {
    const wrapper = render(
      transfer([
        ['0.0.2', '-9007199254740993'],
        ['0.0.3', '9007199254740993'],
      ]),
    );
    expect(summary(wrapper)).toBe('0.0.2 → 90071992.54740993 ℏ → 0.0.3');
  });

  test('does not show a misleading total for unbalanced transfers', () => {
    expect(
      summary(
        render(
          transfer([
            ['0.0.2', '-10'],
            ['0.0.3', '9'],
          ]),
        ),
      ),
    ).toBe('Unbalanced transfers');
  });

  test('updates when transaction bytes change', async () => {
    const wrapper = render(
      transfer([
        ['0.0.2', '-1'],
        ['0.0.3', '1'],
      ]),
    );
    await wrapper.setProps({
      groupItem: groupItem(
        transfer([
          ['0.0.2', '-5'],
          ['0.0.4', '5'],
        ]),
      ),
    });
    expect(summary(wrapper)).toBe('0.0.2 → 5 tℏ → 0.0.4');
  });

  test('identifies token and NFT transfers alongside the HBAR summary', () => {
    const transaction = transfer([
      ['0.0.2', '-10'],
      ['0.0.3', '10'],
    ])
      .addTokenTransfer('0.0.100', '0.0.2', -1)
      .addTokenTransfer('0.0.100', '0.0.3', 1)
      .addNftTransfer('0.0.101', 1, '0.0.2', '0.0.3');
    expect(summary(render(transaction))).toBe(
      '0.0.2 → 10 tℏ → 0.0.3 · Token transfers · NFT transfers',
    );
  });

  test('does not describe a token-only transaction as having no transfers', () => {
    const transaction = new TransferTransaction()
      .addTokenTransfer('0.0.100', '0.0.2', -1)
      .addTokenTransfer('0.0.100', '0.0.3', 1);
    expect(summary(render(transaction))).toBe('Token transfers');
  });

  test('omits transfer summaries for other transaction types', () => {
    expect(
      render(new AccountCreateTransaction())
        .find('[data-testid="group-transfer-summary"]')
        .exists(),
    ).toBe(false);
  });

  test('shows a fallback if bytes cannot be decoded', async () => {
    const wrapper = render(new AccountCreateTransaction());
    const item = groupItem(new AccountCreateTransaction());
    item.transaction.transactionBytes = 'ff';
    await wrapper.setProps({ groupItem: item });
    expect(summary(wrapper)).toBe('Summary unavailable — see details');
  });
});

describe('details navigation', () => {
  test('clicking Details emits handleDetails with the group item transaction id', async () => {
    const wrapper = mount(TransactionGroupRow, {
      props: { groupItem: groupItem(new AccountCreateTransaction()), rowIndex: 0 },
      global: {
        stubs: {
          TransactionId: true,
          DateTimeString: true,
          SignSingleButton: true,
          AppButton: {
            emits: ['click'],
            template: '<button v-bind="$attrs" @click="$emit(\'click\', $event)"><slot /></button>',
          },
        },
      },
    });

    await wrapper.get('[data-testid="button-group-transaction-0"]').trigger('click');

    expect(wrapper.emitted('handleDetails')).toEqual([[1, undefined]]);
  });
});

describe('manual badge', () => {
  test('shows the Manual badge when the transaction is manual', async () => {
    const wrapper = render(new AccountCreateTransaction());
    const item = groupItem(new AccountCreateTransaction());
    item.transaction.isManual = true;
    await wrapper.setProps({ groupItem: item });
    expect(wrapper.find('.badge.bg-info').text()).toBe('Manual');
  });

  test('omits the Manual badge when the transaction is not manual', () => {
    const wrapper = render(new AccountCreateTransaction());
    expect(wrapper.find('.badge.bg-info').exists()).toBe(false);
  });
});

describe('rejected badge', () => {
  async function renderWithRejection(hasRejection: boolean | undefined, reviewerEnabled: boolean) {
    vi.resetModules();
    vi.doMock('@shared/constants', async importOriginal => {
      const actual = await importOriginal<typeof import('@shared/constants')>();
      return { ...actual, FEATURE_REVIEWER_ENABLED: reviewerEnabled };
    });

    const { default: TransactionGroupRowFresh } =
      await import('@renderer/pages/TransactionGroupDetails/TransactionGroupRow.vue');

    const item = groupItem(new AccountCreateTransaction());
    item.transaction.hasRejection = hasRejection;

    return mount(TransactionGroupRowFresh, {
      props: { groupItem: item, rowIndex: 0 },
      global: {
        stubs: {
          TransactionId: true,
          DateTimeString: true,
          SignSingleButton: true,
          AppButton: true,
        },
      },
    });
  }

  test('shows the Rejected badge when hasRejection is true and the flag is on', async () => {
    const wrapper = await renderWithRejection(true, true);
    expect(wrapper.find('.badge.bg-danger').exists()).toBe(true);
    expect(wrapper.find('.badge.bg-danger').text()).toBe('Rejected');
  });

  test('omits the Rejected badge when hasRejection is false or undefined', async () => {
    expect((await renderWithRejection(false, true)).find('.badge.bg-danger').exists()).toBe(false);
    expect((await renderWithRejection(undefined, true)).find('.badge.bg-danger').exists()).toBe(
      false,
    );
  });

  test('omits the Rejected badge when the flag is off even if hasRejection is true', async () => {
    const wrapper = await renderWithRejection(true, false);
    expect(wrapper.find('.badge.bg-danger').exists()).toBe(false);
  });
});

describe('review markers', () => {
  async function render(
    status: TransactionStatus,
    hasPendingReview: boolean | undefined,
    statusCode?: number,
  ) {
    vi.resetModules();
    vi.doMock('@shared/constants', async importOriginal => {
      const actual = await importOriginal<typeof import('@shared/constants')>();
      return { ...actual, FEATURE_REVIEWER_ENABLED: true };
    });
    const { default: TransactionGroupRowFresh } =
      await import('@renderer/pages/TransactionGroupDetails/TransactionGroupRow.vue');

    const item = groupItem(new AccountCreateTransaction());
    item.transaction.status = status;
    item.transaction.hasPendingReview = hasPendingReview;
    item.transaction.statusCode = statusCode;

    return mount(TransactionGroupRowFresh, {
      props: { groupItem: item, rowIndex: 0 },
      global: {
        stubs: {
          TransactionId: true,
          DateTimeString: true,
          SignSingleButton: true,
          AppButton: true,
        },
      },
    });
  }

  test('labels an item in review as IN REVIEW', async () => {
    const wrapper = await render(TransactionStatus.READY_FOR_REVIEW, false);
    expect(wrapper.get('[data-testid="td-transaction-node-transaction-status-0"]').text()).toBe(
      'IN REVIEW',
    );
  });

  test('shows REJECTED instead of IN REVIEW when a reviewer rejected, without a second badge', async () => {
    const item = groupItem(new AccountCreateTransaction());
    item.transaction.status = TransactionStatus.READY_FOR_REVIEW;
    item.transaction.hasRejection = true;
    vi.resetModules();
    vi.doMock('@shared/constants', async importOriginal => {
      const actual = await importOriginal<typeof import('@shared/constants')>();
      return { ...actual, FEATURE_REVIEWER_ENABLED: true };
    });
    const { default: Fresh } =
      await import('@renderer/pages/TransactionGroupDetails/TransactionGroupRow.vue');
    const wrapper = mount(Fresh, {
      props: { groupItem: item, rowIndex: 0 },
      global: {
        stubs: {
          TransactionId: true,
          DateTimeString: true,
          SignSingleButton: true,
          AppButton: true,
        },
      },
    });

    const status = wrapper.get('[data-testid="td-transaction-node-transaction-status-0"]');
    expect(status.text()).toBe('REJECTED');
    expect(status.find('.badge.bg-danger').exists()).toBe(true);
    expect(wrapper.findAll('.badge.bg-danger')).toHaveLength(1);
  });

  test('status reads READY FOR REVIEW only when the user has a pending review', async () => {
    const status = (w: Awaited<ReturnType<typeof render>>) =>
      w.get('[data-testid="td-transaction-node-transaction-status-0"]');

    const pending = await render(TransactionStatus.READY_FOR_REVIEW, true);
    expect(status(pending).text()).toBe('READY FOR REVIEW');
    expect(pending.find('[data-testid="badge-pending-review"]').exists()).toBe(false);

    const done = await render(TransactionStatus.READY_FOR_REVIEW, false);
    expect(status(done).text()).toBe('IN REVIEW');

    const waiting = await render(TransactionStatus.WAITING_FOR_SIGNATURES, true);
    expect(status(waiting).text()).toBe('READY FOR REVIEW');
    expect(waiting.find('.badge.bg-warning').exists()).toBe(true);
  });

  test('does not show READY FOR REVIEW once the transaction has executed or left review', async () => {
    const status = (w: Awaited<ReturnType<typeof render>>) =>
      w.get('[data-testid="td-transaction-node-transaction-status-0"]').text();

    expect(status(await render(TransactionStatus.WAITING_FOR_SIGNATURES, true, 22))).not.toBe(
      'READY FOR REVIEW',
    );
    expect(status(await render(TransactionStatus.EXECUTED, true))).toBe('EXECUTED');
  });
});

describe('sign button visibility', () => {
  beforeEach(() => {
    vi.mocked(assertIsLoggedInOrganization).mockReset();
    vi.mocked(isRequiredSigner).mockReset().mockResolvedValue(false);
    vi.mocked(isSignableTransaction).mockReset().mockResolvedValue(false);
  });

  const mountRow = async () => {
    const wrapper = mount(TransactionGroupRow, {
      props: { groupItem: groupItem(new AccountCreateTransaction()), rowIndex: 0 },
      global: {
        stubs: {
          TransactionId: true,
          DateTimeString: true,
          SignSingleButton: true,
          AppButton: true,
        },
      },
    });
    await flushPromises();
    return wrapper.findComponent({ name: 'SignSingleButton' });
  };

  test('is not rendered for users who are not signers of the transaction', async () => {
    expect((await mountRow()).exists()).toBe(false);
    expect(isSignableTransaction).not.toHaveBeenCalled();
  });

  test('is rendered, and disabled, for a signer who cannot sign right now', async () => {
    vi.mocked(isRequiredSigner).mockResolvedValue(true);

    const button = await mountRow();

    expect(button.exists()).toBe(true);
    expect(button.attributes('disabled')).toBe('true');
  });

  test('is rendered and enabled for a signer who can sign', async () => {
    vi.mocked(isRequiredSigner).mockResolvedValue(true);
    vi.mocked(isSignableTransaction).mockResolvedValue(true);

    const button = await mountRow();

    expect(button.exists()).toBe(true);
    expect(button.attributes('disabled')).toBe('false');
  });

  test('is not rendered when the signing status cannot be determined', async () => {
    vi.mocked(assertIsLoggedInOrganization).mockImplementation(() => {
      throw new Error('not logged in');
    });

    expect((await mountRow()).exists()).toBe(false);
  });
});
