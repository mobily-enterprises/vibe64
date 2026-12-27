import assert from "node:assert/strict";
import test from "node:test";

import * as background from "../../packages/vibe64-browser-loan/extension/background.js";
import { isAuthorizationPage, isSensitiveField } from "../../packages/vibe64-browser-loan/extension/protocol.js";
import { answer, asking, lent, promptOf } from "../fixtures/browserExtensionFakes.js";

const SHOP = "https://shop.example";
const CONSENT = "https://accounts.example/oauth/authorize?client_id=app&response_type=code";

// A lent loan whose first tab shows url, on a site this profile always allows unless told otherwise.
async function on(url, { allowed = [new URL(url).origin], ...options } = {}) {
  const context = await lent({ allowed, ...options });
  context.tabs.get(context.firstTab).url = url;
  return context;
}

function typing(tabId, id = "c1") {
  return { id, op: "cdp", params: { tabId, method: "Input.insertText", params: { text: "hunter2" } } };
}

const sent = (context, method) => context.calls.sendCommand.filter(([, name]) => name === method);

test("password, one-time-code and payment fields are sensitive; text, email and search fields are not", () => {
  for (const field of [
    { type: "password" },
    { type: "PASSWORD" },
    { type: "text", autocomplete: "cc-number" },
    { type: "text", autocomplete: "section-pay billing cc-csc" },
    { type: "text", autocomplete: "current-password" },
    { type: "text", autocomplete: "new-password" },
    { type: "text", autocomplete: "one-time-code" },
    { type: "text", name: "cardNumber" },
    { type: "tel", id: "cvv2" },
    { type: "text", name: "cvc" },
    { type: "text", id: "payee-IBAN" },
    { type: "text", name: "password" },
    { type: "text", id: "user-password-confirm" },
    { type: "text", name: "pin" },
    { type: "tel", name: "pinCode" },
    { type: "text", name: "otp" },
    { type: "text", id: "sms_otp" },
    { type: "text", name: "passcode" },
    { type: "text", name: "ccnum" },
    { type: "text", name: "security_code" },
    { type: "text", name: "ssn" },
    { unreadableFrame: true }
  ]) assert.equal(isSensitiveField(field), true, JSON.stringify(field));
  for (const field of [
    null,
    undefined,
    42,
    { type: "text", autocomplete: "name", name: "fullName", id: "name" },
    { type: "email", autocomplete: "email", name: "email" },
    { type: "search", name: "q" },
    { type: "textarea", name: "comment" },
    { type: "text", name: "shipping" },
    { type: "text", name: "opinion" },
    { type: "text", name: "spinner" },
    { type: "text", name: "hotpot" }
  ]) assert.equal(isSensitiveField(field), false, JSON.stringify(field));
});

test("authorization pages are recognised by their address", () => {
  for (const url of [
    CONSENT,
    "https://github.com/login/oauth/authorize?client_id=x",
    "https://auth.example/oauth2/auth?client_id=x",
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
    "https://accounts.google.com/signin/oauth/consent?authuser=0",
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x",
    "https://id.example/authorize?response_type=code&client_id=x",
    "https://github.com/login/device",
    "https://microsoft.com/devicelogin",
    "https://www.microsoft.com/devicelogin",
    "https://www.google.com/device",
    "https://google.com/device",
    "https://login.live.com/oauth20_authorize.srf?client_id=x",
    "https://slack.com/oauth/v2/authorize?client_id=x",
    "https://app.example/oauth/consent?client_id=x"
  ]) assert.equal(isAuthorizationPage(url), true, url);
  for (const url of [
    "https://id.example/authorize?client_id=x",
    "https://shop.example/cart",
    "https://example.com/signin/oauth",
    "https://login.microsoftonline.com/common/login",
    "https://example.com/login/device",
    "https://www.google.com/search?q=device",
    "chrome://settings/oauth/authorize",
    "not a url"
  ]) assert.equal(isAuthorizationPage(url), false, url);
});

