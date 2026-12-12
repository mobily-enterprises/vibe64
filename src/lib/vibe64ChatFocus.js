// Where focus goes in the Main chat when the control that had it goes away (the background tasks icon or its panel):
// the message box; where it can't take focus (held, or not shown), the composer's first control that can; else the
// working line, made focusable for this (tabindex -1), so focus never falls to the page. Each open session keeps its
// chat in the page, hidden but for the one shown, so only the control's own chat is searched.
const CHAT = ".assistant-conversation";
const MESSAGE_BOX = 'textarea[aria-label="Message AI assistant"]';
const COMPOSER = '[data-vibe64-guide="chat"]';
const WORKING_LINE = "[data-assistant-composer-support]";
const FOCUSABLE = "textarea:not(:disabled), input:not([type='hidden'], :disabled), select:not(:disabled), " +
  "button:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])";

/** Whether an element is shown and can be reached: laid out, and in no inert part. @param {Element | null | undefined} element */
function shown(element) {
  return Boolean(element) && element.getClientRects().length > 0 && !element.closest("[inert]");
}

/**
 * The chat a control is in, where its focus goes, else the whole page. Read while the control is still in the page.
 * @param {Element} control
 * @returns {Element}
 */
function chatOf(control) {
  return control.closest(CHAT) || control.ownerDocument.documentElement;
}

/**
 * Focuses the chat's message box, else the composer's first focusable control, else the working line.
 * @param {Element} chat what chatOf gave
 * @returns {boolean} whether something took focus
 */
function focusChatComposer(chat) {
  const page = chat.ownerDocument;
  const box = chat.querySelector(MESSAGE_BOX);
  const first = [...(chat.querySelector(COMPOSER)?.querySelectorAll(FOCUSABLE) || [])].find(shown);
  for (const target of [box, first]) {
    if (!shown(target) || target.disabled) continue;
    target.focus();
    if (page.activeElement === target) return true;
  }
  const line = [...chat.querySelectorAll(WORKING_LINE)].find(shown);
  if (!line) return false;
  if (!line.hasAttribute("tabindex")) line.setAttribute("tabindex", "-1");
  line.focus();
  return page.activeElement === line;
}

export { chatOf, focusChatComposer, shown };
