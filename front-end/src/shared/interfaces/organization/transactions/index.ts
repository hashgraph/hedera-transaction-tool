import { SignatureMap } from '@hiero-ledger/sdk';

import type { ITransactionObserverUserId } from '../observers';
import type { ITransactionSignerUserKey } from '../signers';
import { type SignerTool } from '../signers';

export enum BackEndTransactionType {
  ACCOUNT_CREATE = 'ACCOUNT CREATE',
  ACCOUNT_UPDATE = 'ACCOUNT UPDATE',
  ACCOUNT_DELETE = 'ACCOUNT DELETE',
  ACCOUNT_ALLOWANCE_APPROVE = 'ACCOUNT ALLOWANCE APPROVE',
  FILE_CREATE = 'FILE CREATE',
  FILE_APPEND = 'FILE APPEND',
  FILE_UPDATE = 'FILE UPDATE',
  FILE_DELETE = 'FILE DELETE',
  FREEZE = 'FREEZE',
  SYSTEM_DELETE = 'SYSTEM DELETE',
  SYSTEM_UNDELETE = 'SYSTEM UNDELETE',
  TRANSFER = 'TRANSFER',
  NODE_CREATE = 'NODE CREATE',
  NODE_UPDATE = 'NODE UPDATE',
  NODE_DELETE = 'NODE DELETE',
  REGISTERED_NODE_CREATE = 'REGISTERED NODE CREATE',
  REGISTERED_NODE_UPDATE = 'REGISTERED NODE UPDATE',
  REGISTERED_NODE_DELETE = 'REGISTERED NODE DELETE',
  CONTRACT_EXECUTE = 'CONTRACT EXECUTE',
}

// Hand-copies the same label strings as HederaSchema's TransactionTypeLabels (keyed here by
// BackEndTransactionType instead of the raw protocol TransactionType, since a few values like
// REGISTERED_NODE_CREATE are app-specific and have no raw-type equivalent). Candidate to be
// composed from TransactionTypeLabels + " Transaction" wherever a raw-type equivalent exists,
// instead of maintaining this list by hand.
export const TransactionTypeName = {
  [BackEndTransactionType.ACCOUNT_CREATE]: 'Account Create Transaction',
  [BackEndTransactionType.ACCOUNT_UPDATE]: 'Account Update Transaction',
  [BackEndTransactionType.ACCOUNT_DELETE]: 'Account Delete Transaction',
  [BackEndTransactionType.ACCOUNT_ALLOWANCE_APPROVE]: 'Account Allowance Approve Transaction',
  [BackEndTransactionType.FILE_CREATE]: 'File Create Transaction',
  [BackEndTransactionType.FILE_APPEND]: 'File Append Transaction',
  [BackEndTransactionType.FILE_UPDATE]: 'File Update Transaction',
  [BackEndTransactionType.FILE_DELETE]: 'File Delete Transaction',
  [BackEndTransactionType.FREEZE]: 'Freeze Transaction',
  [BackEndTransactionType.SYSTEM_DELETE]: 'System Delete Transaction',
  [BackEndTransactionType.SYSTEM_UNDELETE]: 'System Undelete Transaction',
  [BackEndTransactionType.TRANSFER]: 'Transfer Transaction',
  [BackEndTransactionType.NODE_CREATE]: 'Node Create Transaction',
  [BackEndTransactionType.NODE_UPDATE]: 'Node Update Transaction',
  [BackEndTransactionType.NODE_DELETE]: 'Node Delete Transaction',
  [BackEndTransactionType.REGISTERED_NODE_CREATE]: 'Registered Node Create Transaction',
  [BackEndTransactionType.REGISTERED_NODE_UPDATE]: 'Registered Node Update Transaction',
  [BackEndTransactionType.REGISTERED_NODE_DELETE]: 'Registered Node Delete Transaction',
  [BackEndTransactionType.CONTRACT_EXECUTE]: 'Contract Execute Transaction',
};

export enum TransactionStatus {
  NEW = 'NEW', // unused
  CANCELED = 'CANCELED',
  REJECTED = 'REJECTED',
  READY_FOR_REVIEW = 'READY FOR REVIEW',
  WAITING_FOR_SIGNATURES = 'WAITING FOR SIGNATURES',
  WAITING_FOR_EXECUTION = 'WAITING FOR EXECUTION',
  EXECUTED = 'EXECUTED',
  FAILED = 'FAILED',
  EXPIRED = 'EXPIRED',
  ARCHIVED = 'ARCHIVED',
}

export interface ITransactionReviewerListMember {
  userId: number;
  /** The key the review signature was made with; null if no longer available. */
  userKey: { id: number; publicKey: string } | null;
  accepted: boolean | null;
  note: string | null;
  /** Hex signature over the review attestation message; null until the member reviews. */
  signature: string | null;
  actionedAt: string | null;
}

export interface ITransactionReviewerList {
  id: number;
  name: string | null;
  description: string | null;
  threshold: number;
  members: ITransactionReviewerListMember[];
}

export interface ITransaction {
  id: number;
  name: string;
  transactionId: string;
  type: BackEndTransactionType;
  description: string;
  /** Hash stored when the transaction was created ("0x" + hex); reviewers sign it in their attestation. */
  transactionHash: string;
  transactionBytes: string;
  /** Bytes as created, before any signatures; `signature` is made over these. Not sent by older servers. */
  unsignedTransactionBytes?: string;
  status: TransactionStatus;
  statusCode?: number;
  signature: string;
  validStart: string;
  isManual: boolean;
  cutoffAt?: string;
  createdAt: string;
  executedAt?: string;
  updatedAt: string;
  mirrorNetwork: string;
  creatorKeyId: number;
  creatorId: number;
  creatorEmail: string;
  groupItem?: IGroupItem;
  hasRejection?: boolean;
  hasPendingReview?: boolean;
}

export interface ITransactionFull extends ITransaction {
  signers: ITransactionSignerUserKey[];
  observers: ITransactionObserverUserId[];
  reviewerLists?: ITransactionReviewerList[];
}

export interface IGroupItem {
  seq: number;
  transactionId: number;
  groupId: number;
  transaction: ITransaction;
  group?: IGroup;
}

export interface IGroup {
  id: number;
  description: string;
  atomic: boolean;
  sequential: boolean;
  createdAt: Date;
  groupItems: IGroupItem[];
}

/** Request/Response DTOs */
export interface ISignatureImport {
  id: number; // Database ID of the transaction to which the signatures belong. In a bulk transaction (File Append with multiple transactions inside), this ID refers to the parent transaction.
  signatureMap: SignatureMap;
  tool?: SignerTool;
}

export interface SignatureImportResultDto {
  id: number; // The database ID of the transaction
  error?: string;
}

export const MAX_TRANSACTION_DESCRIPTION_LENGTH = 256;
export const MAX_TRANSACTION_GROUP_DESCRIPTION_LENGTH = 4000;
