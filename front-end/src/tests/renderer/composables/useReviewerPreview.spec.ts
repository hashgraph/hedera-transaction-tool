// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';

import type { IReviewerPreview, IReviewerPreviewGroup } from '@shared/interfaces';

import useReviewerPreview, {
  REVIEWER_PREVIEW_DEBOUNCE_MS,
} from '@renderer/composables/useReviewerPreview';
import { getReviewerPreview } from '@renderer/services/organization';

const orgState = vi.hoisted(() => ({
  org: null as null | Record<string, unknown>,
}));

vi.mock('@renderer/stores/storeUser', () => ({
  default: () => ({
    get selectedOrganization() {
      return orgState.org;
    },
  }),
}));
vi.mock('@renderer/stores/storeNetwork', () => ({ default: () => ({ network: 'testnet' }) }));
vi.mock('@renderer/services/organization', () => ({ getReviewerPreview: vi.fn() }));

const loggedInOrg = {
  isLoading: false,
  isServerActive: true,
  loginRequired: false,
  serverUrl: 'https://org.test',
};

const group = (id: number, name = `G${id}`): IReviewerPreviewGroup => ({
  id,
  name,
  description: null,
  threshold: 1,
  members: [{ userId: id, userKeyId: id * 10 }],
});
const preview = (...ids: number[]): IReviewerPreview => ({ groups: ids.map(id => group(id)) });

const getPreviewMock = vi.mocked(getReviewerPreview);

// A promise the test resolves by hand, to control response ordering.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(initialBytes: string | null = 'aa', enabled = true) {
  const bytesHex = ref<string | null>(initialBytes);
  const scope = effectScope();
  const result = scope.run(() => useReviewerPreview({ bytesHex, enabled }))!;
  return { bytesHex, scope, ...result };
}

const settle = async (ms = REVIEWER_PREVIEW_DEBOUNCE_MS) => {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
};

