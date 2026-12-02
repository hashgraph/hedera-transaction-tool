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
const preview = (digest: string, ...ids: number[]): IReviewerPreview => ({
  digest,
  groups: ids.map(id => group(id)),
});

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
    test('never calls the back-end when the feature is off, and never blocks create', async () => {
      const { pending, groups, reviewerDigest } = setup('aa', false);

      await settle();

      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(pending.value).toBe(false);
      expect(groups.value).toEqual([]);
      expect(reviewerDigest.value).toBeNull();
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
    test('holds create (pending) from the moment the form changes, through the debounce, until the answer arrives', async () => {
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

      response.resolve(preview('d1', 1));
      await settle(0);
      expect(pending.value).toBe(false);
    });

    test('asks about the current bytes on the selected network and organization', async () => {
      getPreviewMock.mockResolvedValue(preview('d1'));
      setup('cafe');

      await settle();

      expect(getPreviewMock).toHaveBeenCalledWith(
        'https://org.test',
        'cafe',
        'testnet',
        expect.any(AbortSignal),
      );
    });

    test('exposes the groups and the digest to send on create', async () => {
      getPreviewMock.mockResolvedValue(preview('d1', 2, 1));
      const { groups, reviewerDigest } = setup();

      await settle();

      expect(groups.value.map(g => g.id)).toEqual([2, 1]); // the back-end's order, untouched
      expect(reviewerDigest.value).toBe('d1');
    });

    test('collapses rapid edits into one request for the latest bytes', async () => {
      getPreviewMock.mockResolvedValue(preview('d1'));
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
      getPreviewMock.mockResolvedValue(preview('d1'));
      const { bytesHex } = setup('aa');
      await settle();

      bytesHex.value = 'aa';
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
    });

    test('re-asks on matchKey changes only, sending the latest bytes', async () => {
      getPreviewMock.mockResolvedValue(preview('d1'));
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

    test('clears the groups and digest, without asking, when the form stops being buildable', async () => {
      getPreviewMock.mockResolvedValue(preview('d1', 1));
      const { bytesHex, groups, reviewerDigest, pending } = setup();
      await settle();

      bytesHex.value = null;
      await settle();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      expect(groups.value).toEqual([]);
      expect(reviewerDigest.value).toBeNull();
      expect(pending.value).toBe(false);
    });
  });

  describe('responses arriving out of order', () => {
    test('ignores a slow answer for older bytes that lands after a newer one', async () => {
      const first = deferred<IReviewerPreview>();
      const second = deferred<IReviewerPreview>();
      getPreviewMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const { bytesHex, groups, reviewerDigest } = setup('a1');
      await settle();

      bytesHex.value = 'a2';
      await settle();
      second.resolve(preview('new', 2));
      await settle(0);
      first.resolve(preview('old', 1));
      await settle(0);

      expect(reviewerDigest.value).toBe('new');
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
      getPreviewMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce(preview('ok', 1));
      const { bytesHex, failed, reviewerDigest } = setup('a1');
      await settle();

      bytesHex.value = 'a2';
      await settle();
      first.reject(new Error('aborted'));
      await settle(0);

      expect(failed.value).toBe(false);
      expect(reviewerDigest.value).toBe('ok');
    });
  });

  describe('when the preview fails', () => {
    test('reports it, clears the stale answer, and withholds the digest so create skips the check', async () => {
      getPreviewMock.mockResolvedValueOnce(preview('d1', 1)).mockRejectedValueOnce(new Error('down'));
      const { bytesHex, failed, groups, reviewerDigest, pending } = setup('a1');
      await settle();

      bytesHex.value = 'a2';
      await settle();

      expect(failed.value).toBe(true);
      expect(groups.value).toEqual([]);
      expect(reviewerDigest.value).toBeNull();
      expect(pending.value).toBe(false); // a failed preview must not block create forever
    });

    test('recovers on the next successful preview', async () => {
      getPreviewMock.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(preview('d2', 1));
      const { bytesHex, failed, reviewerDigest } = setup('a1');
      await settle();
      expect(failed.value).toBe(true);

      bytesHex.value = 'a2';
      await settle();

      expect(failed.value).toBe(false);
      expect(reviewerDigest.value).toBe('d2');
    });
  });

  describe('refresh (e.g. after a group or rule was applied elsewhere)', () => {
    test('asks immediately, without waiting out the debounce', async () => {
      getPreviewMock.mockResolvedValue(preview('d1'));
      const { refresh } = setup();
      await settle();
      getPreviewMock.mockClear();

      await refresh();

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
    });

    test('supersedes a pending debounce instead of asking twice for the same edit', async () => {
      getPreviewMock.mockResolvedValue(preview('d1'));
      const { bytesHex, refresh } = setup('a1');
      await settle();
      getPreviewMock.mockClear();

      bytesHex.value = 'a2';
      await nextTick(); // the edit has been noticed and its debounce is now pending
      await refresh(); // asks right away for the new bytes
      await settle(); // the old debounce must not fire a second request

      expect(getPreviewMock).toHaveBeenCalledTimes(1);
      expect(getPreviewMock.mock.calls[0][1]).toBe('a2');
    });

    test('flags "Reviewers updated" only when the answer actually changed', async () => {
      getPreviewMock
        .mockResolvedValueOnce(preview('d1', 1))
        .mockResolvedValueOnce(preview('d1', 1))
        .mockResolvedValueOnce(preview('d2', 1, 2));
      const { refresh, updated, groups } = setup();
      await settle();

      await refresh();
      expect(updated.value).toBe(false); // same digest: nothing to tell the creator

      await refresh();
      expect(updated.value).toBe(true);
      expect(groups.value.map(g => g.id)).toEqual([1, 2]);
    });

    test('does not flag the very first answer as an update', async () => {
      getPreviewMock.mockResolvedValue(preview('d1', 1));
      const { updated } = setup();

      await settle();

      expect(updated.value).toBe(false);
    });

    test('the line goes away once the creator edits the form again', async () => {
      getPreviewMock
        .mockResolvedValueOnce(preview('d1', 1))
        .mockResolvedValueOnce(preview('d2', 2))
        .mockResolvedValueOnce(preview('d2', 2));
      const { bytesHex, refresh, updated } = setup('a1');
      await settle();
      await refresh();
      expect(updated.value).toBe(true);

      bytesHex.value = 'a2';
      await nextTick();

      expect(updated.value).toBe(false);
    });

    test('does nothing when the preview does not apply', async () => {
      const { refresh, groups } = setup(null);

      await refresh();

      expect(getPreviewMock).not.toHaveBeenCalled();
      expect(groups.value).toEqual([]);
    });
  });

  describe('applyConflict (409 on create)', () => {
    test('adopts the current groups and digest from the back-end and flags the update', async () => {
      getPreviewMock.mockResolvedValue(preview('old', 1));
      const { applyConflict, groups, reviewerDigest, updated, pending } = setup();
      await settle();

      applyConflict([group(3)], 'fresh');

      expect(groups.value.map(g => g.id)).toEqual([3]);
      expect(reviewerDigest.value).toBe('fresh');
      expect(updated.value).toBe(true);
      expect(pending.value).toBe(false);
    });

    test('a request still in flight cannot overwrite the conflict answer', async () => {
      const late = deferred<IReviewerPreview>();
      getPreviewMock.mockReturnValue(late.promise);
      const { applyConflict, reviewerDigest } = setup();
      await settle(); // request now in flight

      applyConflict([group(3)], 'fresh');
      late.resolve(preview('stale', 1));
      await settle(0);

      expect(reviewerDigest.value).toBe('fresh');
    });

    test('restores a usable digest after an earlier failure', async () => {
      getPreviewMock.mockRejectedValue(new Error('down'));
      const { applyConflict, failed, reviewerDigest } = setup();
      await settle();
      expect(failed.value).toBe(true);

      applyConflict([group(3)], 'fresh');

      expect(failed.value).toBe(false);
      expect(reviewerDigest.value).toBe('fresh');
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
      response.resolve(preview('d1', 1));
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
