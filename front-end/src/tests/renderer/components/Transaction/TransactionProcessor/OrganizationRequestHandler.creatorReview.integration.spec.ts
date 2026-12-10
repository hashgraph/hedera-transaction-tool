// @vitest-environment happy-dom
/* The creator reviewing their own transaction right after create, with real transaction bytes,
 * real hashing and real signatures. Only the boundaries are faked: the server (create, fetch,
 * review endpoints), the stores, the password prompt and decrypting the stored private key. */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  Timestamp,
  TransactionId,
} from '@hiero-ledger/sdk';

const mocks = vi.hoisted(() => ({
  getPasswordAsync: vi.fn(),
  decrypt: vi.fn(),
  toastError: vi.fn(),
  submitTransaction: vi.fn(),
  getTransactionById: vi.fn(),
  submitTransactionReview: vi.fn(),
  server: { reviewers: [] as unknown[], hashOverride: null as string | null },
}));

vi.mock('@shared/constants', async importOriginal => ({
  ...(await importOriginal<object>()),
  FEATURE_REVIEWER_ENABLED: true,
}));
vi.mock('@renderer/composables/usePersonalPassword', () => ({
  default: vi.fn(() => ({ getPasswordAsync: mocks.getPasswordAsync })),
}));
vi.mock('@renderer/services/keyPairService', () => ({ decryptPrivateKey: mocks.decrypt }));
vi.mock('@renderer/services/organization', () => ({
  submitTransaction: mocks.submitTransaction,
  getTransactionById: mocks.getTransactionById,
  submitTransactionReview: mocks.submitTransactionReview,
  addObservers: vi.fn(),
}));
// The bytes handed in are already frozen, which is all freezing would produce
vi.mock('@renderer/services/transactionService', () => ({
  freeze: vi.fn(async (bytes: Uint8Array) => bytes),
}));
vi.mock('@renderer/composables/useDraft', () => ({
  default: vi.fn(() => ({ deleteIfNotTemplate: vi.fn().mockResolvedValue(undefined) })),
}));
vi.mock('@renderer/utils/ToastManager', () => ({
  ToastManager: { inject: vi.fn(() => ({ error: mocks.toastError, success: vi.fn() })) },
}));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<object>()),
  assertIsLoggedInOrganization: vi.fn(),
  assertUserLoggedIn: vi.fn(),
}));

const creatorKey = PrivateKey.generateED25519();
const otherDeviceKey = PrivateKey.generateED25519();
const userStore = vi.hoisted(() => ({
  selectedOrganization: { serverUrl: 'https://org.test', userId: 7, userKeys: [] as unknown[] },
  keyPairs: [] as { public_key: string }[],
  personal: { id: 'user-1', useKeychain: false },
}));
vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeNetwork', () => ({
  default: vi.fn(() => ({ network: 'testnet' })),
}));

import OrganizationRequestHandler from '@renderer/components/Transaction/TransactionProcessor/components/OrganizationRequestHandler.vue';
import { TransactionRequest } from '@renderer/components/Transaction/TransactionProcessor';
import { ErrorCodes, ErrorMessages } from '@shared/constants';
import { RequestError } from '@renderer/utils';
import { computeTransactionHash } from '@renderer/utils/sdk';
import { verifyReviewSignature } from '@renderer/utils/reviewerReviewVerification';

const frozenBytes = (nanos = 0) => {
  const client = Client.forTestnet();
  const bytes = new AccountCreateTransaction()
    .setKeyWithoutAlias(PrivateKey.generateED25519().publicKey)
    .setInitialBalance(new Hbar(1))
    .setTransactionId(
      TransactionId.withValidStart(
        AccountId.fromString('0.0.1234'),
        new Timestamp(1_700_000_000, nanos),
      ),
    )
    .freezeWith(client)
    .toBytes();
  client.close();
  return bytes;
};

const reviewer = (userId: number, key: PrivateKey, userKeyId: number) => ({
  userId,
  userKey: { id: userKeyId, publicKey: key.publicKey.toStringRaw() },
  accepted: null,
  note: null,
  signature: null,
  actionedAt: null,
});

// What the organization would answer when asked for the created transaction
const serverStores = (sentBytes: () => Uint8Array) => {
  mocks.submitTransaction.mockImplementation(async () => ({ id: 9, transactionBytes: 'x' }));
  mocks.getTransactionById.mockImplementation(async () => ({
    id: 9,
    transactionHash: mocks.server.hashOverride ?? (await computeTransactionHash(sentBytes())),
    reviewerLists: [
      { id: 1, name: 'A', description: null, threshold: 1, members: mocks.server.reviewers },
    ],
  }));
};

const run = async (bytes: Uint8Array, bytesFactory?: (n: number) => Uint8Array) => {
  const wrapper = mount(OrganizationRequestHandler, { props: { observers: [] } });
  const request = TransactionRequest.fromData({
    transactionKey: {} as never,
    transactionBytes: bytes,
    name: 'n',
    description: '',
    submitManually: false,
    reminderMillisecondsBefore: null,
    bytesFactory,
  });
  await (wrapper.vm as unknown as { handle: (r: unknown) => Promise<void> }).handle(request);
  return wrapper;
};

