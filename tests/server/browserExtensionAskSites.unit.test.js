import assert from "node:assert/strict";
import test from "node:test";

import { answer, asking, FakeWebSocket, flush, lent, promptOf, requestPairing, setup } from "../fixtures/browserExtensionFakes.js";

// The person's choices the extension keeps to: asking before each new site can be switched off, while the lists and
// every confirmation still hold; and a loan the host lets last until it is stopped has no end alarm.
const SHOP = "https://shop.example";
const CONSENT = "https://accounts.example/oauth/authorize?client_id=app&response_type=code";
const NOT_ASKING = Object.freeze({ allow: [], block: [], askBeforeNewSites: false });

const sent = (context, method) => context.calls.sendCommand.filter(([, name]) => name === method);
const open = (context, id, url) => context.extension.runCommand({ id, op: "open", params: { url } });

// A loan whose lists switch asking off, its first tab showing url.
async function notAsking(url, siteLists = NOT_ASKING) {
  const context = await lent({ siteLists });
  context.tabs.get(context.firstTab).url = url;
  return context;
}

test("with asking off, the AI opens and uses a new site without a prompt, and nothing is remembered", async () => {
  const context = await lent({ siteLists: NOT_ASKING });
  const opened = await open(context, "c1", "https://news.example/today");
  assert.equal(opened.ok, true);
  assert.equal(context.tabs.get(opened.value.tabId).groupId, context.groupId);
  const evaluated = await context.extension.runCommand({ id: "c2", op: "eval", params: { tabId: opened.value.tabId, expression: "6*7" } });
  assert.deepEqual([evaluated.ok, evaluated.value], [true, 42]);
  assert.equal(context.calls.windows.length, 0);
  assert.equal(context.socket.sent.some((message) => message.type === "asking"), false);
  assert.equal(context.local.alwaysAllowed, undefined);
});

test("with asking off, a blocked site and one the allow list does not name are still refused", async () => {
  const context = await lent({ siteLists: { allow: ["shop.example", "bank.example"], block: ["bank.example"], askBeforeNewSites: false } });
  const blocked = await open(context, "c1", "https://bank.example/");
  assert.deepEqual([blocked.ok, blocked.error.reason], [false, "blocked-site"]);
  const unnamed = await open(context, "c2", "https://news.example/");
  assert.deepEqual([unnamed.ok, unnamed.error.reason], [false, "not-allowed-site"]);
  assert.equal((await open(context, "c3", `${SHOP}/`)).ok, true);
  assert.equal(context.calls.windows.length, 0);
  assert.equal(context.tabs.size, 2, "only the allowed site opened");
});

test("with asking off, typing into a password field still asks, and a decline keeps it from the page", async () => {
  const context = await notAsking(`${SHOP}/login`);
  context.page.focused = { type: "password", autocomplete: "", name: "pw", id: "" };
  const typing = { tabId: context.firstTab, method: "Input.insertText", params: { text: "hunter2" } };
  const declined = await asking(context, { id: "c1", op: "cdp", params: typing });
  assert.deepEqual(promptOf(declined.window), { id: promptOf(declined.window).id, confirm: "sensitive-field", site: SHOP });
  await answer(context, declined.window, "decline");
  assert.equal((await declined.running).error.reason, "declined");
  assert.deepEqual(sent(context, "Input.insertText"), []);

  const allowed = await asking(context, { id: "c2", op: "cdp", params: typing });
  assert.equal(promptOf(allowed.window).confirm, "sensitive-field");
  await answer(context, allowed.window, "allow");
  assert.equal((await allowed.running).ok, true);
  assert.equal(sent(context, "Input.insertText").length, 1);
});

test("with asking off, an authorization page and a download still ask", async () => {
  const consent = await notAsking(CONSENT);
  const click = { tabId: consent.firstTab, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y: 10, button: "left" } };
  const clicking = await asking(consent, { id: "c1", op: "cdp", params: click });
  assert.equal(promptOf(clicking.window).confirm, "authorization");
  await answer(consent, clicking.window, "decline");
  assert.equal((await clicking.running).error.reason, "declined");
  assert.deepEqual(sent(consent, "Input.dispatchMouseEvent"), []);

  const orders = await notAsking(`${SHOP}/orders`);
  const item = { id: 31, url: "https://cdn.example/files/invoice.pdf", referrer: `${SHOP}/orders`, filename: "invoice.pdf" };
  const opened = orders.windowOpened();
  const downloading = new Promise((resolve) => {
    orders.chrome.downloads.cancel = async () => resolve("cancelled");
    assert.equal(orders.extension.onDeterminingFilename(item, () => resolve("suggested")), true);
  });
  const window = await opened;
  assert.equal(promptOf(window).confirm, "download");
  await answer(orders, window, "decline");
  assert.equal(await downloading, "cancelled");
});

test("the owner's later lists switch asking off and on, and lists that do not say ask", async () => {
  const context = await lent();
  await context.socket.receive({ type: "site-lists", ...NOT_ASKING });
  assert.equal((await open(context, "c1", "https://news.example/")).ok, true);
  assert.equal(context.calls.windows.length, 0);

  await context.socket.receive({ type: "site-lists", allow: [], block: [], askBeforeNewSites: true });
  const asked = await asking(context, { id: "c2", op: "open", params: { url: "https://docs.example/" } });
  assert.deepEqual([promptOf(asked.window).site, promptOf(asked.window).op], ["https://docs.example", "open"]);
  await answer(context, asked.window, "decline");
  assert.equal((await asked.running).error.reason, "declined");

  await context.socket.receive({ type: "site-lists", allow: [], block: [] });
  const again = await asking(context, { id: "c3", op: "open", params: { url: "https://maps.example/" } });
  assert.equal(promptOf(again.window).site, "https://maps.example");
  await answer(context, again.window, "decline");
  assert.equal((await again.running).error.reason, "declined");
});

test("a loan without an end time sets no end alarm and is not ended by one", async () => {
  const { extension, socket, calls, clock, stored } = await lent({ endsAt: null });
  assert.ok(calls.alarms.some(([verb, name]) => verb === "create" && name === "vibe64-keepalive"));
  assert.equal(calls.alarms.some(([verb, name]) => verb === "create" && name === "vibe64-loan-end"), false);
  assert.equal(stored.vibe64Loan.endsAt, null);
  assert.deepEqual(await extension.status(), { connected: true, endsAt: null, tabs: 1 });

  // A stray end alarm, or hours passing, leave it lent.
  await extension.onAlarm({ name: "vibe64-loan-end" });
  await clock.advance(60 * 60_000);
  assert.equal(socket.closed, false);
  assert.equal((await extension.status()).connected, true);
  await extension.stop();
  assert.equal(socket.closed, true);
});

test("a ready that does not say when the loan ends is still refused", async () => {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  await socket.receive({ type: "ready", project: "shop" });
  assert.equal(socket.closed, true);
  assert.equal(context.tabs.size, 0);
  assert.deepEqual([(await context.extension.status()).error?.code], ["bad-ready"]);
});
