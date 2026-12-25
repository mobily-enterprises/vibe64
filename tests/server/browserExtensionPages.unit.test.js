import assert from "node:assert/strict";
import test from "node:test";

import { deferred, flush } from "../fixtures/browserExtensionFakes.js";

// The extension's popup and settings page, run against a small fake page: what the person reads and which controls
// are pressable while a message to the extension's worker is out, fails or is refused.

class FakeElement {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.value = "";
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(type, listener) { this.listeners[type] = listener; }
}

const allNodes = (node) => [node, ...node.children.flatMap(allNodes)];

function fakePage(ids) {
  const elements = new Map(ids.map((id) => [id, new FakeElement()]));
  // The page's own markup hides these until they have something to say.
  for (const id of ["empty", "error"]) if (elements.has(id)) elements.get(id).hidden = true;
  return { elements, document: { getElementById: (id) => elements.get(id), createElement: (tag) => new FakeElement(tag) } };
}

let loads = 0;
async function withPage(ids, send, run) {
  const saved = { chrome: globalThis.chrome, document: globalThis.document };
  const page = fakePage(ids);
  const sent = [];
  globalThis.document = page.document;
  globalThis.chrome = { runtime: { sendMessage: (message) => { sent.push(message.type); return send(message); } } };
  try {
    await run({ ...page, sent });
  } finally {
    globalThis.chrome = saved.chrome;
    globalThis.document = saved.document;
  }
}

const POPUP_IDS = ["lent", "pairing", "pair", "pair-error", "pairing-host", "lent-until", "lent-state", "stop", "cancel", "pair-submit",
  "socket-url", "code"];
const importPopup = () => import(`../../packages/vibe64-browser-loan/extension/popup.js?q=${loads += 1}`);
const submit = (elements) => elements.get("pair").listeners.submit({ preventDefault() {} });

test("the popup's Pair is pending while the extension answers, and a double press sends one pair", async () => {
  const answer = deferred();
  await withPage(POPUP_IDS, (message) => (message.type === "pair" ? answer.promise : { connected: false }),
    async ({ elements, sent }) => {
      await importPopup();
      await flush();
      elements.get("socket-url").value = "wss://acme.example.studio/api/vibe64/browser-loan/socket";
      elements.get("code").value = "c0de";
      const first = submit(elements);
      const second = submit(elements);
      await flush();
      assert.equal(sent.filter((type) => type === "pair").length, 1);
      assert.equal(elements.get("pair-submit").disabled, true, "Pair is pending while the message is out");
      answer.resolve({ ok: true, pending: true });
      await Promise.all([first, second]);
      await flush();
      assert.equal(elements.get("pair-error").textContent, "", "a pairing that works shows no error");
      assert.equal(elements.get("pair-submit").disabled, false);
    });
});

test("the popup says so when the extension does not answer a pair or a stop", async () => {
  await withPage(POPUP_IDS, (message) => {
    if (message.type === "status") return { connected: false };
    throw new Error("Extension context invalidated.");
  }, async ({ elements }) => {
    await importPopup();
    await flush();
    elements.get("socket-url").value = "wss://acme.example.studio/api/vibe64/browser-loan/socket";
    elements.get("code").value = "c0de";
    await submit(elements);
    await flush();
    assert.match(elements.get("pair-error").textContent, /The extension did not answer/u);
    assert.equal(elements.get("pair-submit").disabled, false, "the person can press Pair again");
  });
});

const OPTIONS_IDS = ["workspaces", "empty", "error"];
const importOptions = () => import(`../../packages/vibe64-browser-loan/extension/options.js?q=${loads += 1}`);
const removeButtons = (elements) => allNodes(elements.get("workspaces")).filter((node) => node.tag === "button");

test("a Remove that fails keeps the list, says so, and never claims no site is always allowed", async () => {
  let failing = false;
  await withPage(OPTIONS_IDS, (message) => {
    if (message.type === "allowed-sites") return { ok: true, sites: { "acme.example.studio": ["shop.example"] } };
    return failing ? { ok: false, error: "unknown-message" } : { ok: true, sites: {} };
  }, async ({ elements }) => {
    await importOptions();
    assert.equal(removeButtons(elements).length, 1);
    failing = true;
    const [button] = removeButtons(elements);
    const pressed = button.listeners.click();
    assert.equal(button.disabled, true, "Remove is pending while the message is out");
    await pressed;
    assert.equal(removeButtons(elements).length, 1, "the site is still listed");
    assert.equal(elements.get("empty").hidden, true);
    assert.match(elements.get("error").textContent, /couldn't remove/iu);
    assert.equal(elements.get("error").hidden, false);
    assert.equal(button.disabled, false);

    failing = false;
    await button.listeners.click();
    assert.equal(removeButtons(elements).length, 0);
    assert.equal(elements.get("empty").hidden, false);
    assert.equal(elements.get("error").hidden, true, "a good answer clears the error");
  });
});

test("a settings page that cannot read the sites says so instead of showing an empty list", async () => {
  await withPage(OPTIONS_IDS, () => { throw new Error("Could not establish connection."); }, async ({ elements }) => {
    await importOptions();
    assert.equal(elements.get("empty").hidden, true);
    assert.match(elements.get("error").textContent, /couldn't be read/iu);
    assert.equal(elements.get("error").hidden, false);
  });
});