describe('useReviewerPreview', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    orgState.org = { ...loggedInOrg };
    getPreviewMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('when it does not apply', () => {
    test('never calls the back-end when the feature is off', async () => {
      const { pending, groups } = setup('aa', false);

      await settle();

      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(pending.value).toBe(false);
      expect(groups.value).toEqual([]);
    });

    test('never calls the back-end when not logged in to an organization', async () => {
      orgState.org = null;
      const { pending } = setup();

      await settle();

      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(pending.value).toBe(false);
    });

    test('does not call the back-end while the form cannot build a transaction yet', async () => {
      const { pending } = setup(null);

      await settle();

      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(pending.value).toBe(false);
    });
  });

  describe('asking the back-end', () => {
    test('is pending from the moment the form changes, through the debounce, until the answer arrives', async () => {
      const response = deferred<IReviewerPreview>();
      getPreviewMock.mockReturnValue(response.promise);
      const { pending } = setup();

      expect(pending.value).toBe(true); // waiting out the debounce
      await settle(REVIEWER_PREVIEW_DEBOUNCE_MS - 1);
      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(pending.value).toBe(true);

      await settle(1);
      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      expect(pending.value).toBe(true); // request in flight

      response.resolve(preview(1));
      await settle(0);
      expect(pending.value).toBe(false);
    });

    test('asks about the current bytes on the selected network and organization', async () => {
      getPreviewMock.mockResolvedValue(preview());
      setup('cafe');

      await settle();

      expect(getPreviewMock).toHaveBeenCalledWith(
        'https://org.test',
        'cafe',
        'testnet',
        expect.any(AbortSignal),
      );
    });

    test('exposes the groups in the back-end\'s order', async () => {
      getPreviewMock.mockResolvedValue(preview(2, 1));
      const { groups } = setup();

      await settle();

      expect(groups.value.map(g => g.id)).toEqual([2, 1]); // untouched
    });

    test('collapses rapid edits into one request for the latest bytes', async () => {
      getPreviewMock.mockResolvedValue(preview());
      const { bytesHex } = setup('a1');

      await settle(200);
      bytesHex.value = 'a2';
      await settle(200);
      bytesHex.value = 'a3';
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      expect(getPreviewMock.mock.calls[0][1]).toBe('a3');
    });

    test('does not ask again when the bytes are unchanged', async () => {
      getPreviewMock.mockResolvedValue(preview());
      const { bytesHex } = setup('aa');
      await settle();

      bytesHex.value = 'aa';
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
    });

    test('re-asks on matchKey changes only, sending the latest bytes', async () => {
      getPreviewMock.mockResolvedValue(preview());
      const bytesHex = ref<string | null>('a1');
      const matchKey = ref<string | null>('k1');
      const scope = effectScope();
      scope.run(() => useReviewerPreview({ bytesHex, matchKey, enabled: true }));
      await settle();
      expect(getPreviewMock).toHaveBeenCalledTimes(1);

      bytesHex.value = 'a2'; // e.g. a valid-start tick: same key, new bytes
      await settle();
      expect(getPreviewMock).toHaveBeenCalledTimes(1);

      bytesHex.value = 'a3';
      matchKey.value = 'k2';
      await settle();
      expect(getPreviewMock).toHaveBeenCalledTimes(2);
      expect(getPreviewMock.mock.calls[1][1]).toBe('a3');
      scope.stop();
    });

    test('clears the groups, without asking, when the form stops being buildable', async () => {
      getPreviewMock.mockResolvedValue(preview(1));
      const { bytesHex, groups, pending } = setup();
      await settle();

      bytesHex.value = null;
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      expect(groups.value).toEqual([]);
      expect(pending.value).toBe(false);
    });
  });

  describe('responses arriving out of order', () => {
    test('ignores a slow answer for older bytes that lands after a newer one', async () => {
      const first = deferred<IReviewerPreview>();
      const second = deferred<IReviewerPreview>();
      getPreviewMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const { bytesHex, groups } = setup('a1');
      await settle();

      bytesHex.value = 'a2';
      await settle();
      second.resolve(preview(2));
      await settle(0);
      first.resolve(preview(1));
      await settle(0);

      expect(groups.value.map(g => g.id)).toEqual([2]);
    });

    test('aborts the superseded request', async () => {
      getPreviewMock.mockReturnValue(deferred<IReviewerPreview>().promise);
      const { bytesHex } = setup('a1');
      await settle();
      const firstSignal = getPreviewMock.mock.calls[0][3] as AbortSignal;

      bytesHex.value = 'a2';
      await settle();

      expect(firstSignal.aborted).toBe(true);
    });

    test('a late failure of an older request does not clobber a newer success', async () => {
      const first = deferred<IReviewerPreview>();
      getPreviewMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(preview(1));
      const { bytesHex, failed, groups } = setup('a1');
      await settle();

      bytesHex.value = 'a2';
      await settle();
      first.reject(new Error('aborted'));
      await settle(0);

      expect(failed.value).toBe(false);
      expect(groups.value.map(g => g.id)).toEqual([1]);
    });
  });

  describe('when the preview fails', () => {
    test('reports it and clears the stale answer', async () => {
      getPreviewMock.mockResolvedValueOnce(preview(1)).mockRejectedValueOnce(new Error('down'));
      const { bytesHex, failed, groups, pending } = setup('a1');
      await settle();

      bytesHex.value = 'a2';
      await settle();

      expect(failed.value).toBe(true);
      expect(groups.value).toEqual([]);
      expect(pending.value).toBe(false); // a failed preview is not left waiting
    });

    test('recovers on the next successful preview', async () => {
      getPreviewMock.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(preview(1));
      const { bytesHex, failed, groups } = setup('a1');
      await settle();
      expect(failed.value).toBe(true);

      bytesHex.value = 'a2';
      await settle();

      expect(failed.value).toBe(false);
      expect(groups.value.map(g => g.id)).toEqual([1]);
    });
  });

  describe('lifecycle', () => {
    test('cancels the pending request and applies nothing once the scope is disposed', async () => {
      const response = deferred<IReviewerPreview>();
      getPreviewMock.mockReturnValue(response.promise);
      const { scope, groups } = setup();
      await settle();
      const signal = getPreviewMock.mock.calls[0][3] as AbortSignal;

      scope.stop();
      response.resolve(preview(1));
      await settle(0);

      expect(signal.aborted).toBe(true);
      expect(groups.value).toEqual([]);
    });

    test('does not fire a debounced request after the scope is disposed', async () => {
      const { scope } = setup();

      scope.stop();
      await settle();

      expect(getPreviewMock).not.toHaveBeenCalled();
    });
  });
});
