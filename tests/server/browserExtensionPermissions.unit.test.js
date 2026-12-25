import assert from "node:assert/strict";
import test from "node:test";

import { createPermissions, hostMatches } from "../../packages/vibe64-browser-loan/extension/permissions.js";
import * as promptPage from "../../packages/vibe64-browser-loan/extension/prompt.js";
import { KEEPALIVE_MS, MESSAGE_TYPES } from "../../packages/vibe64-browser-loan/extension/protocol.js";
import {
  answer,
  asking,
  fakeChrome,
  fakeClock,
  fakePromptPage,
  flush,
  lent,
  promptOf,
  setup,
  WORKSPACE_HOST
} from "../fixtures/browserExtensionFakes.js";

const SHOP = "https://shop.example";

// A lent loan whose first tab shows a page of SHOP.
async function onShop(options) {
  const context = await lent(options);
  context.tabs.get(context.firstTab).url = `${SHOP}/cart`;
  return context;
}

function evalOn(tabId, id = "c1") {
  return { id, op: "eval", params: { tabId, expression: "6*7" } };
}

test("the first action on a site asks, and Allow this action covers only that action", async () => {
  const context = await onShop({ project: "acme-shop" });
  const { extension, socket, firstTab, calls } = context;

  const first = await asking(context, evalOn(firstTab, "c1"));
  assert.deepEqual(socket.sent.at(-1), { type: "asking", id: "c1" });
  assert.deepEqual(
    { type: first.window.type, width: first.window.width, height: first.window.height },
    { type: "popup", width: 420, height: 300 }
  );
  assert.match(first.window.url, /^chrome-extension:\/\/vibe64\/prompt\.html\?/u);
  assert.deepEqual(promptOf(first.window), { id: promptOf(first.window).id, site: SHOP, op: "eval", project: "acme-shop" });
  assert.deepEqual(calls.sendCommand, []);
  assert.deepEqual(await answer(context, first.window, "once"), { ok: true });
  const allowed = await first.running;
  assert.deepEqual([allowed.ok, allowed.value], [true, 42]);
  assert.deepEqual(context.local.alwaysAllowed, undefined);

  const second = await asking(context, evalOn(firstTab, "c2"));
  assert.deepEqual(socket.sent.at(-1), { type: "asking", id: "c2" });
  await answer(context, second.window, "decline");
  assert.deepEqual([(await second.running).error.reason], ["declined"]);
  assert.equal(calls.windows.length, 2);
  assert.equal(calls.sendCommand.filter(([, , params]) => params?.expression === "6*7").length, 1);
  await extension.stop();
});

test("a CDP command's prompt names its method", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, { id: "c1", op: "cdp", params: { tabId: context.firstTab, method: "DOM.getDocument" } });
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, site: SHOP, op: "cdp", method: "DOM.getDocument" });
  await answer(context, window, "once");
  assert.equal((await running).ok, true);
});

test("Always allow this site stores the site in this profile, and later actions there do not ask", async () => {
  const context = await onShop();
  const { extension, firstTab, calls, local, tabs, groupId } = context;
  const { window, running } = await asking(context, evalOn(firstTab));
  await answer(context, window, "always");
  assert.equal((await running).ok, true);
  assert.deepEqual(local.alwaysAllowed, { [WORKSPACE_HOST]: [SHOP] });

  assert.equal((await extension.runCommand({ id: "c2", op: "screenshot", params: { tabId: firstTab } })).ok, true);
  const opened = await extension.runCommand({ id: "c3", op: "open", params: { url: `${SHOP}/other?q=1` } });
  assert.equal(tabs.get(opened.value.tabId).groupId, groupId);
  assert.equal(calls.windows.length, 1);
});

test("a declined site is refused and the debugger is never reached", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, evalOn(context.firstTab));
  await answer(context, window, "decline");
  const refused = await running;
  assert.deepEqual([refused.ok, refused.error.reason], [false, "declined"]);
  assert.deepEqual(context.calls.sendCommand, []);
  assert.deepEqual(context.calls.attach, []);
});

