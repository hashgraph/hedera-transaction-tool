// @vitest-environment happy-dom
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';

const mocks = vi.hoisted(() => ({
  flags: { reviewer: false },
  getPasswordAsync: vi.fn(),
  sign: vi.fn(() => new Uint8Array([0xab])),
  freeze: vi.fn(async (bytes: Uint8Array) => bytes),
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
  default: vi.fn(() => ({ getPasswordAsync: mocks.getPasswordAsync })),
}));

vi.mock('@renderer/services/keyPairService', () => ({
  decryptPrivateKey: vi.fn().mockResolvedValue('priv-key-raw'),
}));

vi.mock('@renderer/services/organization', () => ({
  submitTransaction: vi.fn(),
  addObservers: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@renderer/services/transactionService', () => ({
  freeze: mocks.freeze,
}));

vi.mock('@renderer/composables/useDraft', () => ({
  default: vi.fn(() => ({
    deleteIfNotTemplate: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: {
    inject: vi.fn(() => ({ error: vi.fn(), success: vi.fn() })),
  },
}));

vi.mock('@renderer/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@renderer/utils')>();
  return {
    ...actual,
    assertIsLoggedInOrganization: vi.fn(),
    assertUserLoggedIn: vi.fn(),
    getPrivateKey: vi.fn(() => ({ sign: mocks.sign })),
    uint8ToHex: vi.fn((bytes: Uint8Array) => Array.from(bytes).join(',')),
  };
});

vi.mock('@hiero-ledger/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@hiero-ledger/sdk')>();
  return {
    ...actual,
    Transaction: {
      fromBytes: vi.fn(() => ({})),
    },
  };
});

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

import OrganizationRequestHandler from '@renderer/components/Transaction/TransactionProcessor/components/OrganizationRequestHandler.vue';
import { TransactionRequest } from '@renderer/components/Transaction/TransactionProcessor';
import { ErrorCodes, ErrorMessages } from '@shared/constants';
import { RequestError } from '@renderer/utils';
import { addObservers, submitTransaction } from '@renderer/services/organization';

const submitTransactionMock = vi.mocked(submitTransaction);
const addObserversMock = vi.mocked(addObservers);

type HandlerVm = { handle: (r: unknown) => Promise<void> };

const buildRequest = (bytesFactory?: (n: number) => Uint8Array) =>
  TransactionRequest.fromData({
    transactionKey: {} as never,
    transactionBytes: new Uint8Array([0]),
    name: 'test',
    description: '',
    submitManually: false,
    reminderMillisecondsBefore: null,
    bytesFactory,
  });

const mountHandler = (props: Record<string, unknown> = {}) =>
  mount(OrganizationRequestHandler, { props: { observers: [], ...props } });

const run = (wrapper: ReturnType<typeof mountHandler>, request = buildRequest()) =>
  (wrapper.vm as unknown as HandlerVm).handle(request);

// The reviewer data is the last two arguments of submitTransaction (reviewers, observers).
const reviewerArgsOf = (callIndex = 0) => {
  const [reviewers, observerUsers] = submitTransactionMock.mock.calls[callIndex].slice(9);
  return { reviewers, observerUsers };
};

describe('OrganizationRequestHandler.vue – reviewers and observers on create', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    submitTransactionMock.mockReset().mockResolvedValue({ id: 1, transactionBytes: 'b' });
    addObserversMock.mockClear();
    mocks.getPasswordAsync.mockReset().mockResolvedValue('password');
    mocks.sign.mockClear();
    mocks.freeze.mockReset().mockImplementation(async (bytes: Uint8Array) => bytes);
  });

  describe('feature off (today\'s behavior)', () => {
    beforeEach(() => {
      mocks.flags.reviewer = false;
    });

    test('sends nothing extra with create, even if reviewer props are present', async () => {
      await run(mountHandler({ adHocReviewers: { members: [], threshold: 1 } }));

      expect(reviewerArgsOf()).toEqual({
        reviewers: undefined,
        observerUsers: undefined,
      });
    });

    test('uploads observers with the old follow-up call after create', async () => {
      await run(mountHandler({ observers: [5, 6] }));

      expect(addObserversMock).toHaveBeenCalledWith('https://org.test', 1, [5, 6]);
    });
  });

  describe('feature on', () => {
    beforeEach(() => {
      mocks.flags.reviewer = true;
    });

    test('sends the ad-hoc reviewers and observers in the create request', async () => {
      const adHoc = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };

      await run(mountHandler({ observers: [5, 6], adHocReviewers: adHoc }));

      expect(reviewerArgsOf()).toEqual({
        reviewers: adHoc,
        observerUsers: [{ userId: 5 }, { userId: 6 }],
      });
    });

    test('does not also upload observers separately (they would be created twice)', async () => {
      await run(mountHandler({ observers: [5, 6] }));

      expect(addObserversMock).not.toHaveBeenCalled();
    });

    test('leaves the reviewers out when none were added', async () => {
      await run(mountHandler({ adHocReviewers: null }));

      expect(reviewerArgsOf()).toEqual({
        reviewers: undefined,
        observerUsers: [],
      });
    });

    test('resends the same reviewer data when a duplicate-id retry rebuilds the bytes', async () => {
      submitTransactionMock
        .mockRejectedValueOnce(new RequestError(ErrorMessages[ErrorCodes.TEX], ErrorCodes.TEX, 400))
        .mockResolvedValueOnce({ id: 9, transactionBytes: 'b' });

      const adHoc = { members: [{ userId: 2, userKeyId: 20 }], threshold: 1 };

      await run(
        mountHandler({ adHocReviewers: adHoc }),
        buildRequest(() => new Uint8Array([1])),
      );

      expect(submitTransactionMock).toHaveBeenCalledTimes(2);
      expect(reviewerArgsOf(1)).toEqual(expect.objectContaining({ reviewers: adHoc }));
    });

    test('treats a 409 like any other failure: nothing is relayed, the error surfaces', async () => {
      const err = new RequestError('Failed submit transaction', undefined, 409);
      submitTransactionMock.mockRejectedValue(err);
      const wrapper = mountHandler({ observers: [5] });

      await expect(run(wrapper)).rejects.toBe(err);

      expect(wrapper.emitted('transaction:submit:fail')?.[0]?.[0]).toBe(err);
      expect(addObserversMock).not.toHaveBeenCalled();
    });
  });
});
