import { type ITransaction, type IUserKey } from '@shared/interfaces';

import { Transaction as SDKTransaction } from '@hiero-ledger/sdk';

import { flattenKeyList } from '../../services/keyPairService';
import type { AppCache } from '@renderer/caches/AppCache';
import type { ConnectedOrganization, LoggedInOrganization } from '@renderer/types';
import { hexToUint8Array } from '@renderer/utils';
import { isSignableStatus } from '@renderer/utils/transactionStatusGuards';

export * from './account-create-transaction.model';
export * from './account-update-transaction.model';
export * from './account-delete-transaction.model';
export * from './approve-allowance-transaction.model';
export * from './file-create-transaction.model';
export * from './file-append-transaction.model';
export * from './file-update-transaction.model';
export * from './freeze-transaction.model';
export * from './registered-node-create-transaction.model';
export * from './registered-node-update-transaction.model';
export * from './registered-node-delete-transaction.model';
export * from './system-delete-transaction.model';
export * from './transaction-factory';
export * from './transaction.model';
export * from './transfer-transaction.model';

export const COUNCIL_ACCOUNTS = ['0.0.2', '0.0.50', '0.0.55'];

/* Raw public keys the transaction requires, whether or not they have already signed */
const getRequiredPublicKeys = async (
  transaction: SDKTransaction,
  organization: ConnectedOrganization | null,
  mirrorNodeLink: string,
  appCache: AppCache,
): Promise<Set<string>> => {
  const requiredKeys = await appCache.computeSignatureKey(
    transaction,
    organization,
    mirrorNodeLink,
  );

  const required = new Set<string>();
  requiredKeys.signatureKeys.forEach(key =>
    flattenKeyList(key).forEach(flatKey => required.add(flatKey.toStringRaw())),
  );
  return required;
};

/* Returns only users PK required to sign */
export const usersPublicRequiredToSign = async (
  transaction: SDKTransaction,
  userKeys: IUserKey[],
  mirrorNodeLink: string,
  appCache: AppCache,
  organization: ConnectedOrganization | null,
): Promise<string[]> => {
  const publicKeysRequired: Set<string> = new Set<string>();

  /* Ensures the user keys are passed */
  if (userKeys.length === 0) return [];

  /* Transaction signers' public keys */
  const signerPublicKeys = new Set([...transaction._signerPublicKeys]);

  const requiredKeys = await getRequiredPublicKeys(
    transaction,
    organization,
    mirrorNodeLink,
    appCache,
  );
  const requiredUnsignedKeys = new Set([...requiredKeys].filter(key => !signerPublicKeys.has(key)));

  userKeys.forEach(userKey => {
    if (requiredUnsignedKeys.has(userKey.publicKey)) {
      publicKeysRequired.add(userKey.publicKey);
    }
  });

  return [...publicKeysRequired];
};

export const isSignableTransaction = async (
  tx: ITransaction,
  mirrorNodeLink: string,
  appCache: AppCache,
  organization: ConnectedOrganization & LoggedInOrganization,
): Promise<boolean> => {
  let result: boolean;
  if (isSignableStatus(tx.status)) {
    const transactionBytes = hexToUint8Array(tx.transactionBytes);
    try {
      const sdkTransaction = SDKTransaction.fromBytes(transactionBytes);
      const usersPublicKeys = await usersPublicRequiredToSign(
        sdkTransaction,
        organization.userKeys,
        mirrorNodeLink,
        appCache,
        organization,
      );
      result = usersPublicKeys.length > 0;
    } catch {
      result = false;
    }
  } else {
    result = false;
  }
  return result;
};

/**
 * Whether one of the user's keys is among the keys the transaction requires, whether or not it
 * has already signed. Unlike isSignableTransaction this ignores status and existing signatures, so
 * it separates users who are signers of the transaction from everyone else who can see it
 * (creator, observers, reviewers).
 */
export const isRequiredSigner = async (
  tx: ITransaction,
  mirrorNodeLink: string,
  appCache: AppCache,
  organization: ConnectedOrganization & LoggedInOrganization,
): Promise<boolean> => {
  if (organization.userKeys.length === 0) return false;

  try {
    const required = await getRequiredPublicKeys(
      SDKTransaction.fromBytes(hexToUint8Array(tx.transactionBytes)),
      organization,
      mirrorNodeLink,
      appCache,
    );

    return organization.userKeys.some(userKey => required.has(userKey.publicKey));
  } catch {
    return false;
  }
};
