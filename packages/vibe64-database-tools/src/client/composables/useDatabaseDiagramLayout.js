import { onBeforeUnmount, ref, watch } from "vue";

/**
 * The session's shared ERD layout as this workspace shows it. A newer saved revision replaces it while the workspace
 * is active and none of its own saves is pending. Saves run one at a time in order; each shows its layout at once.
 * Each sends the whole layout, so of the saves queued behind one in flight only the newest is sent, and a failed save,
 * if no later save followed, restores the last acknowledged layout. Saves queued for another session, or after the
 * workspace is unmounted, are not sent.
 * @param {{
 *   active: () => boolean,
 *   saveLayout: (layout: Record<string, any>) => Promise<{ layout?: Record<string, any> } | null>,
 *   sessionId: () => string,
 *   state: import("vue").ComputedRef<Record<string, any> | null>
 * }} options
 */
function useDatabaseDiagramLayout({ active, saveLayout, sessionId, state }) {
  const erdLayout = ref({ nodes: [] });
  const diagramSavesPending = ref(0);
  let disposed = false;
  let diagramSaveQueue = Promise.resolve();
  let diagramSaveRevision = 0;
  // The revision each save is sent on: the last this workspace's layout is built on, the one it took from the server or
  // the server acknowledged for its own save. The server refuses a save based on one it no longer holds, so two saves
  // in a row never refuse each other, and one that missed another's change is refused.
  let acknowledgedRevision = 0;
  // The layout a failed save restores: the last the server acknowledged, or this workspace took from it, never one of
  // this workspace's own saves that a newer one replaced before it was sent.
  let acknowledgedLayout = erdLayout.value;

  watch([() => state.value?.layout, active, diagramSavesPending], ([layout, isActive, pending]) => {
    // A newer layout seen while a save is pending is not taken, so neither is its revision: the saves waiting were
    // built without it, and are refused rather than sent over it.
    if (isActive && !pending && layout && layout.revision > (erdLayout.value.revision || 0)) {
      erdLayout.value = layout;
      acknowledgedLayout = layout;
      acknowledgedRevision = Math.max(acknowledgedRevision, layout.revision);
    }
  }, { immediate: true });

  onBeforeUnmount(() => {
    disposed = true;
  });

  /**
   * @param {Record<string, any>} layout
   */
  function saveDiagramLayout(layout) {
    const savedSessionId = sessionId();
    const revision = ++diagramSaveRevision;
    const pending = JSON.parse(JSON.stringify(layout));
    pending.revision = erdLayout.value.revision || 0;
    diagramSavesPending.value += 1;
    erdLayout.value = pending;
    diagramSaveQueue = diagramSaveQueue.catch(() => null).then(async () => {
      try {
        // A newer save queued since holds the whole layout this one would send.
        if (disposed || sessionId() !== savedSessionId || revision !== diagramSaveRevision) return;
        pending.revision = acknowledgedRevision;
        const result = await saveLayout(pending);
        if (result?.layout?.revision > acknowledgedRevision) acknowledgedRevision = result.layout.revision;
        if (result?.layout && !disposed && sessionId() === savedSessionId) acknowledgedLayout = result.layout;
        if (!disposed && sessionId() === savedSessionId && revision === diagramSaveRevision) {
          erdLayout.value = acknowledgedLayout;
        }
      } catch {
        // The command owns failure feedback; restore the last acknowledged layout.
        if (!disposed && sessionId() === savedSessionId && revision === diagramSaveRevision) {
          erdLayout.value = acknowledgedLayout;
        }
      } finally {
        diagramSavesPending.value -= 1;
      }
    });
    return diagramSaveQueue;
  }

  return {
    erdLayout,
    saveDiagramLayout
  };
}

export { useDatabaseDiagramLayout };