test("typing into a password field asks even on an always-allowed site, and Allow lets it through", async () => {
  const context = await on(`${SHOP}/login`, { project: "acme-shop" });
  context.page.focused = { type: "password", autocomplete: "", name: "pw", id: "" };
  const { window, running } = await asking(context, typing(context.firstTab));
  assert.deepEqual(context.socket.sent.at(-1), { type: "asking", id: "c1" });
  assert.equal(window.type, "popup");
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "sensitive-field", site: SHOP, project: "acme-shop" });
  assert.deepEqual(sent(context, "Input.insertText"), []);
  assert.deepEqual(await answer(context, window, "allow"), { ok: true });
  const result = await running;
  assert.equal(result.ok, true);
  assert.deepEqual(sent(context, "Input.insertText"), [[{ tabId: context.firstTab }, "Input.insertText", { text: "hunter2" }]]);
  assert.equal(context.calls.windows.length, 1);
});

test("a declined password field refuses the typing, which never reaches the page", async () => {
  const context = await on(`${SHOP}/login`);
  context.page.focused = { type: "text", autocomplete: "current-password", name: "", id: "" };
  const opened = context.windowOpened();
  const receiving = context.socket.receive({ type: "command", ...typing(context.firstTab, "c9") });
  // A confirmation offers no "always": that answer declines.
  await answer(context, await opened, "always");
  await receiving;
  assert.deepEqual(context.socket.sent.at(-1), {
    type: "result",
    id: "c9",
    ok: false,
    error: { reason: "declined", message: `The person declined typing into a password or payment field on ${SHOP}.` }
  });
  assert.deepEqual(sent(context, "Input.insertText"), []);
});

test("typing into an ordinary field, and keys that type nothing, do not ask", async () => {
  const context = await on(`${SHOP}/search`);
  context.page.focused = { type: "search", autocomplete: "off", name: "q", id: "q" };
  assert.equal((await context.extension.runCommand(typing(context.firstTab))).ok, true);
  const keyDown = { tabId: context.firstTab, method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", key: "Tab" } };
  assert.equal((await context.extension.runCommand({ id: "c2", op: "cdp", params: keyDown })).ok, true);
  assert.equal(context.calls.windows.length, 0);
  assert.equal(sent(context, "Input.insertText").length, 1);
  assert.equal(sent(context, "Input.dispatchKeyEvent").length, 1);
});

test("a key event carrying text into a card field asks", async () => {
  const context = await on(`${SHOP}/pay`);
  context.page.focused = { type: "tel", autocomplete: "cc-number", name: "", id: "" };
  const keyDown = { tabId: context.firstTab, method: "Input.dispatchKeyEvent", params: { type: "keyDown", text: "4" } };
  const { window, running } = await asking(context, { id: "c1", op: "cdp", params: keyDown });
  assert.equal(promptOf(window).confirm, "sensitive-field");
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
  assert.deepEqual(sent(context, "Input.dispatchKeyEvent"), []);
});

test("any eval on a page with a card field asks, a read included: a script can write a field by ways no text check knows", async () => {
  const context = await on(`${SHOP}/pay`);
  context.page.focused = { type: "text", autocomplete: "", name: "card-number", id: "" };
  for (const [index, expression] of [
    "document.activeElement.value === ''",
    "document.activeElement.setRangeText('4111111111111111')",
    "document.activeElement['val' + 'ue'] = '4111111111111111'",
    "document.execCommand('insertHTML', false, '4111')"
  ].entries()) {
    const { window, running } = await asking(context, { id: `c${index}`, op: "eval", params: { tabId: context.firstTab, expression } });
    assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "sensitive-field", site: SHOP }, expression);
    await answer(context, window, "decline");
    assert.equal((await running).error.reason, "declined");
    assert.equal(sent(context, "Runtime.evaluate").some(([, , params]) => params.expression === expression), false, expression);
  }
  assert.deepEqual(context.calls.cancelledDownloads, []);
});

