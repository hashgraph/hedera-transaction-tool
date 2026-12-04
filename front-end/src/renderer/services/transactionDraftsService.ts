import type { IAdHocReviewers } from '@shared/interfaces';

import { Prisma } from '@prisma/client';

import { commonIPCHandler } from '@renderer/utils';
import { type TransactionDraft } from '@prisma/client';
import { getTransactionType } from '../utils/sdk/transactions';

/* Transaction Drafts Service */

/* Observers and ad-hoc reviewers are stored as JSON on the draft row. Rows saved before these
 * columns existed hold null. */
export interface DraftReviewerData {
  observers?: number[];
  adHocReviewers?: IAdHocReviewers | null;
}

export const serializeDraftReviewerData = (data: DraftReviewerData) => ({
  observers: JSON.stringify(data.observers ?? []),
  adHocReviewers: data.adHocReviewers ? JSON.stringify(data.adHocReviewers) : null,
});

const parseJson = <T>(value: string | null | undefined): T | null => {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
};

export const parseDraftReviewerData = (
  draft: Pick<TransactionDraft, 'observers' | 'adHocReviewers'>,
): { observers: number[]; adHocReviewers: IAdHocReviewers | null } => ({
  observers: parseJson<number[]>(draft.observers) ?? [],
  adHocReviewers: parseJson<IAdHocReviewers>(draft.adHocReviewers),
});

/* Get raw drafts */
export const getDrafts = async (findArgs: Prisma.TransactionDraftFindManyArgs) =>
  commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.getDrafts(findArgs);
  }, 'Failed to fetch transaction drafts');

export const getDraft = async (id: string): Promise<TransactionDraft> =>
  commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.getDraft(id);
  }, `Failed to fetch transaction with id: ${id}`);

export const addDraft = async (
  userId: string,
  transactionBytes: Uint8Array,
  description: string,
  details?: string,
  submitManually = false,
  reviewerData: DraftReviewerData = {},
): Promise<TransactionDraft> => {
  const transactionDraft: Prisma.TransactionDraftUncheckedCreateInput = {
    created_at: new Date(),
    updated_at: new Date(),
    user_id: userId,
    transactionBytes: transactionBytes.toString(),
    type: getTransactionType(transactionBytes),
    description: description || '',
    details: details || null,
    submitManually,
    ...serializeDraftReviewerData(reviewerData),
  };

  return await commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.addDraft(transactionDraft);
  }, 'Failed to add transaction draft');
};

export const updateDraft = async (id: string, draft: Prisma.TransactionDraftUncheckedUpdateInput) =>
  commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.updateDraft(id, draft);
  }, `Failed to fetch transaction with id: ${draft.id}`);

export const deleteDraft = async (id: string) =>
  commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.deleteDraft(id);
  }, `Failed to delete transaction with id: ${id}`);

export const draftExists = async (transactionBytes: Uint8Array) =>
  commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.draftExists(
      transactionBytes.toString(),
    );
  }, `Failed to determine if transaction draft exist`);

/* Returns saved drafts count */
export const getDraftsCount = async (userId: string) =>
  commonIPCHandler(async () => {
    return await window.electronAPI.local.transactionDrafts.getDraftsCount(userId);
  }, 'Failed to get transactions count');