test("a declined command from the socket is refused on the socket as a reason and a sentence", async () => {
  const context = await onShop();
  const opened = context.windowOpened();
  const receiving = context.socket.receive({ type: "command", ...evalOn(context.firstTab, "c9") });
  await answer(context, await opened, "decline");
  await receiving;
  assert.deepEqual(context.socket.sent.at(-1), {
    type: "result",
    id: "c9",
    ok: false,
    error: { reason: "declined", message: `The person declined this action on the site. (${SHOP})` }
  });
});

test("closing the prompt's window declines", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, evalOn(context.firstTab));
  context.extension.onWindowRemoved(window.id);
  assert.deepEqual([(await running).error.reason], ["declined"]);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("open and navigate ask for the new address's site, and a declined navigate leaves the tab", async () => {
  const context = await lent();
  const { extension, firstTab, tabs } = context;
  const open = await asking(context, { id: "c1", op: "open", params: { url: "https://news.example:8443/a" } });
  assert.deepEqual([promptOf(open.window).site, promptOf(open.window).op], ["https://news.example:8443", "open"]);
  await answer(context, open.window, "decline");
  assert.equal((await open.running).error.reason, "declined");
  assert.equal(tabs.size, 1);

  const navigate = await asking(context, { id: "c2", op: "navigate", params: { tabId: firstTab, url: `${SHOP}/` } });
  assert.equal(promptOf(navigate.window).site, SHOP);
  await answer(context, navigate.window, "decline");
  assert.equal((await navigate.running).error.reason, "declined");
  assert.equal(tabs.get(firstTab).url, "about:blank");
  assert.equal((await extension.runCommand({ id: "c3", op: "close", params: { tabId: firstTab } })).ok, true);
});

