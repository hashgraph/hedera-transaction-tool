// @vitest-environment happy-dom
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import {
  AccountId,
  FileId,
  FileUpdateTransaction,
  Hbar,
  KeyList,
  PrivateKey,
  Timestamp,
  Transaction,
  TransactionId,
} from '@hiero-ledger/sdk';

const mocks = vi.hoisted(() => ({
  flags: { reviewer: false },
  sign: vi.fn(),
  freeze: vi.fn(),
  reviewGroup: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn() },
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

vi.mock('@renderer/composables/usePersonalPassword', () => ({
  default: vi.fn(() => ({
    getPassword: vi.fn(() => 'password'),
    passwordModalOpened: vi.fn(() => false),
  })),
}));

vi.mock('@renderer/services/keyPairService', async importOriginal => ({
  ...(await importOriginal<typeof import('@renderer/services/keyPairService')>()),
  decryptPrivateKey: vi.fn().mockResolvedValue('priv-key-raw'),
}));

vi.mock('@renderer/services/organization', () => ({
  addObservers: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@renderer/services/organization/transactionGroup', () => ({
  submitTransactionGroup: vi.fn(),
  getTransactionGroupById: vi.fn().mockResolvedValue({ groupItems: [] }),
}));

vi.mock('@renderer/services/reviewGroupAsCreator', () => ({
  reviewGroupAsCreator: mocks.reviewGroup,
}));

vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: { inject: vi.fn(() => mocks.toast) },
}));

vi.mock('@renderer/services/transactionService', () => ({ freeze: mocks.freeze }));

vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@renderer/utils')>()),
  assertIsLoggedInOrganization: vi.fn(),
  assertUserLoggedIn: vi.fn(),
  isLoggedInOrganization: vi.fn(() => true),
  uint8ToHex: vi.fn((bytes: Uint8Array) => Array.from(bytes).join(',')),
}));

vi.mock('@renderer/utils/sdk', async importOriginal => ({
  ...(await importOriginal<typeof import('@renderer/utils/sdk')>()),
  getPrivateKey: vi.fn(() => ({ sign: mocks.sign })),
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: vi.fn(() => ({
    selectedOrganization: {
      serverUrl: 'https://org.test',
      userKeys: [{ publicKey: 'pubkey-1', id: 42 }],
    },
    keyPairs: [{ public_key: 'pubkey-1' }],
    personal: { id: 'user-1', useKeychain: false },
  })),
}));

vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({ network: 'testnet' })),
}));

import BigFileOrganizationRequestHandler from '@renderer/components/Transaction/TransactionProcessor/components/BigFileOrganizationRequestHandler.vue';
import { TransactionRequest } from '@renderer/components/Transaction/TransactionProcessor';
import { submitTransactionGroup } from '@renderer/services/organization/transactionGroup';

// Real frozen bytes, so the handler can parse them like it would the main process output
const freezeBytes = async (bytes: Uint8Array) =>
  Transaction.fromBytes(bytes)
    .setNodeAccountIds([AccountId.fromString('0.0.3')])
    .freeze()
    .toBytes();

const submitGroupMock = vi.mocked(submitTransactionGroup);

function buildRequest() {
  const key = PrivateKey.generateED25519().publicKey;
  const transaction = new FileUpdateTransaction()
    .setFileId(FileId.fromString('0.0.150'))
    .setContents(new Uint8Array(20_000).fill(1))
    .setTransactionId(
      TransactionId.withValidStart(
        AccountId.fromString('0.0.1000'),
        Timestamp.fromDate(new Date()),
      ),
    )
    .setMaxTransactionFee(new Hbar(2));

  return TransactionRequest.fromData({
    transactionKey: new KeyList([key]),
    transactionBytes: transaction.toBytes(),
    name: 'big',
    description: '',
    submitManually: false,
    reminderMillisecondsBefore: null,
  });
}

