import type { IReviewerPreview, Network } from '@shared/interfaces';

import { axiosWithCredentials, commonRequestHandler } from '@renderer/utils';

const controller = 'transactions';

/* Asks the back-end which reviewer groups creating this transaction would auto-assign. Writes nothing. */
export const getReviewerPreview = (
  serverUrl: string,
  transactionBytes: string,
  network: Network,
  signal?: AbortSignal,
): Promise<IReviewerPreview> =>
  commonRequestHandler(async () => {
    const response = await axiosWithCredentials.post(
      `${serverUrl}/${controller}/reviewer-preview`,
      { transactionBytes, mirrorNetwork: network },
      { signal },
    );

    return response.data as IReviewerPreview;
  }, 'Failed to preview reviewers');
