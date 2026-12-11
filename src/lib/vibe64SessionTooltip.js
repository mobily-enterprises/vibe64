import { ref } from "vue";

const VIBE64_SESSION_TOOLTIP_KEY = Symbol("vibe64-session-tooltip");

function createVibe64SessionTooltipState() {
  const suppressedSessionId = ref("");
  // The tab holding the focus Vibe64 placed on a new session's tab (placedVibe64SessionFocus). That focus opens nothing,
  // however late the tooltip's open delay it began ends: the pointer leaving the panel lifts hover suppression, not this
  // (11 Dec 2026: the delay ended after the pointer moved to New session, and the details covered Reload chat). It lasts
  // until the pointer moves onto that tab or the person moves the focus to a tab themselves.
  const placedFocusSessionId = ref("");

  function resumeHover() {
    suppressedSessionId.value = "";
  }

  function trackPointer(event) {
    const sessionId = event.target.closest("[data-vibe64-session-id]")?.dataset.vibe64SessionId;
    if (sessionId && sessionId === placedFocusSessionId.value) placedFocusSessionId.value = "";
    if (suppressedSessionId.value && sessionId !== suppressedSessionId.value) resumeHover();
  }

  // The placed focus also suppresses hover, like selecting the tab: the pointer moving inside it is not a new hover.
  function placeFocus(sessionId) {
    suppressedSessionId.value = sessionId;
    placedFocusSessionId.value = sessionId;
  }

  // The person's own keyboard focus on a tab makes every tab's details available again.
  function personFocus() {
    placedFocusSessionId.value = "";
    resumeHover();
  }

  /** Whether a tab's tooltip may open by itself now, after its hover or focus delay. */
  function opensBySelf(sessionId) {
    return sessionId !== suppressedSessionId.value && sessionId !== placedFocusSessionId.value;
  }

  // Track real pointer movement at the stable panel, not mouseenter/leave on
  // toolbars that are hidden and revealed when the selected session changes.
  return { suppressedSessionId, resumeHover, trackPointer, placeFocus, personFocus, opensBySelf };
}

export { VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState };
