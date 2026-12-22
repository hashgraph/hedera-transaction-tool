import type { KeyPair } from '@prisma/client';
import type { ITransactionFull } from '@shared/interfaces';

import type { IGroupItem } from '@renderer/services/organization/transactionGroup';
import { getTransactionGroupById } from '@renderer/services/organization';
import { reviewTransactionAsCreator } from '@renderer/services/reviewTransactionAsCreator';

const CONCURRENCY = 4;

/**
 * Accepts, on the creator's behalf, every item of a freshly created group where the creator is
 * also a pending reviewer (e.g. auto-assigned), as is done for a single transaction. Items the
 * creator is not a reviewer of, or has no key for on this device, are skipped silently.
 *
 * @returns a message for the user when some items could not be reviewed, otherwise null. Item
 * level problems never throw, so one bad item does not stop the rest.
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

  const group = await getTransactionGroupById(params.serverUrl, params.groupId, true);

  const reviewItem = async (item: IGroupItem) => {
    const problem = await reviewTransactionAsCreator({
      serverUrl: params.serverUrl,
      // The group is fetched with `full`, so each item carries its signers, observers and reviewerLists
      transaction: item.transaction as ITransactionFull,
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
