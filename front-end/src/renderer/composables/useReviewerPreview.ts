import type { IReviewerPreviewGroup } from '@shared/interfaces';

import { computed, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';

import useNetworkStore from '@renderer/stores/storeNetwork';
import useUserStore from '@renderer/stores/storeUser';

import { getReviewerPreview } from '@renderer/services/organization';

import { isLoggedInOrganization } from '@renderer/utils';
import { createLogger } from '@renderer/utils/logger';

const logger = createLogger('renderer.composable.reviewerPreview');

export const REVIEWER_PREVIEW_DEBOUNCE_MS = 500;

/**
 * Live preview of the reviewer groups the back-end would auto-assign to the transaction being
 * created. Informational only: the back-end owns the matching, and create never depends on what
 * was previewed. This only asks and keeps the latest answer.
 *
 * `bytesHex` is the transaction as it would be submitted, or null while the form can't build
 * one yet; the latest value is what gets sent. `matchKey` decides when to re-ask: it should only
 * change when something the back-end matches on changes (type, fee payer, entities), not on every
 * byte (valid start ticks, memo, fee). It defaults to the bytes themselves. A change re-asks after
 * a short debounce; an identical key never re-asks.
 */
export default function useReviewerPreview(options: {
  bytesHex: MaybeRefOrGetter<string | null>;
  matchKey?: MaybeRefOrGetter<string | null>;
  enabled: MaybeRefOrGetter<boolean>;
  debounceMs?: number;
}) {
  const user = useUserStore();
  const network = useNetworkStore();

  /* State */
  const groups = ref<IReviewerPreviewGroup[]>([]);
  const waiting = ref(false); // debounce window: a request is about to start
  const inFlight = ref(false);
  const failed = ref(false);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let requestId = 0;

  /* Computed */
  const active = computed(
    () => toValue(options.enabled) && isLoggedInOrganization(user.selectedOrganization),
  );
  // The answer on screen may be out of date (debouncing or in flight).
  const pending = computed(() => waiting.value || inFlight.value);

  /* Functions */
  function cancel() {
    if (timer) clearTimeout(timer);
    timer = null;
    controller?.abort();
    controller = null;
    requestId++; // anything still in flight is now stale
    waiting.value = false;
    inFlight.value = false;
  }

  function clear() {
    groups.value = [];
    failed.value = false;
  }

  async function fetchPreview() {
    const bytesHex = toValue(options.bytesHex);
    if (!active.value || !bytesHex || !isLoggedInOrganization(user.selectedOrganization)) {
      cancel();
      clear();
      return;
    }

    controller?.abort();
    controller = new AbortController();
    const id = ++requestId;
    waiting.value = false;
    inFlight.value = true;

    try {
      const result = await getReviewerPreview(
        user.selectedOrganization.serverUrl,
        bytesHex,
        network.network,
        controller.signal,
      );
      if (id !== requestId) return; // a newer request or cancel superseded this one

      groups.value = result.groups;
      failed.value = false;
    } catch (error) {
      if (id !== requestId) return; // aborted by a newer request or cancel: expected, not a failure
      logger.warn('Reviewer preview request failed', { error });
      // Not fatal: the preview is informational, create works without it.
      groups.value = [];
      failed.value = true;
    } finally {
      if (id === requestId) inFlight.value = false;
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    if (!active.value || !toValue(options.bytesHex)) {
      cancel();
      clear();
      return;
    }
    waiting.value = true;
    timer = setTimeout(() => {
      timer = null;
      void fetchPreview();
    }, options.debounceMs ?? REVIEWER_PREVIEW_DEBOUNCE_MS);
  }

  /* Watches */
  watch([() => toValue(options.matchKey ?? options.bytesHex), active], schedule, {
    immediate: true,
  });

  onScopeDispose(cancel);

  return { groups, pending, failed };
}
