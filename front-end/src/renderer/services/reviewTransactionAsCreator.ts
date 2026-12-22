import type { KeyPair } from '@prisma/client';
import type { ITransactionFull } from '@shared/interfaces';

import { submitTransactionReview } from '@renderer/services/organization';
import {
  getPendingMemberships,
  resolveAvailableReviewKeys,
  signReviewAttestations,
} from '@renderer/services/reviewerReviewService';
import { computeTransactionHash } from '@renderer/utils/sdk';

/**
 * Accepts a just created transaction on the creator's behalf when they are also a pending
 * reviewer (e.g. auto-assigned). The attestation covers the server-assigned id, so this can only
 * run after create returns. Not being a pending reviewer, or having no key on this device, is not
 * a problem and is skipped silently.
 *
 * @returns a message for the user when the review could not be done, otherwise null. Never throws.
 */
export async function reviewTransactionAsCreator(params: {
  serverUrl: string;
  // As fetched after create, with its reviewerLists
  transaction: ITransactionFull;
  organizationUserId: number;
  personalUserId: string;
  personalPassword: string | null;
  keyPairs: Pick<KeyPair, 'public_key'>[];
  sentBytes: Uint8Array | undefined;
}): Promise<string | null> {
  try {
    const created = params.transaction;
    const pending = getPendingMemberships(created, params.organizationUserId);
    if (pending.length === 0) return null;

    const available = resolveAvailableReviewKeys(pending, params.keyPairs);
    if (available.length === 0) return null;

    // Only attest to the transaction that was sent, not whatever the server now reports
    if (
      !params.sentBytes ||
      (await computeTransactionHash(params.sentBytes)) !== created.transactionHash
    ) {
      return 'Skipped your review: the transaction hash returned by the server differs';
    }

    const signatures = await signReviewAttestations(
      created,
      true,
      null,
      available,
      params.personalUserId,
      params.personalPassword,
    );
    await submitTransactionReview(params.serverUrl, created.id, true, null, signatures);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'Skipped your review: unexpected error';
  }
}
