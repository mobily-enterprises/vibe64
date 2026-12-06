const HIDDEN_ATTRIBUTE = "data-v64-hidden";

/**
 * Marks the document's root while the tab is hidden, so the app's global rule
 * pauses every CSS animation until it is visible again. Only visibility
 * counts: a visible window that lost focus keeps its animations.
 * @param {Document | null} [doc]
 * @returns {() => void} Stops following visibility and clears the mark.
 */
function pauseAnimationsWhileHidden(doc = globalThis.document) {
  const root = doc?.documentElement;
  if (!root) return () => {};
  const follow = () => {
    if (doc.hidden) root.setAttribute(HIDDEN_ATTRIBUTE, "");
    else root.removeAttribute(HIDDEN_ATTRIBUTE);
  };
  follow();
  doc.addEventListener("visibilitychange", follow);
  return () => {
    doc.removeEventListener("visibilitychange", follow);
    root.removeAttribute(HIDDEN_ATTRIBUTE);
  };
}

export { pauseAnimationsWhileHidden };