test("the owner's block list refuses a site without asking, even one always allowed", async () => {
  const context = await onShop({ allowed: [SHOP] });
  await context.socket.receive({ type: "site-lists", allow: [], block: ["shop.example"] });
  const refused = await context.extension.runCommand(evalOn(context.firstTab));
  assert.deepEqual([refused.ok, refused.error.reason], [false, "blocked-site"]);
  assert.equal(context.calls.windows.length, 0);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("the owner's lists in the workspace's ready message hold from pairing", async () => {
  const context = await onShop({ allowed: [SHOP], siteLists: { allow: [], block: ["shop.example"] } });
  const refused = await context.extension.runCommand(evalOn(context.firstTab));
  assert.deepEqual([refused.ok, refused.error.reason], [false, "blocked-site"]);
  const elsewhere = await context.extension.runCommand({ id: "c2", op: "open", params: { url: `${SHOP}/other` } });
  assert.equal(elsewhere.error.reason, "blocked-site");
  assert.equal(context.calls.windows.length, 0);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("a non-empty owner allow list refuses a site it does not name", async () => {
  const context = await onShop({ allowed: [SHOP] });
  await context.socket.receive({ type: "site-lists", allow: ["docs.example"], block: [] });
  const refused = await context.extension.runCommand(evalOn(context.firstTab));
  assert.deepEqual([refused.ok, refused.error.reason], [false, "not-allowed-site"]);
  await context.socket.receive({ type: "site-lists", allow: ["docs.example", "shop.example"], block: [] });
  assert.equal((await context.extension.runCommand(evalOn(context.firstTab, "c2"))).ok, true);
  assert.equal(context.calls.windows.length, 0);
});

test("*.example.com covers example.com and its subdomains, not other domains", async () => {
  assert.equal(hostMatches("*.example.com", "https://example.com"), true);
  assert.equal(hostMatches("*.example.com", "https://a.b.example.com:8443"), true);
  assert.equal(hostMatches("*.example.com", "https://badexample.com"), false);
  assert.equal(hostMatches("example.com", "https://www.example.com"), false);

  const context = await lent({ allowed: ["https://badexample.com"] });
  await context.socket.receive({ type: "site-lists", allow: [], block: ["*.Example.com"] });
  for (const url of ["https://example.com/", "https://a.b.example.com/x"]) {
    const refused = await context.extension.runCommand({ id: url, op: "open", params: { url } });
    assert.deepEqual([refused.ok, refused.error.reason], [false, "blocked-site"], url);
  }
  assert.equal((await context.extension.runCommand({ id: "c3", op: "open", params: { url: "https://badexample.com/" } })).ok, true);
  assert.equal(context.calls.windows.length, 0);
});

test("a blank tab needs no permission for a screenshot, and takes no script", async () => {
  const { extension, firstTab, calls } = await lent();
  assert.equal((await extension.runCommand(evalOn(firstTab))).error.reason, "refused-url");
  assert.equal((await extension.runCommand({ id: "c2", op: "screenshot", params: { tabId: firstTab } })).ok, true);
  assert.equal(calls.windows.length, 0);
});

test("a site removed in the settings asks again", async () => {
  const context = await onShop({ allowed: [SHOP, "https://docs.example"] });
  const { extension, firstTab } = context;
  assert.deepEqual(await extension.onMessage({ type: "allowed-sites" }, {}),
    { ok: true, sites: { [WORKSPACE_HOST]: [SHOP, "https://docs.example"] } });
  assert.equal((await extension.runCommand(evalOn(firstTab, "c1"))).ok, true);

  assert.deepEqual(await extension.onMessage({ type: "remove-allowed-site", workspace: WORKSPACE_HOST, origin: SHOP }, {}),
    { ok: true, sites: { [WORKSPACE_HOST]: ["https://docs.example"] } });
  const { window, running } = await asking(context, evalOn(firstTab, "c2"));
  assert.equal(promptOf(window).site, SHOP);
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
});

test("concurrent actions on one site share one prompt; Always covers them all", async () => {
  const context = await onShop();
  const { extension, socket, firstTab, calls } = context;
  const opened = context.windowOpened();
  const runs = [extension.runCommand(evalOn(firstTab, "c1")), extension.runCommand(evalOn(firstTab, "c2"))];
  const window = await opened;
  assert.deepEqual(socket.sent.filter((message) => message.type === "asking").map((message) => message.id).sort(), ["c1", "c2"]);
  await answer(context, window, "always");
  const results = await Promise.all(runs);
  assert.deepEqual(results.map((result) => result.ok), [true, true]);
  assert.equal(calls.windows.length, 1);
});

test("concurrent actions on one site: Allow this action covers one, and the other asks after it", async () => {
  const context = await onShop();
  const { extension, firstTab, calls } = context;
  const firstOpened = context.windowOpened();
  const runs = [extension.runCommand(evalOn(firstTab, "c1")), extension.runCommand(evalOn(firstTab, "c2"))];
  const first = await firstOpened;
  assert.equal(calls.windows.length, 1);
  const secondOpened = context.windowOpened();
  await answer(context, first, "once");
  const second = await secondOpened;
  assert.equal(calls.windows.length, 2);
  await answer(context, second, "decline");
  const results = await Promise.all(runs);
  assert.deepEqual(results.map((result) => result.ok).sort(), [false, true]);
  assert.equal(results.find((result) => !result.ok).error.reason, "declined");
});

test("ending the loan declines an open prompt and closes its window", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, evalOn(context.firstTab));
  await context.extension.onMessage({ type: "stop" }, {});
  assert.equal((await running).error.reason, "declined");
  assert.deepEqual(context.calls.removedWindows, [window.id]);
});

test("always-allowed sites belong to one workspace: another workspace's never covers this one", async () => {
  const context = await lent({ alwaysAllowed: { "other.example.studio": [SHOP] } });
  context.tabs.get(context.firstTab).url = `${SHOP}/cart`;
  const { window, running } = await asking(context, evalOn(context.firstTab));
  assert.equal(promptOf(window).site, SHOP);
  await answer(context, window, "always");
  assert.equal((await running).ok, true);
  assert.deepEqual(context.local.alwaysAllowed, { "other.example.studio": [SHOP], [WORKSPACE_HOST]: [SHOP] });
  assert.deepEqual(await context.extension.onMessage({ type: "remove-allowed-site", workspace: "other.example.studio", origin: SHOP }, {}),
    { ok: true, sites: { [WORKSPACE_HOST]: [SHOP] } });
});

test("a prompt names the project and the workspace the AI works for", async () => {
  const context = await onShop({ project: "acme-shop", workspace: WORKSPACE_HOST });
  const { window, running } = await asking(context, evalOn(context.firstTab));
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, site: SHOP, op: "eval", project: "acme-shop", workspace: WORKSPACE_HOST });
  await answer(context, window, "decline");
  await running;
});

