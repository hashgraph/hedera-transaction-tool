// @vitest-environment happy-dom
/* Review flow with real crypto end to end. Only the boundaries are faked (decrypting the stored
 * private key, the network call, the stores): real keys sign the real attestation message, the
 * real service/controller builds the submission, and the real verifier checks what was submitted
 * as it would be shown back in the reviewer section. */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  Timestamp,
  TransactionId,
} from '@hiero-ledger/sdk';

import { TransactionStatus, type ITransactionFull } from '@shared/interfaces';
import ReviewTransactionController from '@renderer/pages/TransactionDetails/ReviewTransactionController.vue';
import ReviewerSection from '@renderer/pages/TransactionDetails/components/ReviewerSection.vue';
import { ToastManager } from '@renderer/utils/ToastManager';

const submitMock = vi.hoisted(() => vi.fn());
const decryptMock = vi.hoisted(() => vi.fn());
const callbackMock = vi.hoisted(() => vi.fn());

const userStore = vi.hoisted(() => ({
  personal: { id: 'p1' },
  selectedOrganization: { userId: 7, serverUrl: 'http://org', email: 'me@org.com' },
  keyPairs: [] as { public_key: string }[],
}));

vi.mock('@renderer/caches/AppCache', () => ({
  AppCache: { inject: () => ({ backendTransaction: { forgetTransaction: vi.fn() } }) },
}));
vi.mock('@renderer/stores/storeUser', () => ({ default: vi.fn(() => userStore) }));
vi.mock('@renderer/stores/storeContacts', () => ({
  default: vi.fn(() => ({ getContact: () => undefined })),
}));
vi.mock('@renderer/services/keyPairService', () => ({ decryptPrivateKey: decryptMock }));
vi.mock('@renderer/services/organization', () => ({ submitTransactionReview: submitMock }));
vi.mock('@renderer/utils', async importOriginal => ({
  ...(await importOriginal<object>()),
  assertUserLoggedIn: vi.fn(),
  assertIsLoggedInOrganization: vi.fn(),
}));

import { verifyReviewSignature } from '@renderer/utils/reviewerReviewVerification';
import { computeTransactionHash } from '@renderer/utils/sdk';
import { uint8ToHex } from '@renderer/utils';

