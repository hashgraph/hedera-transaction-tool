import type { KeyPair } from '@prisma/client';
import type { IGroupItemFull } from '@renderer/services/organization/transactionGroup';
import { getTransactionGroupById } from '@renderer/services/organization';
import { reviewTransactionAsCreator } from '@renderer/services/reviewTransactionAsCreator';

const CONCURRENCY = 4;

/**
 * Accepts, on the creator's behalf, every item of a freshly created group where the creator is
 * also a pending reviewer (e.g. auto-assigned), as is done for a single transaction. Items the
 * creator is not a reviewer of, or has no key for on this device, are skipped silently.
 *
 * @returns a message for the user when the group or some items could not be reviewed, otherwise
 * null. Never throws, so one bad item does not stop the rest and the created group is not
 * reported as a failed submission.
 *
 * @param sentBytes the bytes sent for each item, indexed by the item's seq
 */
export async function reviewGroupAsCreator(params: {
  serverUrl: string;
  groupId: number;
  organizationUserId: number;
  personalUserId: string;
  personalPassword: string | null;
  keyPairs: Pick<KeyPair, 'public_key'>[];
  sentBytes: Uint8Array[];
}): Promise<string | null> {
  let problems = 0;

  // The group already exists, so a failed fetch must not look like a failed submission
  let group;
  try {
    group = await getTransactionGroupById(params.serverUrl, params.groupId, true);
  } catch {
    return 'Could not load the new group to review it for you. You can review its transactions from the group page.';
  }

  const reviewItem = async (item: IGroupItemFull) => {
    const problem = await reviewTransactionAsCreator({
      serverUrl: params.serverUrl,
      transaction: item.transaction,
      organizationUserId: params.organizationUserId,
      personalUserId: params.personalUserId,
      personalPassword: params.personalPassword,
      keyPairs: params.keyPairs,
      sentBytes: params.sentBytes[item.seq],
    });
    if (problem) problems++;
  };

  const queue = [...group.groupItems];
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        await reviewItem(item);
      }
    }),
  );

  return problems === 0
    ? null
    : `Skipped your review of ${problems} transaction${problems === 1 ? '' : 's'} in the group. You can review them from the group page.`;
}