test("an eval on a page without a sensitive field does not ask", async () => {
  const context = await on(`${SHOP}/search`);
  context.page.focused = { type: "search", autocomplete: "off", name: "q", id: "q" };
  const reading = await context.extension.runCommand({ id: "c1", op: "eval", params: { tabId: context.firstTab, expression: "document.title" } });
  assert.equal(reading.ok, true);
  assert.equal(context.calls.windows.length, 0);
});

test("setting a node's value attribute checks that node", async () => {
  const context = await on(`${SHOP}/login`);
  context.page.nodes = { 7: { type: "password", autocomplete: "", name: "", id: "" }, 8: { type: "text", autocomplete: "", name: "user", id: "" } };
  const setValue = (nodeId, id) => ({ id, op: "cdp", params: { tabId: context.firstTab, method: "DOM.setAttributeValue", params: { nodeId, name: "value", value: "x" } } });
  assert.equal((await context.extension.runCommand(setValue(8, "c1"))).ok, true);
  assert.equal(context.calls.windows.length, 0);

  const { window, running } = await asking(context, setValue(7, "c2"));
  assert.equal(promptOf(window).confirm, "sensitive-field");
  await answer(context, window, "allow");
  assert.equal((await running).ok, true);
  assert.deepEqual(sent(context, "DOM.setAttributeValue").map(([, , params]) => params.nodeId), [8, 7]);
});

test("a click on an authorization page asks, even on an always-allowed site; a screenshot does not", async () => {
  const context = await on(CONSENT);
  assert.equal((await context.extension.runCommand({ id: "c1", op: "screenshot", params: { tabId: context.firstTab } })).ok, true);
  assert.equal(context.calls.windows.length, 0);

  const click = { tabId: context.firstTab, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y: 10, button: "left" } };
  const declined = await asking(context, { id: "c2", op: "cdp", params: click });
  assert.deepEqual(context.socket.sent.at(-1), { type: "asking", id: "c2" });
  assert.deepEqual(promptOf(declined.window), { id: promptOf(declined.window).id, confirm: "authorization", site: "https://accounts.example" });
  await answer(context, declined.window, "decline");
  const refused = await declined.running;
  assert.deepEqual(refused.error, { reason: "declined", message: "The person declined acting on an authorization page on https://accounts.example." });
  assert.deepEqual(sent(context, "Input.dispatchMouseEvent"), []);

  const allowed = await asking(context, { id: "c3", op: "cdp", params: click });
  await answer(context, allowed.window, "allow");
  assert.equal((await allowed.running).ok, true);
  assert.equal(sent(context, "Input.dispatchMouseEvent").length, 1);

  const evaluated = await asking(context, { id: "c4", op: "eval", params: { tabId: context.firstTab, expression: "document.title" } });
  assert.equal(promptOf(evaluated.window).confirm, "authorization");
  await answer(context, evaluated.window, "allow");
  assert.equal((await evaluated.running).value, 42);
});

test("a new site asks for the site first, then confirms the sensitive step", async () => {
  const context = await on(`${SHOP}/login`, { allowed: [] });
  context.page.focused = { type: "password", autocomplete: "", name: "", id: "" };
  const site = await asking(context, typing(context.firstTab));
  assert.deepEqual(promptOf(site.window), { id: promptOf(site.window).id, site: SHOP, op: "cdp", method: "Input.insertText" });
  const confirming = context.windowOpened();
  await answer(context, site.window, "always");
  const confirmation = await confirming;
  assert.equal(promptOf(confirmation).confirm, "sensitive-field");
  assert.deepEqual(sent(context, "Input.insertText"), []);
  await answer(context, confirmation, "allow");
  assert.equal((await site.running).ok, true);
  assert.equal(context.calls.windows.length, 2);
  assert.deepEqual(context.socket.sent.filter((message) => message.type === "asking"), [{ type: "asking", id: "c1" }, { type: "asking", id: "c1" }]);
});