test("a page that moves to a blocked site while its prompt is open is refused after the answer", async () => {
  const context = await onShop({ siteLists: { allow: [], block: ["bank.example"] } });
  const { window, running } = await asking(context, evalOn(context.firstTab));
  context.tabs.get(context.firstTab).url = "https://bank.example/transfer";
  await answer(context, window, "once");
  const refused = await running;
  assert.deepEqual([refused.ok, refused.error.reason], [false, "blocked-site"]);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("a page that moves to another site while its prompt is open asks for that site too", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, evalOn(context.firstTab));
  context.tabs.get(context.firstTab).url = "https://news.example/today";
  const next = context.windowOpened();
  await answer(context, window, "once");
  const second = await next;
  assert.equal(promptOf(second).site, "https://news.example");
  assert.deepEqual(context.calls.sendCommand, []);
  await answer(context, second, "once");
  assert.equal((await running).ok, true);
});

test("the owner's lists are checked again after the person answers", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, evalOn(context.firstTab));
  await context.socket.receive({ type: "site-lists", allow: [], block: ["shop.example"] });
  await answer(context, window, "always");
  const refused = await running;
  assert.deepEqual([refused.ok, refused.error.reason], [false, "blocked-site"]);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("a prompt left unanswered declines itself after 110 s and closes, before the workspace gives up", async () => {
  const context = await onShop();
  const { window, running } = await asking(context, evalOn(context.firstTab));
  await context.clock.advance(109_999);
  assert.deepEqual(context.calls.removedWindows, []);
  await context.clock.advance(1);
  assert.equal((await running).error.reason, "declined");
  assert.deepEqual(context.calls.removedWindows, [window.id]);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("a prompt window closed before the browser said it opened still declines", async () => {
  const context = await onShop();
  let created;
  context.chrome.windows.create = (properties) => new Promise((resolve) => {
    created = () => resolve({ id: 900, ...properties });
  });
  const running = context.extension.runCommand(evalOn(context.firstTab));
  await flush();
  context.extension.onWindowRemoved(900);
  created();
  assert.equal((await running).error.reason, "declined");
});

test("a cancelled command waiting on its prompt is dropped: the prompt closes and no result goes back", async () => {
  const context = await onShop();
  const opened = context.windowOpened();
  const receiving = context.socket.receive({ type: "command", ...evalOn(context.firstTab, "c1") });
  const window = await opened;
  await context.socket.receive({ type: "cancel", id: "c1" });
  await receiving;
  assert.deepEqual(context.calls.removedWindows, [window.id]);
  assert.equal(context.socket.sent.some((message) => message.type === "result" && message.id === "c1"), false);
  assert.deepEqual(context.calls.sendCommand, []);
});

test("cancelling one of two commands sharing a prompt keeps the prompt for the other", async () => {
  const context = await onShop();
  const opened = context.windowOpened();
  const first = context.socket.receive({ type: "command", ...evalOn(context.firstTab, "c1") });
  const second = context.socket.receive({ type: "command", ...evalOn(context.firstTab, "c2") });
  const window = await opened;
  await context.socket.receive({ type: "cancel", id: "c1" });
  assert.deepEqual(context.calls.removedWindows, []);
  await answer(context, window, "always");
  await Promise.all([first, second]);
  const results = context.socket.sent.filter((message) => message.type === "result");
  assert.deepEqual(results.map((message) => [message.id, message.ok]), [["c2", true]]);
});

test("a pairing prompt survives no workspace: a stop declines it", async () => {
  const context = setup();
  const opened = context.windowOpened();
  await context.extension.onMessageExternal({ type: "pair", socketUrl: `wss://${WORKSPACE_HOST}/socket`, code: "c" }, { origin: `https://${WORKSPACE_HOST}` });
  const window = await opened;
  await context.extension.onMessage({ type: "stop" }, {});
  assert.deepEqual(context.calls.removedWindows, [window.id]);
  assert.equal((await context.extension.status()).pairing, undefined);
});

test("two sites always allowed at the same moment are both kept, and a removal at that moment loses neither", async () => {
  const { chrome, local } = fakeChrome({ allowed: ["https://docs.example"] });
  const permissions = createPermissions({ chrome, clock: fakeClock() });
  const details = (origin, commandId) => ({ origin, workspaceHost: WORKSPACE_HOST, op: "eval", commandId });
  const first = permissions.checkSite(details(SHOP, "c1"));
  const second = permissions.checkSite(details("https://news.example", "c2"));
  await flush();
  assert.equal(permissions.onPromptAnswer({ promptId: "1", answer: "always" }), true);
  assert.equal(permissions.onPromptAnswer({ promptId: "2", answer: "always" }), true);
  const removing = permissions.removeAlwaysAllowed(WORKSPACE_HOST, "https://docs.example");
  assert.deepEqual(await Promise.all([first, second]), ["allowed", "allowed"]);
  await removing;
  assert.deepEqual(local.alwaysAllowed, { [WORKSPACE_HOST]: [SHOP, "https://news.example"] });
});

// Opens the prompt page on a fake browser.
function openPrompt(search, options) {
  const page = fakePromptPage(search, options);
  const clock = fakeClock();
  promptPage.startPrompt({ chrome: page.chrome, window: page.window, document: page.document, clock });
  return { ...page, clock };
}

const SITE_PROMPT = `?id=3&site=${encodeURIComponent(SHOP)}&op=eval`;

test("a prompt's buttons wait 500 ms after its window gets focus, so a click meant for another window answers nothing", async () => {
  const page = openPrompt(SITE_PROMPT);
  const buttons = ["once", "always", "decline", "allow"].map(page.element);
  const disabled = () => buttons.map((button) => button.disabled);
  assert.deepEqual(disabled(), [true, true, true, true]);
  await page.element("once").click();
  assert.deepEqual(page.sent, []);
  await page.clock.advance(499);
  assert.deepEqual(disabled(), [true, true, true, true]);
  await page.clock.advance(1);
  assert.deepEqual(disabled(), [false, false, false, false]);

  page.window.dispatch("blur");
  assert.deepEqual(disabled(), [true, true, true, true]);
  page.window.dispatch("focus");
  await page.clock.advance(499);
  assert.deepEqual(disabled(), [true, true, true, true]);
  await page.clock.advance(1);
  await page.element("always").click();
  assert.deepEqual(page.sent, [{ type: MESSAGE_TYPES.promptAnswer, promptId: "3", answer: "always" }]);
  assert.equal(page.window.closed, true);
});

test("an open prompt keeps the extension's worker awake, and an answer the worker no longer knows says it expired", async () => {
  const keepalive = { type: MESSAGE_TYPES.promptKeepalive };
  const page = openPrompt(`?id=4&confirm=pair&site=${WORKSPACE_HOST}`, {
    reply: async (message) => ({ ok: message.type !== MESSAGE_TYPES.promptAnswer })
  });
  await page.clock.advance(KEEPALIVE_MS);
  assert.deepEqual(page.sent, [keepalive]);
  await page.clock.advance(KEEPALIVE_MS);
  assert.deepEqual(page.sent, [keepalive, keepalive]);

  await page.element("allow").click();
  assert.equal(page.window.closed, false);
  assert.equal(page.element("question").textContent, "This question expired");
  assert.ok(["allow", "decline"].every((id) => page.element(id).disabled));
  await page.clock.advance(3 * KEEPALIVE_MS);
  assert.equal(page.sent.filter((message) => message.type === keepalive.type).length, 2, "an expired prompt keeps nothing awake");

  const gone = openPrompt(SITE_PROMPT, { reply: async () => {
    throw new Error("Could not establish connection. Receiving end does not exist.");
  } });
  await gone.clock.advance(500);
  await gone.element("decline").click();
  assert.deepEqual([gone.window.closed, gone.element("question").textContent], [false, "This question expired"]);
});
