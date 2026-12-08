import { describe, expect, test, vi } from 'vitest';
import {
  AccountCreateTransaction,
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  Timestamp,
  TransactionId,
} from '@hiero-ledger/sdk';

import type { ITransactionFull } from '@shared/interfaces';
import {
  buildReviewAttestationMessage,
  verifyReviewSignature,
} from '@renderer/utils/reviewerReviewVerification';

import { uint8ToHex } from '@renderer/utils';
import { computeTransactionHash } from '@renderer/utils/sdk';
import {
  checkReviewHashConsistency,
  getPendingMemberships,
  resolveAvailableReviewKeys,
  signReviewAttestations,
} from '@renderer/services/reviewerReviewService';

const decryptMock = vi.hoisted(() => vi.fn());
vi.mock('@renderer/services/keyPairService', () => ({ decryptPrivateKey: decryptMock }));

const HASH = '0x' + 'ab'.repeat(48);

const buildFrozenBytes = () => {
  const client = Client.forTestnet();
  const bytes = new AccountCreateTransaction()
    .setKeyWithoutAlias(PrivateKey.generateED25519().publicKey)
    .setInitialBalance(new Hbar(1))
    .setTransactionId(
      TransactionId.withValidStart(AccountId.fromString('0.0.1234'), Timestamp.fromDate(new Date())),
    )
    .freezeWith(client)
    .toBytes();
  client.close();
  return bytes;
};

const makeTransaction = (overrides: Partial<ITransactionFull> = {}): ITransactionFull =>
  ({ id: 1, transactionHash: HASH, ...overrides }) as ITransactionFull;

const member = (userId: number, keyId: number | null, accepted: boolean | null = null) => ({
  userId,
  userKey: keyId === null ? null : { id: keyId, publicKey: `pk${keyId}` },
  accepted,
  note: null,
  signature: null,
  actionedAt: null,
});

describe('getPendingMemberships / resolveAvailableReviewKeys', () => {
  const transaction = makeTransaction({
    reviewerLists: [
      { id: 1, name: 'A', description: null, threshold: 1, members: [member(7, 1), member(8, 3)] },
      { id: 2, name: 'B', description: null, threshold: 1, members: [member(7, 1), member(7, 2)] },
      { id: 3, name: 'C', description: null, threshold: 1, members: [member(7, 4, true)] },
    ],
  });

  test('returns only the user\'s undecided memberships', () => {
    expect(getPendingMemberships(transaction, 7)).toHaveLength(3);
  });

  test('dedupes keys and keeps only those stored on this device', () => {
    const keys = resolveAvailableReviewKeys(getPendingMemberships(transaction, 7), [
      { public_key: 'pk1' },
    ]);
    expect(keys).toEqual([{ userKeyId: 1, publicKey: 'pk1' }]);
  });

  test('returns every distinct key when several are available', () => {
    const keys = resolveAvailableReviewKeys(getPendingMemberships(transaction, 7), [
      { public_key: 'pk1' },
      { public_key: 'pk2' },
    ]);
    expect(keys.map(k => k.userKeyId)).toEqual([1, 2]);
  });

  test('treats a transaction from a server without reviewer lists as having nothing pending', () => {
    expect(getPendingMemberships(makeTransaction(), 7)).toEqual([]);
  });

  test('ignores memberships whose key is gone', () => {
    expect(resolveAvailableReviewKeys([member(7, null)], [{ public_key: 'pk1' }])).toEqual([]);
  });
});