const frozenBytes = (nanos: number) => {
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


// A transaction whose stored hash really is the hash of the bytes it serves, as the review check requires
const BYTES = frozenBytes(0);
const HASH = (await computeTransactionHash(BYTES))!;

interface Reviewer {
  userId: number;
  keyId: number;
  privateKey: PrivateKey;
}

const reviewer = (userId: number, keyId: number, privateKey = PrivateKey.generateED25519()) => ({
  userId,
  keyId,
  privateKey,
});

const pendingMember = (r: Reviewer) => ({
  userId: r.userId,
  userKey: { id: r.keyId, publicKey: r.privateKey.publicKey.toStringRaw() },
  accepted: null,
  note: null,
  signature: null,
  actionedAt: null,
});

const makeTransaction = (members: ReturnType<typeof pendingMember>[], hash = HASH) =>
  ({
    id: 5,
    transactionId: '0.0.1@1.0',
    transactionHash: hash,
    unsignedTransactionBytes: uint8ToHex(BYTES),
    status: TransactionStatus.READY_FOR_REVIEW,
    reviewerLists: [{ id: 1, name: 'Treasury', description: null, threshold: 1, members }],
  }) as unknown as ITransactionFull;

const ActionControllerStub = {
  props: ['actionCallback', 'activate'],
  template: '<div />',
};

const mountController = (transaction: ITransactionFull, accepted: boolean) =>
  mount(ReviewTransactionController, {
    props: { transaction, accepted, callback: callbackMock, activate: false },
    global: {
      provide: { [ToastManager.injectKey]: { success: vi.fn(), error: vi.fn() } },
      stubs: {
        ActionController: ActionControllerStub,
        AppModal: { template: '<div><slot /></div>' },
      },
    },
  });

// What the organization would store and serve back for the submitted review
const recordFromSubmission = (
  member: ReturnType<typeof pendingMember>,
  accepted: boolean,
  note: string | null,
  signature: string,
) => ({ ...member, accepted, note, signature });

const review = async (wrapper: ReturnType<typeof mountController>) => {
  await wrapper.setProps({ activate: true });
  await flushPromises();
};

describe('review flow with real signatures', () => {
  beforeEach(() => {
    submitMock.mockReset().mockResolvedValue(undefined);
    callbackMock.mockReset().mockResolvedValue(undefined);
    decryptMock.mockReset();
    userStore.keyPairs = [];
  });

  test.each([
    ['ED25519', () => PrivateKey.generateED25519()],
    ['ECDSA', () => PrivateKey.generateECDSA()],
  ])('an accept signed with a %s key verifies against its stored record', async (_n, generate) => {
    const me = reviewer(7, 1, generate());
    userStore.keyPairs = [{ public_key: me.privateKey.publicKey.toStringRaw() }];
    decryptMock.mockResolvedValue(me.privateKey.toStringDer());
    const transaction = makeTransaction([pendingMember(me)]);

    const wrapper = mountController(transaction, true);
    await review(wrapper);
    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    const [, id, accepted, note, signatures] = submitMock.mock.calls[0];
    expect(signatures).toHaveLength(1);
    const record = recordFromSubmission(pendingMember(me), accepted, note, signatures[0].signature);
    expect(verifyReviewSignature(id, HASH, record)).toBe('verified');
  });

  test('a rejection verifies only with the exact note that was signed', async () => {
    const me = reviewer(7, 1);
    userStore.keyPairs = [{ public_key: me.privateKey.publicKey.toStringRaw() }];
    decryptMock.mockResolvedValue(me.privateKey.toStringDer());

    const wrapper = mountController(makeTransaction([pendingMember(me)]), false);
    await review(wrapper);
    await wrapper.find('[data-testid="textarea-reject-note"]').setValue('  too risky ');
    await wrapper.find('[data-testid="button-confirm-reject-review"]').trigger('click');
    await flushPromises();
    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    const [, id, accepted, note, signatures] = submitMock.mock.calls[0];
    expect(note).toBe('too risky');
    const signature = signatures[0].signature;
    expect(
      verifyReviewSignature(
        id,
        HASH,
        recordFromSubmission(pendingMember(me), accepted, note, signature),
      ),
    ).toBe('verified');
    // Editing the note after the fact, or flipping the vote, breaks the record
    expect(
      verifyReviewSignature(
        id,
        HASH,
        recordFromSubmission(pendingMember(me), false, 'edited', signature),
      ),
    ).toBe('invalid');
    expect(
      verifyReviewSignature(
        id,
        HASH,
        recordFromSubmission(pendingMember(me), true, null, signature),
      ),
    ).toBe('invalid');
  });

  test('signs once per distinct key the user holds, and a key from another device stays pending', async () => {
    const here1 = reviewer(7, 1);
    const here2 = reviewer(7, 2);
    const elsewhere = reviewer(7, 3);
    userStore.keyPairs = [
      { public_key: here1.privateKey.publicKey.toStringRaw() },
      { public_key: here2.privateKey.publicKey.toStringRaw() },
    ];
    decryptMock.mockImplementation(async (_user: string, _pw: string, publicKey: string) =>
      [here1, here2]
        .find(r => r.privateKey.publicKey.toStringRaw() === publicKey)!
        .privateKey.toStringDer(),
    );
    const transaction = makeTransaction([here1, here2, elsewhere, here1].map(pendingMember));

    const wrapper = mountController(transaction, true);
    await review(wrapper);
    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    const signatures = submitMock.mock.calls[0][4] as { userKeyId: number; signature: string }[];
    expect(signatures.map(s => s.userKeyId)).toEqual([1, 2]);
    // each signature belongs to its own key and to nobody else's
    for (const [reviewerKey, other] of [
      [here1, here2],
      [here2, here1],
    ] as const) {
      const signature = signatures.find(s => s.userKeyId === reviewerKey.keyId)!.signature;
      expect(
        verifyReviewSignature(
          5,
          HASH,
          recordFromSubmission(pendingMember(reviewerKey), true, null, signature),
        ),
      ).toBe('verified');
      expect(
        verifyReviewSignature(
          5,
          HASH,
          recordFromSubmission(pendingMember(other), true, null, signature),
        ),
      ).toBe('invalid');
    }
  });

  test('a review does not carry over to a different transaction id or hash', async () => {
    const me = reviewer(7, 1);
    userStore.keyPairs = [{ public_key: me.privateKey.publicKey.toStringRaw() }];
    decryptMock.mockResolvedValue(me.privateKey.toStringDer());

    const wrapper = mountController(makeTransaction([pendingMember(me)]), true);
    await review(wrapper);
    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    const signature = submitMock.mock.calls[0][4][0].signature;
    const record = recordFromSubmission(pendingMember(me), true, null, signature);
    expect(verifyReviewSignature(6, HASH, record)).toBe('invalid');
    expect(verifyReviewSignature(5, '0x' + 'cd'.repeat(48), record)).toBe('invalid');
  });

  test('signing with the wrong password signs nothing and submits nothing', async () => {
    const me = reviewer(7, 1);
    userStore.keyPairs = [{ public_key: me.privateKey.publicKey.toStringRaw() }];
    decryptMock.mockRejectedValue(new Error('Incorrect password'));

    const wrapper = mountController(makeTransaction([pendingMember(me)]), true);
    await review(wrapper);

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')('wrong'),
    ).rejects.toThrow('Incorrect password');
    expect(submitMock).not.toHaveBeenCalled();
    expect(callbackMock).toHaveBeenCalledTimes(1);
  });
});

