import { computed, ref } from "vue";

/**
 * The watches, ongoing assignments and recent operation receipts that
 * Colleague's product read reports, and what their dialogs do: resume or
 * cancel a watch, open an operation's saved target, or prepare a draft that
 * inspects or retries an uncertain or failed operation.
 * @param {object} options
 * @param {import("vue").Ref<object>} options.product
 * @param {import("vue").WritableComputedRef<string>} options.draft
 * @param {(suffix: string, options: object) => Promise<object>} options.requestColleague
 * @param {() => Promise<void>} options.refresh
 * @param {(error: unknown) => void} options.reportFailure
 * @param {import("./colleagueNavigation.js").ColleagueNavigator} options.navigate the host's navigator, resolving with the opened focus
 */
function useColleagueWatchesAndOperations({ product, draft, requestColleague, refresh, reportFailure, navigate }) {
  const watchDetails = ref(false);
  const operationDetails = ref(false);
  const watches = computed(() => (product.value.watches || []).filter((item) => !item.assignmentId && ["active", "pending", "paused"].includes(item.status)));
  const operations = computed(() => product.value.operations || (product.value.operation ? [product.value.operation] : []));
  const assignments = computed(() => (product.value.assignments || []).filter((item) => ["active", "waiting", "needs-user"].includes(item.status)));
  const watchControlCount = computed(() => watches.value.length + assignments.value.length);
  // A watch whose Pause, Resume or Cancel is on its way: a repeat press is the same request, which the server would
  // refuse ("Only an active watch can be paused.") after the first one worked.
  const changingWatches = ref(new Set());
  async function changeWatch(watch, operation) {
    const watchId = watch?.watchId;
    if (changingWatches.value.has(watchId)) return;
    changingWatches.value = new Set(changingWatches.value).add(watchId);
    try {
      await requestColleague(`/watches/${operation}`, { method: "POST", body: { watchId } });
      await refresh();
    } catch (error) { reportFailure(error); } finally {
      const next = new Set(changingWatches.value);
      next.delete(watchId);
      changingWatches.value = next;
    }
  }
  async function openOperationTarget(item) {
    const target = item?.target;
    if (!target?.projectSlug) return reportFailure("This operation target cannot be opened from the current app.");
    try {
      const opened = await navigate({ projectSlug: target.projectSlug,
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
        ...(target.conversationId ? { conversationId: target.conversationId } : {}) });
      if (opened?.projectSlug !== target.projectSlug || target.sessionId && opened.sessionId !== target.sessionId ||
          target.conversationId && opened.conversationId !== target.conversationId) {
        throw new Error("The operation target did not open.");
      }
      operationDetails.value = false;
    } catch (error) { reportFailure(error); }
  }
  function prepareOperationRecovery(item) {
    if (!item?.id || !["failed", "unknown"].includes(item.status)) return false;
    const target = [item.target?.projectSlug, item.target?.sessionId, item.target?.conversationId].filter(Boolean).join(" / ") || "its saved target";
    const recovery = item.status === "unknown"
      ? `Inspect the saved target for the uncertain ${item.label} receipt (${item.id}) at ${target}. Tell me what actually happened. Do not repeat the operation unless inspection proves no effect and I explicitly ask you to continue.`
      : `Recheck the saved target for the failed ${item.label} receipt (${item.id}) at ${target}, then retry only if the operation is still needed and safe. Do not repeat any confirmed side effect.`;
    // What the person has already typed stays: the recovery request follows it on a new paragraph.
    const typed = String(draft.value || "").trimEnd();
    draft.value = typed ? `${typed}\n\n${recovery}` : recovery;
    operationDetails.value = false;
    return true;
  }
  return { watchDetails, operationDetails, changingWatches, watches, operations, assignments, watchControlCount,
    changeWatch, openOperationTarget, prepareOperationRecovery };
}

export { useColleagueWatchesAndOperations };