// Starts a download and resolves with "suggested" or "cancelled", whichever the extension does.
function download(context, item) {
  return new Promise((resolve) => {
    context.chrome.downloads.cancel = async (downloadId) => {
      context.calls.cancelledDownloads.push(downloadId);
      resolve("cancelled");
    };
    const held = context.extension.onDeterminingFilename(item, () => resolve("suggested"));
    assert.equal(held, true);
  });
}

test("a download from a group tab waits for the person, and a declined one is cancelled", async () => {
  const context = await on(`${SHOP}/orders`, { project: "acme-shop" });
  const item = { id: 31, url: "https://cdn.example/files/invoice.pdf", referrer: `${SHOP}/orders`, filename: "/home/p/Downloads/invoice.pdf" };
  const opened = context.windowOpened();
  const allowing = download(context, item);
  const window = await opened;
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "download", site: SHOP, file: "invoice.pdf", project: "acme-shop" });
  await answer(context, window, "allow");
  assert.equal(await allowing, "suggested");

  const declinedOpened = context.windowOpened();
  const declining = download(context, { ...item, id: 32 });
  await answer(context, await declinedOpened, "decline");
  assert.equal(await declining, "cancelled");
  assert.deepEqual(context.calls.cancelledDownloads, [32]);
});

test("a download from another tab is not touched, nor any download when nothing is lent", async () => {
  const context = await on(`${SHOP}/orders`);
  const elsewhere = { id: 41, url: "https://news.example/report.pdf", referrer: "https://news.example/today", filename: "report.pdf" };
  assert.equal(await download(context, elsewhere), "suggested");
  assert.equal(context.calls.windows.length, 0);

  await context.extension.stop();
  assert.equal(context.extension.onDeterminingFilename({ ...elsewhere, referrer: `${SHOP}/orders` }, () => {}), undefined);
  assert.deepEqual(context.calls.cancelledDownloads, []);
});

test("a page that redefines activeElement cannot hide its password field: the probe runs in an isolated world", async () => {
  const context = await on(`${SHOP}/login`);
  const redefine = "Object.defineProperty(document, 'activeElement', { get: () => document.body })";
  assert.equal((await context.extension.runCommand({ id: "c1", op: "eval", params: { tabId: context.firstTab, expression: redefine } })).ok, true);
  context.page.focused = { type: "password", autocomplete: "", name: "pw", id: "" };
  const { window, running } = await asking(context, typing(context.firstTab, "c2"));
  assert.equal(promptOf(window).confirm, "sensitive-field");
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
  const probes = context.calls.sendCommand.filter(([, method, params]) => method === "Runtime.evaluate" && params.expression === background.FOCUSED_FIELD_PROBE);
  assert.ok(probes.length > 0 && probes.every(([, , params]) => params.contextId === 77), "every probe runs in the isolated world");
});

test("a script that writes a password field's value asks, with only the body focused", async () => {
  const context = await on(`${SHOP}/login`);
  context.page.fields = [{ type: "password", autocomplete: "", name: "", id: "" }];
  const expression = "document.querySelector('[type=password]').value='hunter2'";
  const { window, running } = await asking(context, { id: "c1", op: "eval", params: { tabId: context.firstTab, expression } });
  assert.equal(promptOf(window).confirm, "sensitive-field");
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
  assert.equal(sent(context, "Runtime.evaluate").some(([, , params]) => params.expression === expression), false);
});

