const CREATED_SESSION_FOCUS_TIMEOUT_MS = 2_000;

/** Marks the tab while Vibe64 focuses it: focus() fires focusin before it returns, so the mark is there only then. */
const PLACED_FOCUS_ATTRIBUTE = "data-vibe64-placed-focus";

/**
 * Whether a tab's focus is the one Vibe64 places on a new session's tab (focusCreatedVibe64SessionTab), not one the
 * person moved there: it shows where they are, and the browser draws its keyboard ring (:focus-visible) when the
 * session was created from the keyboard, but it opens nothing over the page.
 * @param {Element} element
 */
function placedVibe64SessionFocus(element) {
  return element.hasAttribute(PLACED_FOCUS_ATTRIBUTE);
}

async function focusCreatedVibe64SessionTab(sessionId = "") {
  const normalizedSessionId = String(sessionId || "").trim();
  if (!normalizedSessionId || typeof document === "undefined") {
    return false;
  }
  const deadline = Date.now() + CREATED_SESSION_FOCUS_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const dialogVisible = [...document.querySelectorAll(".vibe64-assistant-dialog")]
      .some((element) => element.getClientRects().length > 0);
    const target = [...document.querySelectorAll("[data-vibe64-session-id]")]
      .find((element) => (
        element.getAttribute("data-vibe64-session-id") === normalizedSessionId &&
        element.getClientRects().length > 0
      ));
    if (!dialogVisible && target) {
      target.setAttribute(PLACED_FOCUS_ATTRIBUTE, "");
      try {
        target.focus({ preventScroll: true });
      } finally {
        target.removeAttribute(PLACED_FOCUS_ATTRIBUTE);
      }
      return document.activeElement === target;
    }
    await new Promise((resolve) => {
      const schedule = globalThis.requestAnimationFrame || ((callback) => setTimeout(callback, 16));
      schedule(resolve);
    });
  }
  return false;
}

export {
  focusCreatedVibe64SessionTab,
  placedVibe64SessionFocus
};
