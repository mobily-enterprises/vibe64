// The one way browser code copies text, the app's and its packages' alike. Browsers offer navigator.clipboard only on
// secure pages (https or localhost), so where it is missing the text goes through a hidden field and the page's copy
// command instead. A refusal throws: each copy button tells the person, so a copy that did not happen never looks done.

function fallbackCopyText(value) {
  if (typeof document === "undefined") {
    return false;
  }
  // Selecting the hidden field takes focus; the control the person pressed gets it back.
  const previousFocus = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "readonly");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.append(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  // activeElement is null only when the page has no focused element at all.
  if (previousFocus) previousFocus.focus({ preventScroll: true });
  return copied;
}

/**
 * Puts the text on the clipboard: true once it is there, false when there is no text to copy; throws when the browser
 * refuses (no clipboard on the page, the page not focused, or its permission withheld).
 * @param {unknown} value
 * @returns {Promise<boolean>}
 */
async function writeClipboardText(value) {
  const text = String(value || "");
  if (!text) {
    return false;
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  if (fallbackCopyText(text)) {
    return true;
  }
  throw new Error("Clipboard API is unavailable.");
}

export {
  writeClipboardText
};
