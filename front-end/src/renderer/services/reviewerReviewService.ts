import type { KeyPair } from '@prisma/client';
import type { ITransactionFull, ITransactionReviewerListMember } from '@shared/interfaces';
import { buildReviewAttestationMessage } from '@renderer/utils/reviewerReviewVerification';

import { hexToUint8Array, uint8ToHex } from '@renderer/utils';
import { computeTransactionHash, getPrivateKey } from '@renderer/utils/sdk';

import { decryptPrivateKey } from '@renderer/services/keyPairService';
import type { IReviewSignature } from '@renderer/services/organization';

/* Reviewer Review Service: finds the user's pending reviews and signs review attestations. Checking
 * a recorded review is `verifyReviewSignature` (shared), against the transaction hash and member
 * key served by the organization, which is trusted for both (see #3194). */

// consistent: the served hash equals the hash of the creator's unsigned bytes.
// mismatch: they differ, so the review data for this transaction can't be trusted.
// unchecked: nothing to compare (no reviewers, or the bytes are missing or not frozen, as when
// the server froze the transaction itself).
// 'checking' is only held by the page while a check is still running; the check itself never
// returns it
export type ReviewHashStatus = 'checking' | 'consistent' | 'mismatch' | 'unchecked';

// Cross-checks the two fields the server sends: the stored hash reviewers sign, and the unsigned
// bytes it was computed from. Both come from the same server, so this catches inconsistency (a bug
// or a partial edit), not a server that changes both.
export const checkReviewHashConsistency = async (
  transaction: ITransactionFull,
): Promise<Exclude<ReviewHashStatus, 'checking'>> => {
  if ((transaction.reviewerLists ?? []).length === 0) return 'unchecked';
  if (!transaction.unsignedTransactionBytes) return 'unchecked';

  const recomputed = await computeTransactionHash(
    hexToUint8Array(transaction.unsignedTransactionBytes),
  );
  if (recomputed === null) return 'unchecked';

  return recomputed === transaction.transactionHash ? 'consistent' : 'mismatch';
};

export interface IReviewSigningKey {
  userKeyId: number;
  publicKey: string;
}

// The current user's memberships that still need a decision.
export const getPendingMemberships = (
  transaction: ITransactionFull,
  userId: number,
): ITransactionReviewerListMember[] =>
  (transaction.reviewerLists ?? [])
    .flatMap(list => list.members)
    .filter(member => member.userId === userId && member.accepted === null);

// One entry per distinct key the user's pending memberships need whose private key is stored on
// this device. Memberships whose key isn't available simply stay pending.
export const resolveAvailableReviewKeys = (
  pending: ITransactionReviewerListMember[],
  localKeyPairs: Pick<KeyPair, 'public_key'>[],
): IReviewSigningKey[] => {
  const local = new Set(localKeyPairs.map(kp => kp.public_key));
  const distinct = new Map<number, IReviewSigningKey>();
  for (const member of pending) {
    if (member.userKey && local.has(member.userKey.publicKey)) {
      distinct.set(member.userKey.id, {
        userKeyId: member.userKey.id,
        publicKey: member.userKey.publicKey,
      });
    }
  }
  return [...distinct.values()];
};

// Signs the attestation message once per key.
export const signReviewAttestations = async (
  transaction: ITransactionFull,
  accepted: boolean,
  note: string | null,
  keys: IReviewSigningKey[],
  personalUserId: string,
  personalPassword: string | null,
): Promise<IReviewSignature[]> => {
  const message = buildReviewAttestationMessage(
    transaction.id,
    accepted,
    note,
    transaction.transactionHash,
  );

  const signatures: IReviewSignature[] = [];
  for (const key of keys) {
    const raw = await decryptPrivateKey(personalUserId, personalPassword, key.publicKey);
    const privateKey = getPrivateKey(key.publicKey, raw);
    signatures.push({ userKeyId: key.userKeyId, signature: uint8ToHex(privateKey.sign(message)) });
  }
  return signatures;
};