test("Object.assign, Reflect.set, [\"value\"] and any called function ask on a page with a sensitive field", async () => {
  const context = await on(`${SHOP}/pay`);
  context.page.fields = [{ type: "text", autocomplete: "cc-number", name: "", id: "" }];
  const commands = [
    { op: "eval", params: { tabId: context.firstTab, expression: "Object.assign(document.forms[0].elements[1], { value: '4111' })" } },
    { op: "eval", params: { tabId: context.firstTab, expression: "Reflect.set(field, 'value', '4111')" } },
    { op: "eval", params: { tabId: context.firstTab, expression: "field[\"value\"] = '4111'" } },
    { op: "cdp", params: { tabId: context.firstTab, method: "Runtime.callFunctionOn",
      params: { objectId: "x", functionDeclaration: "function () { this.value = '4111'; }" } } },
    { op: "cdp", params: { tabId: context.firstTab, method: "Runtime.callFunctionOn",
      params: { objectId: "x", functionDeclaration: "function () { this.setRangeText('4111'); }" } } },
    { op: "cdp", params: { tabId: context.firstTab, method: "Runtime.evaluate", params: { expression: "field['val' + 'ue'] = '4111'" } } }
  ];
  for (const [index, command] of commands.entries()) {
    const { window, running } = await asking(context, { id: `c${index}`, ...command });
    assert.equal(promptOf(window).confirm, "sensitive-field", JSON.stringify(command));
    await answer(context, window, "decline");
    assert.equal((await running).error.reason, "declined");
  }
});

test("a script that writes values on a page without a sensitive field does not ask", async () => {
  const context = await on(`${SHOP}/search`);
  context.page.fields = [{ type: "search", autocomplete: "off", name: "q", id: "q" }];
  const expression = "document.querySelector('[name=q]').value = 'shoes'";
  assert.equal((await context.extension.runCommand({ id: "c1", op: "eval", params: { tabId: context.firstTab, expression } })).ok, true);
  assert.equal(context.calls.windows.length, 0);
});

// The focused-field probe, run against a stand-in document as the isolated world would run it.
function probe(document) {
  return new Function("document", `return ${background.FOCUSED_FIELD_PROBE};`)(document);
}

test("the focused-field probe counts a focused frame it cannot read as sensitive, and follows one it can", () => {
  const crossOrigin = { activeElement: { tagName: "IFRAME", contentDocument: null } };
  assert.equal(isSensitiveField(probe(crossOrigin)), true);
  const throwing = { activeElement: { tagName: "IFRAME", get contentDocument() { throw new Error("blocked"); } } };
  assert.equal(isSensitiveField(probe(throwing)), true);
  const field = { tagName: "INPUT", type: "text", id: "q", getAttribute: (name) => ({ name: "q", autocomplete: "off" })[name] ?? null };
  const sameOrigin = { activeElement: { tagName: "IFRAME", contentDocument: { activeElement: field } } };
  assert.deepEqual(probe(sameOrigin), { type: "text", autocomplete: "off", name: "q", id: "q" });
  assert.equal(isSensitiveField(probe(sameOrigin)), false);
});

test("typing into a cross-origin iframe, such as a payment field, asks", async () => {
  const context = await on(`${SHOP}/pay`);
  context.page.focused = probe({ activeElement: { tagName: "IFRAME", contentDocument: null } });
  const { window, running } = await asking(context, typing(context.firstTab));
  assert.equal(promptOf(window).confirm, "sensitive-field");
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
  assert.deepEqual(sent(context, "Input.insertText"), []);
});

test("a click on a device-login page asks", async () => {
  const context = await on("https://github.com/login/device");
  const click = { tabId: context.firstTab, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 1, button: "left" } };
  const { window, running } = await asking(context, { id: "c1", op: "cdp", params: click });
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "authorization", site: "https://github.com" });
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
});

test("a blob download from a group tab's site asks, by the blob's own origin", async () => {
  const context = await on(`${SHOP}/orders`);
  const opened = context.windowOpened();
  const declining = download(context, { id: 51, url: `blob:${SHOP}/6f1c-44`, referrer: `${SHOP}/orders`, filename: "export.csv" });
  const window = await opened;
  assert.deepEqual(promptOf(window), { id: promptOf(window).id, confirm: "download", site: SHOP, file: "export.csv" });
  await answer(context, window, "decline");
  assert.equal(await declining, "cancelled");

  const bare = context.windowOpened();
  const asked = download(context, { id: 52, url: `blob:${SHOP}/7a2d-55`, referrer: "", filename: "export.csv" });
  await answer(context, await bare, "allow");
  assert.equal(await asked, "suggested");
});

