// The toolbar popup: while a loan is open, until when (or until stopped) and Stop; while pairing, the workspace it waits for and Cancel;
// otherwise a form to pair with a pasted address and code, and why the last pairing failed. Pairing answers at once
// and goes on in the background (the extension asks in its own window first), so the popup follows its status.
import { MESSAGE_TYPES } from "./protocol.js";

const chrome = globalThis.chrome;
const byId = (id) => document.getElementById(id);
const FOLLOW_MS = 500;

function clock(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

let following = null;

async function render() {
  const status = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.status });
  const lent = Boolean(status?.connected);
  const pairing = !lent && Boolean(status?.pairing);
  byId("lent").hidden = !lent;
  byId("pairing").hidden = !pairing;
  byId("pair").hidden = lent || pairing;
  byId("pair-error").textContent = !lent && !pairing ? status?.error?.message || "" : "";
  if (pairing) byId("pairing-host").textContent = `Pairing with ${status.pairing}…`;
  if (lent) {
    byId("lent-until").textContent = Number.isFinite(status.endsAt) ? `Lent until ${clock(status.endsAt)}` : "Lent until you stop it";
    byId("lent-state").textContent = `Connected · ${status.tabs} ${status.tabs === 1 ? "tab" : "tabs"} shared`;
  }
  clearTimeout(following);
  following = pairing ? setTimeout(() => void render(), FOLLOW_MS) : null;
}

for (const id of ["stop", "cancel"]) {
  byId(id).addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.stop });
    await render();
  });
}

byId("pair").addEventListener("submit", async (event) => {
  event.preventDefault();
  byId("pair-error").textContent = "";
  const form = new FormData(event.target);
  const response = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.pair, socketUrl: String(form.get("socketUrl")), code: String(form.get("code")) });
  await render();
  if (!response?.ok) byId("pair-error").textContent = response?.message || "Pairing failed.";
});

void render();
