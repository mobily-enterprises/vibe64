// The toolbar popup: while a loan is open, until when (or until stopped) and Stop; while pairing, the workspace it waits for and Cancel;
// otherwise a form to pair with a pasted address and code, and why the last pairing failed. Pairing answers at once
// and goes on in the background (the extension asks in its own window first), so the popup follows its status.
import { MESSAGE_TYPES } from "./protocol.js";

const chrome = globalThis.chrome;
const byId = (id) => document.getElementById(id);
const FOLLOW_MS = 500;
const NO_ANSWER = "The extension did not answer. Close this popup and open it again.";

function clock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// The worker's answer to one message, or null when it did not answer at all.
async function ask(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
}

let following = null;

// Shows the worker's status; false when it did not answer.
async function render() {
  const status = await ask({ type: MESSAGE_TYPES.status });
  const lent = Boolean(status?.connected);
  const pairing = !lent && Boolean(status?.pairing);
  byId("lent").hidden = !lent;
  byId("pairing").hidden = !pairing;
  byId("pair").hidden = lent || pairing;
  byId("pair-error").textContent = !status ? NO_ANSWER : !lent && !pairing ? status.error?.message || "" : "";
  if (pairing) byId("pairing-host").textContent = `Pairing with ${status.pairing}…`;
  if (lent) {
    byId("lent-until").textContent = Number.isFinite(status.endsAt) ? `Lent until ${clock(status.endsAt)}` : "Lent until you stop it";
    byId("lent-state").textContent = `Connected · ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"} shared`;
  }
  clearTimeout(following);
  following = pairing ? setTimeout(() => void render(), FOLLOW_MS) : null;
  return Boolean(status);
}

// Every control waits while a message is out, so a second press cannot send a second one.
let waiting = false;
function setWaiting(value) {
  waiting = value;
  for (const id of ["stop", "cancel", "pair-submit"]) byId(id).disabled = value;
}

for (const id of ["stop", "cancel"]) {
  byId(id).addEventListener("click", async () => {
    if (waiting) return;
    setWaiting(true);
    try {
      const response = await ask({ type: MESSAGE_TYPES.stop });
      const answered = await render();
      if (answered && !response) byId("pair-error").textContent = "Couldn't stop the loan. Try again.";
    } finally {
      setWaiting(false);
    }
  });
}

byId("pair").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (waiting) return;
  setWaiting(true);
  byId("pair-error").textContent = "";
  try {
    const response = await ask({ type: MESSAGE_TYPES.pair, socketUrl: byId("socket-url").value, code: byId("code").value });
    await render();
    // A refusal is shown while the form is: once the pairing goes on, the status says it and no refusal is added.
    if (!byId("pair").hidden && !response?.ok) byId("pair-error").textContent = response?.message || (response ? "Pairing failed." : NO_ANSWER);
  } finally {
    setWaiting(false);
  }
});

void render();