test("a download with no referrer asks while a group tab shows a web page", async () => {
  const context = await on(`${SHOP}/orders`);
  const opened = context.windowOpened();
  const asked = download(context, { id: 61, url: "https://cdn.example/files/report.pdf", referrer: "", filename: "report.pdf" });
  const window = await opened;
  assert.equal(promptOf(window).confirm, "download");
  await answer(context, window, "decline");
  assert.equal(await asked, "cancelled");
});

test("setting a node's attributes as text, or its outer HTML, checks that node and the fields inside it", async () => {
  const context = await on(`${SHOP}/login`);
  context.page.nodes = {
    7: { type: "password", autocomplete: "", name: "", id: "" },
    8: { type: "text", autocomplete: "", name: "user", id: "" },
    // A form: the node itself, then the fields inside it.
    9: [{ type: "", autocomplete: "", name: "login", id: "" }, { type: "password", autocomplete: "", name: "pw", id: "" }]
  };
  const cdp = (id, method, params) => ({ id, op: "cdp", params: { tabId: context.firstTab, method, params } });
  assert.equal((await context.extension.runCommand(cdp("c1", "DOM.setAttributesAsText", { nodeId: 8, text: "value=x" }))).ok, true);
  assert.equal((await context.extension.runCommand(cdp("c2", "DOM.setOuterHTML", { nodeId: 8, outerHTML: "<input value=x>" }))).ok, true);
  assert.equal(context.calls.windows.length, 0);

  for (const [id, method, params] of [
    ["c3", "DOM.setAttributesAsText", { nodeId: 7, text: "value=\"hunter2\"" }],
    ["c4", "DOM.setOuterHTML", { nodeId: 7, outerHTML: "<input type=password value=hunter2>" }],
    ["c5", "DOM.setOuterHTML", { nodeId: 9, outerHTML: "<form><input type=password value=hunter2></form>" }]
  ]) {
    const { window, running } = await asking(context, cdp(id, method, params));
    assert.equal(promptOf(window).confirm, "sensitive-field", `${method} ${params.nodeId}`);
    await answer(context, window, "decline");
    assert.equal((await running).error.reason, "declined");
  }
  assert.deepEqual(sent(context, "DOM.setOuterHTML").map(([, , params]) => params.nodeId), [8]);
  assert.deepEqual(sent(context, "DOM.setAttributesAsText").map(([, , params]) => params.nodeId), [8]);
});

test("the node probe reads the node and every field inside it", () => {
  const field = (attributes) => ({ type: attributes.type || "", id: "", getAttribute: (name) => attributes[name] ?? null });
  const password = field({ type: "password", name: "pw" });
  const form = { ...field({ name: "login" }), querySelectorAll: () => [password] };
  const read = (node) => new Function(`return (${background.NODE_FIELD_PROBE});`)().call(node);
  assert.deepEqual(read(form), [{ type: "", autocomplete: "", name: "login", id: "" }, { type: "password", autocomplete: "", name: "pw", id: "" }]);
  assert.deepEqual(read(field({ type: "text", name: "q" })), [{ type: "text", autocomplete: "", name: "q", id: "" }]);
});

