import type { IReviewerPreviewGroup } from '@shared/interfaces';

import { computed, onScopeDispose, ref, toValue, watch, type MaybeRefOrGetter } from 'vue';

import useNetworkStore from '@renderer/stores/storeNetwork';
import useUserStore from '@renderer/stores/storeUser';

import { getReviewerPreview } from '@renderer/services/organization';

import { isLoggedInOrganization } from '@renderer/utils';

export const REVIEWER_PREVIEW_DEBOUNCE_MS = 500;

/**
 * Live preview of the reviewer groups the back-end would auto-assign to the transaction being
 * created. The back-end owns the matching and the digest: this only asks, keeps the latest
 * answer, and hands the digest back for create.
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
  const digest = ref<string | null>(null);
  const waiting = ref(false); // debounce window: a request is about to start
  const inFlight = ref(false);
  const failed = ref(false);
  // Persistent "Reviewers updated" line: set when the groups changed for a reason other than the
  // creator editing the form (a refresh after a group/rule change, or a 409 on create).
  const updated = ref(false);

  let timer: ReturnType<typeof setTimeout> | null = null;
  let controller: AbortController | null = null;
  let requestId = 0;

  /* Computed */
  const active = computed(
    () => toValue(options.enabled) && isLoggedInOrganization(user.selectedOrganization),
  );
  // The digest to send on create. Null when there is no trustworthy preview to compare against
  // (disabled, form not buildable, or the preview failed), in which case create skips the check.
  const reviewerDigest = computed(() => (failed.value ? null : digest.value));
  // Create must wait while the answer on screen may be out of date.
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
    digest.value = null;
    failed.value = false;
  }

  async function fetchPreview(notifyOnChange: boolean) {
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

      if (notifyOnChange && digest.value !== null && digest.value !== result.digest) {
        updated.value = true;
      }
      groups.value = result.groups;
      digest.value = result.digest;
      failed.value = false;
    } catch {
      if (id !== requestId) return;
      // Not fatal: create still works, just without the stale-preview check.
      groups.value = [];
      digest.value = null;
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
      void fetchPreview(false);
    }, options.debounceMs ?? REVIEWER_PREVIEW_DEBOUNCE_MS);
  }

  /** Re-ask now (no debounce), e.g. after a group or rule was applied elsewhere. */
  async function refresh() {
    if (timer) clearTimeout(timer);
    timer = null;
    await fetchPreview(true);
  }

  /** Adopt the current groups the back-end returned in a 409 on create. */
  function applyConflict(newGroups: IReviewerPreviewGroup[], newDigest: string) {
    cancel();
    groups.value = newGroups;
    digest.value = newDigest;
    failed.value = false;
    updated.value = true;
  }

  /* Watches */
  watch(
    [() => toValue(options.matchKey ?? options.bytesHex), active],
    () => {
      updated.value = false; // the creator is editing; the line described an older answer
      schedule();
    },
    { immediate: true },
  );

  onScopeDispose(cancel);

  return { groups, reviewerDigest, pending, failed, updated, refresh, applyConflict };
}