describe('review is refused when the hash does not match the transaction bytes', () => {
  beforeEach(() => {
    submitMock.mockReset().mockResolvedValue(undefined);
    callbackMock.mockReset().mockResolvedValue(undefined);
    decryptMock.mockReset();
  });

  const withBytes = async (servedBytes: Uint8Array, hashedBytes: Uint8Array) => {
    const me = reviewer(7, 1);
    userStore.keyPairs = [{ public_key: me.privateKey.publicKey.toStringRaw() }];
    decryptMock.mockResolvedValue(me.privateKey.toStringDer());
    return {
      ...makeTransaction([pendingMember(me)], (await computeTransactionHash(hashedBytes))!),
      unsignedTransactionBytes: uint8ToHex(servedBytes),
    } as ITransactionFull;
  };

  test('signs and submits when the served hash is the hash of the served bytes', async () => {
    const bytes = frozenBytes(0);
    const wrapper = mountController(await withBytes(bytes, bytes), true);
    await review(wrapper);

    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);

    expect(submitMock).toHaveBeenCalledTimes(1);
  });

  test('signs nothing and submits nothing when the page clicked through before the check finished', async () => {
    const wrapper = mountController(await withBytes(frozenBytes(0), frozenBytes(1)), true);
    await review(wrapper);

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')(null),
    ).rejects.toThrow('could not be verified');

    expect(decryptMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
    // the page still refreshes so the user sees the current state
    expect(callbackMock).toHaveBeenCalledTimes(1);
  });

  test('signs nothing and submits nothing when there are no unsigned bytes to check the hash against', async () => {
    const bytes = frozenBytes(0);
    const transaction = { ...(await withBytes(bytes, bytes)), unsignedTransactionBytes: null };
    const wrapper = mountController(transaction as unknown as ITransactionFull, true);
    await review(wrapper);

    await expect(
      wrapper.findComponent(ActionControllerStub).props('actionCallback')(null),
    ).rejects.toThrow('could not be verified');

    expect(decryptMock).not.toHaveBeenCalled();
    expect(submitMock).not.toHaveBeenCalled();
  });
});