test("a page or node with more fields than the probes list counts as sensitive, wherever its password field is", () => {
  // probeTarget's own rule: a listed page or node is harmless only when it is a list with no sensitive field.
  const asks = (value) => !Array.isArray(value) || value.some(isSensitiveField);
  const field = (attributes) => ({ type: attributes.type || "", id: "", getAttribute: (name) => attributes[name] ?? null });
  const grid = (count) => [...Array.from({ length: count }, (_, index) => field({ type: "text", name: `cell${index}` })),
    field({ type: "password", name: "pw" })];
  const page = (fields) => ({ querySelectorAll: (selector) => (selector === "input, textarea, select" ? fields : []) });
  const readPage = (document) => new Function("document", `return ${background.PAGE_FIELDS_PROBE};`)(document);
  const readNode = (fields) => new Function(`return (${background.NODE_FIELD_PROBE});`)()
    .call({ ...field({ name: "grid" }), querySelectorAll: () => fields });
  for (const cells of [10, 2000]) {
    assert.equal(asks(readPage(page(grid(cells)))), true, `page, password after ${cells} fields`);
    assert.equal(asks(readNode(grid(cells))), true, `node, password after ${cells} fields`);
  }
  assert.equal(asks(readPage(page(grid(10).slice(0, -1)))), false);
});

test("a script that writes through the value setter's descriptor asks on a page with a sensitive field", async () => {
  const context = await on(`${SHOP}/pay`);
  context.page.fields = [{ type: "text", autocomplete: "cc-number", name: "", id: "" }];
  for (const [index, expression] of [
    "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '4111')",
    "const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value'); set.call(field, '4111')",
    "setter.set.apply(field, ['4111'])"
  ].entries()) {
    const { window, running } = await asking(context, { id: `c${index}`, op: "eval", params: { tabId: context.firstTab, expression } });
    assert.equal(promptOf(window).confirm, "sensitive-field", expression);
    await answer(context, window, "decline");
    assert.equal((await running).error.reason, "declined");
  }
  assert.equal(sent(context, "Runtime.evaluate").some(([, , params]) => /4111/u.test(params.expression)), false);
});

test("a node the isolated world cannot resolve counts as sensitive, so writing its value asks", async () => {
  const context = await on(`${SHOP}/login`);
  const sendCommand = context.chrome.debugger.sendCommand;
  context.chrome.debugger.sendCommand = async (target, method, params) =>
    (method === "DOM.resolveNode" ? { object: { type: "undefined" } } : sendCommand(target, method, params));
  const setValue = { tabId: context.firstTab, method: "DOM.setAttributeValue", params: { nodeId: 5, name: "value", value: "x" } };
  const { window, running } = await asking(context, { id: "c1", op: "cdp", params: setValue });
  assert.equal(promptOf(window).confirm, "sensitive-field");
  await answer(context, window, "decline");
  assert.equal((await running).error.reason, "declined");
  assert.deepEqual(sent(context, "DOM.setAttributeValue"), []);
});

// Runs a command and declines the confirmation it asks: { prompt, result }, prompt null when it ran without asking.
async function declining(context, command) {
  const opened = context.windowOpened();
  const running = context.extension.runCommand(command);
  const window = await Promise.race([opened, running.then(() => null)]);
  if (window) await answer(context, window, "decline");
  return { prompt: window && promptOf(window), result: await running };
}

// The tab's next page commits as the debugger attaches, as a navigation that was loading does.
function commitOnAttach(context, tab, next = tab.pendingUrl) {
  const attach = context.chrome.debugger.attach;
  context.chrome.debugger.attach = async (target, version) => {
    Object.assign(tab, { url: next, pendingUrl: undefined });
    return attach(target, version);
  };
}