describe('BigFileOrganizationRequestHandler.vue', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    submitGroupMock.mockReset().mockResolvedValue({ id: 3 } as never);
    mocks.sign.mockReset().mockImplementation((bytes: Uint8Array) => new Uint8Array([bytes[0]]));
    mocks.freeze.mockReset().mockImplementation(freezeBytes);
    mocks.flags.reviewer = false;
    mocks.reviewGroup.mockReset();
    mocks.reviewGroup.mockResolvedValue(null);
    mocks.toast.error.mockReset();
  });

  test('freezes the update and append items, signs the frozen bytes and submits those same bytes', async () => {
    const wrapper = mount(BigFileOrganizationRequestHandler, {
      props: { observers: [] },
    });
    await (wrapper.vm as unknown as { handle: (r: unknown) => Promise<void> }).handle(
      buildRequest(),
    );

    expect(mocks.freeze).toHaveBeenCalledTimes(2);
    expect(mocks.sign).toHaveBeenCalledTimes(2);

    const items = submitGroupMock.mock.calls[0][4];
    expect(items).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      const frozen = (await mocks.freeze.mock.results[i].value) as Uint8Array;
      expect(mocks.sign.mock.calls[i][0]).toEqual(frozen);
      expect(items[i].transaction.transactionBytes).toBe(Array.from(frozen).join(','));
      expect(items[i].transaction.creatorKeyId).toBe(42);
    }
    expect(wrapper.emitted('transaction:group:submit:success')).toEqual([[3]]);
  });

  test('does not submit when freezing fails', async () => {
    const err = new Error('freeze failed');
    mocks.freeze.mockRejectedValue(err);

    const wrapper = mount(BigFileOrganizationRequestHandler, {
      props: { observers: [] },
    });
    await expect(
      (wrapper.vm as unknown as { handle: (r: unknown) => Promise<void> }).handle(buildRequest()),
    ).rejects.toBe(err);

    expect(mocks.sign).not.toHaveBeenCalled();
    expect(submitGroupMock).not.toHaveBeenCalled();
  });

  describe('reviewer feature on', () => {
    const adHoc = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };
    const run = (props: Record<string, unknown>) => {
      const wrapper = mount(BigFileOrganizationRequestHandler, {
        props: { observers: [], ...props },
      });
      const handle = (wrapper.vm as unknown as { handle: (r: unknown) => Promise<void> }).handle;
      return { wrapper, done: handle(buildRequest()) };
    };

    beforeEach(() => {
      mocks.flags.reviewer = true;
    });

    test('sends the ad-hoc reviewers and observers on both generated items', async () => {
      const { wrapper, done } = run({ observers: [5], adHocReviewers: adHoc });
      await done;

      const items = submitGroupMock.mock.calls[0][4];
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(item.transaction.reviewers).toEqual(adHoc);
        expect(item.transaction.observerUsers).toEqual([{ userId: 5 }]);
      }
      expect(wrapper.emitted('transaction:group:submit:success')).toEqual([[3]]);
    });

    test('reviews every item as the creator once the group is created', async () => {
      const { done } = run({});
      await done;

      expect(mocks.reviewGroup).toHaveBeenCalledTimes(1);
      const args = mocks.reviewGroup.mock.calls[0][0];
      expect(args.groupId).toBe(3);
      expect(args.sentBytes).toHaveLength(2);
    });

    test('tells the user when some items could not be reviewed', async () => {
      mocks.reviewGroup.mockResolvedValue('Skipped your review of 1 transaction');
      const { done } = run({});
      await done;

      expect(mocks.toast.error).toHaveBeenCalledWith('Skipped your review of 1 transaction');
    });

    test('sends no ad-hoc reviewers when none were added', async () => {
      const { done } = run({ observers: [5] });
      await done;

      for (const item of submitGroupMock.mock.calls[0][4]) {
        expect(item.transaction.reviewers).toBeUndefined();
      }
    });
  });

  test('does not review as the creator when the feature is off', async () => {
    const wrapper = mount(BigFileOrganizationRequestHandler, { props: { observers: [] } });
    await (wrapper.vm as unknown as { handle: (r: unknown) => Promise<void> }).handle(
      buildRequest(),
    );

    expect(mocks.reviewGroup).not.toHaveBeenCalled();
  });

  test('sends none of the reviewer fields when the feature is off', async () => {
    const wrapper = mount(BigFileOrganizationRequestHandler, {
      props: { observers: [5], adHocReviewers: { members: [], threshold: 1 } },
    });
    await (wrapper.vm as unknown as { handle: (r: unknown) => Promise<void> }).handle(
      buildRequest(),
    );

    for (const item of submitGroupMock.mock.calls[0][4]) {
      expect(item.transaction.reviewers).toBeUndefined();
      expect(item.transaction.observerUsers).toBeUndefined();
    }
  });
});