describe('creator reviews their own transaction after create (real bytes, hashes and signatures)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.values(mocks).forEach(m => typeof m === 'function' && 'mockReset' in m && m.mockReset());
    mocks.server.reviewers = [reviewer(7, creatorKey, 70)];
    mocks.server.hashOverride = null;
    userStore.keyPairs = [{ public_key: creatorKey.publicKey.toStringRaw() }];
    userStore.selectedOrganization.userKeys = [
      { id: 70, publicKey: creatorKey.publicKey.toStringRaw() },
    ];
    mocks.getPasswordAsync.mockResolvedValue('pw');
    mocks.decrypt.mockResolvedValue(creatorKey.toStringDer());
    mocks.submitTransactionReview.mockResolvedValue(undefined);
  });

  test('submits an accept that verifies for the created id and the hash of the bytes that were sent', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);

    const wrapper = await run(bytes);

    expect(mocks.submitTransactionReview).toHaveBeenCalledTimes(1);
    const [serverUrl, id, accepted, note, signatures] = mocks.submitTransactionReview.mock.calls[0];
    expect([serverUrl, id, accepted, note]).toEqual(['https://org.test', 9, true, null]);
    const hash = (await computeTransactionHash(bytes))!;
    const record = {
      ...reviewer(7, creatorKey, 70),
      accepted,
      note,
      signature: signatures[0].signature,
    };
    expect(verifyReviewSignature(9, hash, record)).toBe('verified');
    expect(wrapper.emitted('transaction:submit:success')).toHaveLength(1);
  });

  test('refuses to attest when the server reports a hash that is not the one of the bytes sent', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.server.hashOverride = (await computeTransactionHash(frozenBytes(5)))!;

    const wrapper = await run(bytes);

    // the key was only opened once, to sign the transaction itself; never for the review
    expect(mocks.decrypt).toHaveBeenCalledTimes(1);
    expect(mocks.submitTransactionReview).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('hash'));
    // the transaction itself was created; only the review was skipped
    expect(wrapper.emitted('transaction:submit:success')).toHaveLength(1);
  });

  test('reviews the bytes of the final attempt when a duplicate-id retry rebuilt them', async () => {
    const first = frozenBytes();
    const retried = frozenBytes(333_334);
    let latest = first;
    serverStores(() => latest);
    mocks.submitTransaction
      .mockImplementationOnce(async () => {
        throw new RequestError(ErrorMessages[ErrorCodes.TEX], ErrorCodes.TEX, 400);
      })
      .mockImplementationOnce(async () => {
        latest = retried;
        return { id: 9, transactionBytes: 'x' };
      });

    await run(first, () => retried);

    const [, id, , , signatures] = mocks.submitTransactionReview.mock.calls[0];
    const record = {
      ...reviewer(7, creatorKey, 70),
      accepted: true,
      note: null,
      signature: signatures[0].signature,
    };
    expect(verifyReviewSignature(id, (await computeTransactionHash(retried))!, record)).toBe(
      'verified',
    );
    expect(verifyReviewSignature(id, (await computeTransactionHash(first))!, record)).toBe(
      'invalid',
    );
  });

  test('does not review when the creator is not a reviewer of this transaction', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.server.reviewers = [reviewer(8, creatorKey, 80)];

    await run(bytes);

    expect(mocks.submitTransactionReview).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  test('does not review when the creator already decided', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.server.reviewers = [{ ...reviewer(7, creatorKey, 70), accepted: true, signature: 'aa' }];

    await run(bytes);

    expect(mocks.submitTransactionReview).not.toHaveBeenCalled();
  });

  test("skips quietly when the creator's review key is stored on another device", async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.server.reviewers = [reviewer(7, otherDeviceKey, 71)];

    const wrapper = await run(bytes);

    expect(mocks.submitTransactionReview).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(wrapper.emitted('transaction:submit:success')).toHaveLength(1);
  });

  test('skips the review when the password prompt is dismissed the second time', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.getPasswordAsync.mockResolvedValueOnce('pw').mockResolvedValueOnce(false);

    const wrapper = await run(bytes);

    expect(mocks.submitTransactionReview).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(wrapper.emitted('transaction:submit:success')).toHaveLength(1);
  });

  test('warns, but still reports the transaction created, when the review is rejected by the server', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.submitTransactionReview.mockRejectedValue(new Error('Review phase is over'));

    const wrapper = await run(bytes);

    expect(mocks.toastError).toHaveBeenCalledWith('Review phase is over');
    expect(wrapper.emitted('transaction:submit:success')).toHaveLength(1);
  });

  test('does not submit a review when the key cannot be opened for it (e.g. the cached password expired)', async () => {
    const bytes = frozenBytes();
    serverStores(() => bytes);
    mocks.decrypt
      .mockResolvedValueOnce(creatorKey.toStringDer())
      .mockRejectedValueOnce(new Error('Incorrect password'));

    const wrapper = await run(bytes);

    expect(mocks.submitTransactionReview).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('Incorrect password');
    expect(wrapper.emitted('transaction:submit:success')).toHaveLength(1);
  });
});