test("a tab still loading an authorization page asks before it is driven, as the page itself does", async () => {
  const click = (tabId) => ({ tabId, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y: 10, button: "left" } });
  // Straight after open: the tab shows nothing yet and loads the authorization page.
  const opened = await lent({ allowed: ["https://accounts.example"] });
  Object.assign(opened.tabs.get(opened.firstTab), { url: "", pendingUrl: CONSENT });
  const fresh = await declining(opened, { id: "c1", op: "cdp", params: click(opened.firstTab) });
  assert.deepEqual([fresh.prompt?.confirm, fresh.prompt?.site, fresh.result.error?.reason], ["authorization", "https://accounts.example", "declined"]);
  assert.deepEqual(sent(opened, "Input.dispatchMouseEvent"), []);

  // A navigation within one site, from an ordinary page to its authorization page, that commits as the debugger attaches.
  const authorize = `${SHOP}/oauth/authorize?client_id=app&response_type=code`;
  const moving = await on(`${SHOP}/account`);
  const tab = moving.tabs.get(moving.firstTab);
  tab.pendingUrl = authorize;
  commitOnAttach(moving, tab);
  const pending = await declining(moving, { id: "c2", op: "eval", params: { tabId: moving.firstTab, expression: "document.forms[0].submit()" } });
  assert.deepEqual([pending.prompt?.confirm, pending.prompt?.site, pending.result.error?.reason], ["authorization", SHOP, "declined"]);
  assert.equal(sent(moving, "Runtime.evaluate").some(([, , params]) => /submit/u.test(params.expression)), false);
});

test("a tab that reaches an authorization page of the same site only after it was checked is refused, never driven", async () => {
  const context = await on(`${SHOP}/account`);
  commitOnAttach(context, context.tabs.get(context.firstTab), `${SHOP}/oauth/authorize?client_id=app&response_type=code`);
  const click = { tabId: context.firstTab, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y: 10, button: "left" } };
  const { prompt, result } = await declining(context, { id: "c1", op: "cdp", params: click });
  assert.deepEqual([prompt, result.ok, result.error?.reason], [null, false, "refused-url"]);
  assert.deepEqual(sent(context, "Input.dispatchMouseEvent"), []);
});

test("typing into a tab that is still loading a page asks: the field it lands in is not known yet", async () => {
  // Straight after open, the tab loading a sign-in page.
  const opened = await lent({ allowed: [SHOP] });
  Object.assign(opened.tabs.get(opened.firstTab), { url: "", pendingUrl: `${SHOP}/login` });
  opened.page.focused = { type: "password", autocomplete: "", name: "pw", id: "" };
  const fresh = await declining(opened, typing(opened.firstTab));
  assert.deepEqual([fresh.prompt?.confirm, fresh.prompt?.site, fresh.result.error?.reason], ["sensitive-field", SHOP, "declined"]);
  assert.deepEqual(sent(opened, "Input.insertText"), []);

  // A search page whose focused field is harmless, loading the site's sign-in page, which may focus its password field.
  const moving = await on(`${SHOP}/search`);
  moving.tabs.get(moving.firstTab).pendingUrl = `${SHOP}/login`;
  moving.page.focused = { type: "search", autocomplete: "off", name: "q", id: "q" };
  const pending = await declining(moving, typing(moving.firstTab, "c2"));
  assert.deepEqual([pending.prompt?.confirm, pending.result.error?.reason], ["sensitive-field", "declined"]);
  assert.deepEqual(sent(moving, "Input.insertText"), []);
});

test("the field probes reuse one isolated world per page for the loan, and make a new one after a navigation", async () => {
  const context = await on(`${SHOP}/search`);
  context.page.focused = { type: "search", autocomplete: "off", name: "q", id: "q" };
  assert.equal((await context.extension.runCommand(typing(context.firstTab, "c1"))).ok, true);
  assert.equal((await context.extension.runCommand(typing(context.firstTab, "c2"))).ok, true);
  assert.equal(sent(context, "Page.createIsolatedWorld").length, 1);
  context.page.loaderId = "loader-2";
  assert.equal((await context.extension.runCommand(typing(context.firstTab, "c3"))).ok, true);
  assert.equal(sent(context, "Page.createIsolatedWorld").length, 2);
  const probes = sent(context, "Runtime.evaluate").filter(([, , params]) => params.expression === background.FOCUSED_FIELD_PROBE);
  assert.ok(probes.length === 3 && probes.every(([, , params]) => params.contextId === 77));
});
