// The site prompt: which site, what the AI wants to do there, and for which project and workspace; the person's answer
// goes back to the service worker and the window closes. Closing the window without answering declines, and so does
// leaving it unanswered (the service worker closes it). A confirmation (the page's "confirm" parameter) asks about one
// sensitive step, even on an allowed site, or about lending the browser at all, and offers only Allow or Decline.
// While it is open it keeps the service worker running, and an answer the worker no longer waits for says so. Its
// buttons take a click only ARM_MS after the window gets focus, so a click meant for the window under it answers
// nothing. startPrompt takes the page's APIs and the clock as arguments so the tests drive it with fakes; the bottom
// of the file wires it to the real ones only inside the extension.
import { CONFIRM_ANSWERS, CONFIRMATIONS, KEEPALIVE_MS, MESSAGE_TYPES, PROMPT_ANSWERS } from "./protocol.js";

const ACTIONS = {
  open: "open a tab on it",
  navigate: "go to it in a lent tab",
  close: "close its tab",
  eval: "run a script on its page",
  screenshot: "take a screenshot of its page",
  cdp: "send a DevTools command to its page"
};

const ARM_MS = 500;
const BUTTONS = Object.freeze(["allow", "once", "always", "decline"]);
const EXPIRED = "This question expired";

/**
 * @param {{ chrome: any, window: any, document: any, clock?: { setTimeout: Function, clearTimeout: Function,
 *   setInterval: Function, clearInterval: Function } }} options
 */
export function startPrompt({ chrome, window, document, clock = globalThis }) {
  const query = new URLSearchParams(window.location.search);
  const byId = (id) => document.getElementById(id);
  const confirmation = Object.hasOwn(CONFIRMATIONS, query.get("confirm") || "") ? CONFIRMATIONS[query.get("confirm")] : null;
  const answers = confirmation ? CONFIRM_ANSWERS : PROMPT_ANSWERS;

  if (confirmation) {
    const question = confirmation.question({ site: query.get("site") || "", file: query.get("file") || "" });
    document.title = `Vibe64 browser: ${question}`;
    byId("question").textContent = question;
    byId("site").hidden = true;
    byId("action").hidden = true;
    byId("once").hidden = true;
    byId("always").hidden = true;
    byId("allow").hidden = false;
  } else {
    const op = query.get("op") || "";
    const method = query.get("method") || "";
    byId("site").textContent = query.get("site") || "";
    byId("action").textContent = `The AI wants to ${ACTIONS[op] || op}${op === "cdp" && method ? ` (${method})` : ""}.`;
  }
  const context = [["Project", query.get("project")], ["Workspace", query.get("workspace")]].filter(([, value]) => value);
  if (context.length > 0) {
    byId("project").hidden = false;
    byId("project").textContent = context.map(([label, value]) => `${label}: ${value}`).join(" · ");
  }

  let done = false;
  let arming = null;
  const setDisabled = (disabled) => {
    for (const id of BUTTONS) byId(id).disabled = disabled;
  };
  const disarm = () => {
    clock.clearTimeout(arming);
    setDisabled(true);
  };
  const arm = () => {
    disarm();
    if (!done) arming = clock.setTimeout(() => setDisabled(false), ARM_MS);
  };
  const keepalive = clock.setInterval(() => {
    chrome.runtime.sendMessage({ type: MESSAGE_TYPES.promptKeepalive })?.catch?.(() => {});
  }, KEEPALIVE_MS);

  function finish() {
    done = true;
    clock.clearInterval(keepalive);
    disarm();
  }

  for (const answer of answers) {
    byId(answer).addEventListener("click", async () => {
      if (done) return;
      finish();
      const reply = await chrome.runtime.sendMessage({ type: MESSAGE_TYPES.promptAnswer, promptId: query.get("id"), answer })
        .catch(() => null);
      if (reply?.ok) window.close();
      else byId("question").textContent = EXPIRED;
    });
  }
  window.addEventListener("focus", arm);
  window.addEventListener("blur", disarm);
  arm();
}

if (globalThis.chrome?.runtime?.id && globalThis.document) {
  startPrompt({ chrome: globalThis.chrome, window: globalThis, document: globalThis.document });
}