describe('what the reviewer section shows for real signed records', () => {
  const signedRecord = async (r: Reviewer, accepted: boolean, note: string | null) => {
    userStore.keyPairs = [{ public_key: r.privateKey.publicKey.toStringRaw() }];
    decryptMock.mockResolvedValue(r.privateKey.toStringDer());
    // The signing user is always the logged-in user (id 7); the record is then shown under r's id
    const transaction = makeTransaction([pendingMember({ ...r, userId: 7 })]);
    const wrapper = mountController(transaction, accepted);
    await review(wrapper);
    if (!accepted) {
      await wrapper.find('[data-testid="textarea-reject-note"]').setValue(note!);
      await wrapper.find('[data-testid="button-confirm-reject-review"]').trigger('click');
      await flushPromises();
    }
    await wrapper.findComponent(ActionControllerStub).props('actionCallback')(null);
    const [, , , sentNote, signatures] = submitMock.mock.calls.at(-1)!;
    return recordFromSubmission(pendingMember(r), accepted, sentNote, signatures[0].signature);
  };

  const showSection = async (members: unknown[], hash = HASH) => {
    const transaction = {
      ...makeTransaction([]),
      transactionHash: hash,
      reviewerLists: [{ id: 1, name: 'Treasury', description: null, threshold: 2, members }],
    } as unknown as ITransactionFull;
    const wrapper = mount(ReviewerSection, { props: { transaction, hashStatus: 'consistent' } });
    await flushPromises();
    return wrapper;
  };

  beforeEach(() => {
    submitMock.mockReset().mockResolvedValue(undefined);
    callbackMock.mockReset().mockResolvedValue(undefined);
  });

  test('counts a genuine accept, marks a genuine reject, and leaves a pending member unmarked', async () => {
    const [a, b, c] = [reviewer(1, 11), reviewer(2, 12), reviewer(3, 13)];
    const accepted = await signedRecord(a, true, null);
    const rejected = await signedRecord(b, false, 'no');

    const wrapper = await showSection([accepted, rejected, pendingMember(c)]);

    expect(wrapper.text()).toContain('Treasury (1 of 2)');
    expect(wrapper.findAll('[data-testid="span-checkmark-reviewer"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-testid="span-rejected-reviewer"]')).toHaveLength(1);
    expect(wrapper.text()).not.toContain('Invalid record');
  });

  test('does not count an accept whose record was tampered with (note edited after signing)', async () => {
    const a = reviewer(1, 11);
    const genuine = await signedRecord(a, true, null);

    const wrapper = await showSection([{ ...genuine, note: 'sneaky' }]);

    expect(wrapper.text()).toContain('Treasury (0 of 2)');
    expect(wrapper.text()).toContain('Invalid record');
    expect(wrapper.find('[data-testid="span-checkmark-reviewer"]').exists()).toBe(false);
  });

  test('does not show a forged rejection as a rejection', async () => {
    const a = reviewer(1, 11);
    const genuine = await signedRecord(a, true, null);

    const wrapper = await showSection([{ ...genuine, accepted: false, note: 'forged' }]);

    expect(wrapper.find('[data-testid="span-rejected-reviewer"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Invalid record');
  });

  test('flags records signed for a different hash than the transaction now has', async () => {
    const a = reviewer(1, 11);
    const genuine = await signedRecord(a, true, null);

    const wrapper = await showSection([genuine], '0x' + 'cd'.repeat(48));

    expect(wrapper.text()).toContain('Invalid record');
    expect(wrapper.text()).toContain('Treasury (0 of 2)');
  });

  test('flags a record as unverifiable, not invalid, when the key is no longer on file', async () => {
    const a = reviewer(1, 11);
    const genuine = await signedRecord(a, true, null);

    const wrapper = await showSection([{ ...genuine, userKey: null }]);

    expect(wrapper.text()).toContain('Unverifiable');
    expect(wrapper.text()).not.toContain('Invalid record');
  });
});