describe('signReviewAttestations', () => {
  const sign = async (
    privateKey: PrivateKey,
    publicKey: string,
    accepted: boolean,
    note: string | null,
  ) => {
    decryptMock.mockResolvedValue(privateKey.toStringDer());
    return signReviewAttestations(
      makeTransaction(),
      accepted,
      note,
      [{ userKeyId: 5, publicKey }],
      'personal',
      'pw',
    );
  };

  test('signs the attestation message built from the served hash, once per key', async () => {
    const privateKey = PrivateKey.generateED25519();
    const publicKey = privateKey.publicKey.toStringRaw();
    decryptMock.mockResolvedValue(privateKey.toStringRaw());

    const result = await signReviewAttestations(
      makeTransaction(),
      false,
      'no thanks',
      [{ userKeyId: 5, publicKey }],
      'personal',
      'pw',
    );

    expect(result).toHaveLength(1);
    expect(result[0].userKeyId).toBe(5);
    const message = buildReviewAttestationMessage(1, false, 'no thanks', HASH);
    expect(privateKey.publicKey.verify(message, Buffer.from(result[0].signature, 'hex'))).toBe(true);
  });

  test('signs separately for each key', async () => {
    const first = PrivateKey.generateED25519();
    const second = PrivateKey.generateED25519();
    decryptMock
      .mockResolvedValueOnce(first.toStringDer())
      .mockResolvedValueOnce(second.toStringDer());

    const result = await signReviewAttestations(
      makeTransaction(),
      true,
      null,
      [
        { userKeyId: 1, publicKey: first.publicKey.toStringDer() },
        { userKeyId: 2, publicKey: second.publicKey.toStringDer() },
      ],
      'personal',
      'pw',
    );

    expect(result.map(r => r.userKeyId)).toEqual([1, 2]);
    const message = buildReviewAttestationMessage(1, true, null, HASH);
    expect(first.publicKey.verify(message, Buffer.from(result[0].signature, 'hex'))).toBe(true);
    expect(second.publicKey.verify(message, Buffer.from(result[1].signature, 'hex'))).toBe(true);
  });

  test.each([
    ['ED25519', () => PrivateKey.generateED25519()],
    ['ECDSA', () => PrivateKey.generateECDSA()],
  ])('a signed %s review verifies against its own record', async (_name, generate) => {
    const privateKey = generate();
    const publicKey = privateKey.publicKey.toStringDer();

    for (const [accepted, note] of [[true, null], [false, 'no']] as const) {
      const [signed] = await sign(privateKey, publicKey, accepted, note);
      const record = {
        userId: 7,
        userKey: { id: 5, publicKey },
        accepted,
        note,
        signature: signed.signature,
        actionedAt: null,
      };
      expect(verifyReviewSignature(1, HASH, record)).toBe('verified');
    }
  });

  test('a review signed for one hash does not verify against another', async () => {
    const privateKey = PrivateKey.generateED25519();
    const publicKey = privateKey.publicKey.toStringDer();
    const [signed] = await sign(privateKey, publicKey, true, null);
    const record = {
      userId: 7,
      userKey: { id: 5, publicKey },
      accepted: true,
      note: null,
      signature: signed.signature,
      actionedAt: null,
    };

    expect(verifyReviewSignature(1, '0x' + 'cd'.repeat(48), record)).toBe('invalid');
  });
});

describe('checkReviewHashConsistency', () => {
  const lists = [
    {
      id: 1,
      name: null,
      description: null,
      threshold: 1,
      members: [],
    },
  ];

  test('is consistent when the served hash matches the unsigned bytes', async () => {
    const bytes = buildFrozenBytes();
    const transaction = makeTransaction({
      transactionHash: (await computeTransactionHash(bytes))!,
      unsignedTransactionBytes: uint8ToHex(bytes),
      reviewerLists: lists,
    });
    expect(await checkReviewHashConsistency(transaction)).toBe('consistent');
  });

  test('reports a mismatch when the served hash differs from the unsigned bytes', async () => {
    const transaction = makeTransaction({
      transactionHash: HASH,
      unsignedTransactionBytes: uint8ToHex(buildFrozenBytes()),
      reviewerLists: lists,
    });
    expect(await checkReviewHashConsistency(transaction)).toBe('mismatch');
  });

  test('is unchecked when the server sent no reviewer lists at all', async () => {
    const transaction = makeTransaction({
      unsignedTransactionBytes: uint8ToHex(buildFrozenBytes()),
      reviewerLists: undefined,
    });
    expect(await checkReviewHashConsistency(transaction)).toBe('unchecked');
  });

  test('is unchecked when the transaction has no reviewers', async () => {
    const transaction = makeTransaction({
      unsignedTransactionBytes: uint8ToHex(buildFrozenBytes()),
      reviewerLists: [],
    });
    expect(await checkReviewHashConsistency(transaction)).toBe('unchecked');
  });

  test('is unchecked when the unsigned bytes are missing', async () => {
    const transaction = makeTransaction({ unsignedTransactionBytes: undefined, reviewerLists: lists });
    expect(await checkReviewHashConsistency(transaction)).toBe('unchecked');
  });

  test('is unchecked when the bytes are not frozen (the server froze it itself)', async () => {
    const unfrozen = new AccountCreateTransaction()
      .setKeyWithoutAlias(PrivateKey.generateED25519().publicKey)
      .toBytes();
    const transaction = makeTransaction({
      unsignedTransactionBytes: uint8ToHex(unfrozen),
      reviewerLists: lists,
    });
    expect(await checkReviewHashConsistency(transaction)).toBe('unchecked');
  });
});
