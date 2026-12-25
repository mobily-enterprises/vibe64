import vm from "node:vm";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PREVIEW_BRIDGE_VERSION,
  PREVIEW_DIAGNOSTICS_REQUEST_MESSAGE_TYPE,
  PREVIEW_DIAGNOSTICS_RESPONSE_MESSAGE_TYPE,
  PREVIEW_IDENTITY_REQUEST_MESSAGE_TYPE,
  PREVIEW_IDENTITY_RESPONSE_MESSAGE_TYPE,
  PREVIEW_INTERACTION_MESSAGE_TYPE,
  PREVIEW_PICK_RESULT_MESSAGE_TYPE,
  PREVIEW_PICK_START_MESSAGE_TYPE,
  PREVIEW_PICK_STOP_MESSAGE_TYPE,
  PREVIEW_PRESENCE_INTERVAL_MS,
  PREVIEW_PRESENCE_PATH,
  PREVIEW_RECORDING_MESSAGE_TYPE
} from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";
import { injectLaunchPreviewBridge } from "../../packages/vibe64-terminals/src/server/launchPreviewBridge.js";
import { shouldRedactLogField } from "../../packages/vibe64-core/src/server/logging.js";
import { isSecretFieldName } from "../../packages/vibe64-core/src/shared/secretFieldNames.js";

// Runs the real injected bridge, and the project locator it inlines, against a
// small fake page: Pick and recorded interactions, as the editor drives them.
const EDITOR_ORIGIN = "https://editor.example";
const RECORDING_ID = "rec_abcdefghijklmnopqrst";
const HEADER = "x-vibe64-interaction";

function matchesSelector(node, selector) {
  return selector.split(",").some((part) => {
    const [, tag, attribute, value] = part.trim().match(/^([a-z0-9]*)(?:\[([a-z-]+)(?:=([a-z]+))?\])?$/u) || [];
    if (tag === undefined) return false;
    if (tag && node.tagName.toLowerCase() !== tag) return false;
    if (!attribute) return Boolean(tag);
    const actual = node.getAttribute(attribute);
    return value === undefined ? actual !== null : actual === value;
  });
}

class FakeElement {
  constructor(tag, attributes = {}, children = [], properties = {}) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attributes = { ...attributes };
    this.childNodes = [];
    this.parentNode = null;
    this.style = {};
    Object.assign(this, properties);
    for (const child of children) this.append(typeof child === "string" ? { nodeType: 3, nodeValue: child } : child);
  }
  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? String(this.attributes[name]) : null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  remove() {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  closest(selector) {
    for (let node = this; node?.nodeType === 1; node = node.parentNode) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  }
  getBoundingClientRect() {
    return { left: 12, top: 40, width: 120, height: 32 };
  }
}

const el = (tag, attributes, children, properties) => new FakeElement(tag, attributes, children, properties);

// A socket whose events the test fires; the bridge wraps it like the browser's.
class FakeWebSocket {
  constructor(url) {
    this.url = String(url);
    this.listeners = new Map();
    this.sent = [];
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  send(data) { this.sent.push(data); }
  receive(data) { for (const listener of this.listeners.get("message") || []) listener({ data }); }
}

function bridgePage({
  debug = false, fetchAnswer = null, locatorSource = "", parentOrigins = [EDITOR_ORIGIN], recording = null,
  visibilityState = "visible"
} = {}) {
  const messages = [];
  // The page's presence beacons and its repeating timers, which the test runs by hand.
  const beacons = [];
  const intervals = new Map();
  let nextInterval = 1;
  const documentListeners = new Map();
  const targetOrigins = [];
  const listeners = new Map();
  const fetches = [];
  const xhrHeaders = [];
  let clock = 10000;
  const html = el("html");
  const body = el("body");
  html.append(body);
  class FakeXhr {
    addEventListener() {}
  }
  FakeXhr.prototype.open = function open() {};
  FakeXhr.prototype.send = function send() {};
  FakeXhr.prototype.setRequestHeader = function setRequestHeader(name, value) {
    xhrHeaders.push([String(name).toLowerCase(), value]);
  };
  const window = {
    location: new URL("https://preview.example/notes"),
    history: {},
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    parent: { postMessage: (value, targetOrigin) => { messages.push(value); targetOrigins.push(targetOrigin); } },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    fetch: async (input, init = {}) => {
      fetches.push({ url: String(input?.url || input), headers: new Headers(init?.headers || input?.headers || {}) });
      if (fetchAnswer) return fetchAnswer(String(input?.url || input));
      return { status: 200, statusText: "OK", url: String(input), headers: new Headers(),
        clone() { return { headers: new Headers(), body: null, text: async () => "" }; } };
    },
    XMLHttpRequest: FakeXhr,
    WebSocket: FakeWebSocket
  };
  const document = {
    readyState: "complete",
    title: "Notes",
    documentElement: html,
    body,
    createElement: (tag) => el(tag),
    getElementById(id) {
      const find = (node) => node.getAttribute?.("id") === id ? node : (node.childNodes || []).map(find).find(Boolean);
      return find(html) || null;
    },
    visibilityState,
    addEventListener(type, listener) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(listener);
    }
  };
  const navigator = { sendBeacon: (url) => { beacons.push(String(url)); return true; } };
  const setInterval = (callback, ms) => { intervals.set(nextInterval, { callback, ms }); return nextInterval++; };
  const clearInterval = (id) => { intervals.delete(id); };
  const context = vm.createContext({ window, document, navigator, URL, Headers, Request, ErrorEvent: class ErrorEvent {},
    queueMicrotask, setTimeout, setInterval, clearInterval, performance: { now: () => clock } });
  const page = injectLaunchPreviewBridge("<head></head>", {
    debug,
    locatorSource,
    parentOrigins,
    recording,
    targetOrigin: "http://127.0.0.1:4000"
  });
  const scripts = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gu)].map((match) => match[1]);
  for (const script of scripts) vm.runInContext(script, context);
  function event(type, target, fields = {}) {
    let prevented = false;
    let stopped = false;
    return {
      type, target, isTrusted: true, ...fields,
      preventDefault() { prevented = true; },
      stopImmediatePropagation() { stopped = true; },
      get prevented() { return prevented; },
      get stopped() { return stopped; }
    };
  }
  return {
    body, beacons, context, html, intervals, messages, scripts, targetOrigins, fetches, xhrHeaders,
    // The tab is shown or hidden, as the browser tells the page.
    setVisibility(value) {
      document.visibilityState = value;
      for (const listener of documentListeners.get("visibilitychange") || []) listener({ type: "visibilitychange" });
    },
    // Each repeating timer's interval elapses once.
    tick() {
      for (const { callback } of [...intervals.values()]) callback();
    },
    dispatch(type, target, fields) {
      const value = event(type, target, fields);
      for (const listener of listeners.get(type) || []) {
        listener(value);
        if (value.stopped) break;
      }
      return value;
    },
    post(data, origin = EDITOR_ORIGIN) {
      for (const listener of listeners.get("message") || []) listener({ data, origin, source: window.parent });
    },
    of: (type) => messages.filter((message) => message.type === type),
    overlay: () => html.childNodes.find((node) => node.getAttribute?.("data-vibe64-preview-pick") === "1") || null,
    advance(ms) { clock += ms; },
    fetch: (...args) => window.fetch(...args),
    diagnostics() {
      this.post({ type: PREVIEW_DIAGNOSTICS_REQUEST_MESSAGE_TYPE, requestId: "diagnostics" });
      return messages.filter((message) => message.type === PREVIEW_DIAGNOSTICS_RESPONSE_MESSAGE_TYPE).at(-1).diagnostics;
    },
    // Counts the page's own JSON.stringify calls from here on.
    countStringify() {
      return vm.runInContext(`(() => {
        const original = JSON.stringify;
        const counter = { calls: 0 };
        JSON.stringify = function (...args) { counter.calls += 1; return original.apply(this, args); };
        return counter;
      })()`, context);
    },
    xhr(url) {
      const request = new window.XMLHttpRequest();
      request.open("POST", url);
      request.send("{}");
    }
  };
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));
const locator = `globalThis.__jskitLocateElement = (element) => {
  for (let node = element; node; node = node.parentNode) {
    if (node.vueFile) return { file: node.vueFile, name: node.vueName };
  }
  return null;
};`;

test("Pick outlines the element, prevents only its own click, and answers with the locator's component", async () => {
  const page = bridgePage({ locatorSource: locator });
  const save = el("button", {}, ["Save ", el("span", {}, ["draft"])]);
  const card = el("section", {}, [save], { vueFile: "/srv/source/src/components/NoteCard.vue", vueName: "NoteCard" });
  page.body.append(card);

  const ordinary = page.dispatch("click", save);
  assert.equal(ordinary.prevented, false, "a click outside Pick is left alone");
  assert.equal(page.overlay(), null);

  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  const overlay = page.overlay();
  assert.ok(overlay, "Pick adds its outline");
  assert.match(overlay.style.cssText, /pointer-events:none/u);
  page.dispatch("pointermove", save);
  assert.equal(overlay.style.display, "block");
  assert.equal(overlay.style.left, "12px");
  assert.equal(overlay.childNodes[0].textContent, "NoteCard");
  assert.equal(page.dispatch("pointerdown", save).prevented, true);
  const picked = page.dispatch("click", save);
  assert.equal(picked.prevented, true);
  assert.equal(picked.stopped, true);
  assert.equal(page.overlay(), null, "the outline goes once the pick is made");
  assert.deepEqual(JSON.parse(JSON.stringify(page.of(PREVIEW_PICK_RESULT_MESSAGE_TYPE))), [{
    componentFile: "/srv/source/src/components/NoteCard.vue",
    componentName: "NoteCard",
    elementLabel: "button \"Save draft\"",
    type: PREVIEW_PICK_RESULT_MESSAGE_TYPE,
    version: PREVIEW_BRIDGE_VERSION
  }]);
  assert.equal(page.dispatch("click", save).prevented, false, "the next click is the app's again");
});

test("Pick takes the editor's primary colour, and the default for a missing or unsafe one", () => {
  const page = bridgePage();
  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE, color: "#1565C0", onColor: "#000000" });
  assert.match(page.overlay().style.cssText, /border:2px solid #1565C0;/u);
  assert.match(page.overlay().childNodes[0].style.cssText, /background:#1565C0;color:#000000;/u);
  page.post({ type: PREVIEW_PICK_STOP_MESSAGE_TYPE });

  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE, color: "red;background:url(https://evil.example)", onColor: 7 });
  assert.match(page.overlay().style.cssText, /border:2px solid #6750a4;/u);
  assert.match(page.overlay().childNodes[0].style.cssText, /background:#6750a4;color:#ffffff;/u);
  assert.doesNotMatch(page.overlay().style.cssText, /evil/u);
  page.post({ type: PREVIEW_PICK_STOP_MESSAGE_TYPE });

  // An editor from before colours were sent still gets the highlight.
  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  assert.match(page.overlay().style.cssText, /border:2px solid #6750a4;/u);
});

test("Escape and the editor's stop end Pick, and a page without a locator picks no component", () => {
  const page = bridgePage();
  const link = el("a", { href: "/help", title: "Help" }, ["Help"]);
  page.body.append(link);

  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  const escape = page.dispatch("keydown", link, { key: "Escape" });
  assert.equal(escape.prevented, true);
  assert.equal(page.overlay(), null);
  assert.deepEqual(page.of(PREVIEW_PICK_RESULT_MESSAGE_TYPE).map(({ cancelled }) => cancelled), [true]);

  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  page.post({ type: PREVIEW_PICK_STOP_MESSAGE_TYPE });
  assert.equal(page.overlay(), null);
  assert.equal(page.dispatch("click", link).prevented, false);

  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  page.dispatch("click", link);
  const [, result] = page.of(PREVIEW_PICK_RESULT_MESSAGE_TYPE);
  assert.equal(result.componentFile, null);
  assert.equal(result.componentName, null);
  assert.equal(result.elementLabel, "link \"Help\"");
});

test("a foreign parent can neither start Pick nor turn recording on, and replies go only to the editor", async () => {
  const page = bridgePage({ locatorSource: locator });
  const button = el("button", {}, ["Add"]);
  page.body.append(button);
  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE }, "https://evil.example");
  assert.equal(page.overlay(), null);
  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 1 }, "https://evil.example");
  page.dispatch("click", button);
  assert.equal(page.of(PREVIEW_INTERACTION_MESSAGE_TYPE).length, 0);

  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 1 });
  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  page.dispatch("click", button);
  await nextTask();
  page.dispatch("click", button);
  assert.ok(page.targetOrigins.length > 2);
  assert.ok(page.targetOrigins.every((origin) => origin === EDITOR_ORIGIN), "no reply uses targetOrigin *");
  assert.deepEqual(page.of(PREVIEW_INTERACTION_MESSAGE_TYPE).map(({ id }) => id), ["i_0001"], "a pick click is not an interaction");

  const silent = bridgePage({ parentOrigins: [] });
  silent.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  assert.equal(silent.overlay(), null, "a bridge with no known editor ignores every parent");
});

test("a recorded click, submit and Enter each start one interaction, numbered from the editor's next number", async () => {
  const page = bridgePage({ locatorSource: locator, recording: { active: true, recordingId: RECORDING_ID } });
  const save = el("button", { type: "submit" }, ["Save"]);
  const title = el("input", { id: "title", type: "text" }, [], { value: "my typed title" });
  const notes = el("textarea", {}, ["first draft text"]);
  const form = el("form", { "aria-label": "New note" }, [el("label", { for: "title" }, ["Title"]), title, notes, save],
    { vueFile: "src/components/NoteForm.vue" });
  title.labels = [form.childNodes[0]];
  page.body.append(form);

  page.dispatch("click", save);
  assert.equal(page.of(PREVIEW_INTERACTION_MESSAGE_TYPE).length, 0, "nothing is numbered before the editor says where to start");

  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 7 });
  const click = page.dispatch("click", save);
  page.dispatch("submit", form, { submitter: save });
  assert.equal(click.prevented, false, "recording prevents nothing");
  await nextTask();
  page.dispatch("submit", form);
  await nextTask();
  page.dispatch("keydown", title, { key: "Enter" });
  await nextTask();
  page.dispatch("keydown", notes, { key: "Enter" });
  page.dispatch("keydown", title, { key: "a" });
  page.dispatch("click", save, { isTrusted: false });

  const interactions = JSON.parse(JSON.stringify(page.of(PREVIEW_INTERACTION_MESSAGE_TYPE)));
  assert.deepEqual(interactions.map(({ id, kind, elementLabel, componentFile }) => ({ id, kind, elementLabel, componentFile })), [
    { id: "i_0007", kind: "click", elementLabel: "button \"Save\"", componentFile: "src/components/NoteForm.vue" },
    { id: "i_0008", kind: "submit", elementLabel: "form \"New note\"", componentFile: "src/components/NoteForm.vue" },
    { id: "i_0009", kind: "enter", elementLabel: "textbox \"Title\"", componentFile: "src/components/NoteForm.vue" }
  ]);
  assert.ok(interactions.every((message) => !Number.isNaN(Date.parse(message.at)) && message.version === PREVIEW_BRIDGE_VERSION));
  assert.doesNotMatch(JSON.stringify(page.messages), /my typed title|first draft/u, "typed values never leave the page");

  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 2 });
  await nextTask();
  page.dispatch("click", save);
  assert.equal(page.of(PREVIEW_INTERACTION_MESSAGE_TYPE).at(-1).id, "i_0010", "a lower number from the editor never reuses an id");

  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: false, recordingId: null });
  await nextTask();
  page.dispatch("click", save);
  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: "rec_not-valid", nextInteraction: 1 });
  await nextTask();
  page.dispatch("click", save);
  assert.equal(page.of(PREVIEW_INTERACTION_MESSAGE_TYPE).length, 4, "no interaction once recording is off or its id is not a recording id");
});

test("same-origin fetch and XHR within 1 s of an interaction carry its id; cross-origin and later ones never do", async () => {
  const page = bridgePage();
  const add = el("button", {}, ["Add"]);
  page.body.append(add);
  await page.fetch("/api/notes");
  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 1 });
  page.dispatch("click", add);
  page.advance(400);
  await page.fetch("/api/notes", { method: "POST", headers: { "content-type": "application/json" } });
  await page.fetch(new Request("https://preview.example/api/tags", { headers: { accept: "application/json" } }));
  await page.fetch("https://api.other.example/track", { method: "POST" });
  await page.fetch("http://127.0.0.1:4000/api/direct");
  page.xhr("/api/legacy");
  page.xhr("https://api.other.example/legacy");
  page.advance(601);
  await page.fetch("/api/late");
  page.xhr("/api/late");

  const sent = page.fetches.map(({ url, headers }) => [url, headers.get(HEADER)]);
  assert.deepEqual(sent, [
    ["/api/notes", null],
    ["/api/notes", "i_0001"],
    ["https://preview.example/api/tags", "i_0001"],
    ["https://api.other.example/track", null],
    ["http://127.0.0.1:4000/api/direct", null],
    ["/api/late", null]
  ]);
  assert.equal(page.fetches[1].headers.get("content-type"), "application/json", "the app's own headers stay");
  assert.equal(page.fetches[2].headers.get("accept"), "application/json", "a Request's own headers stay");
  assert.deepEqual(page.xhrHeaders.filter(([name]) => name === HEADER), [[HEADER, "i_0001"]]);

  await nextTask();
  page.dispatch("click", add);
  await page.fetch("/api/notes");
  assert.equal(page.fetches.at(-1).headers.get(HEADER), "i_0002", "the next interaction takes over");

  // The editor moving the numbering on means another page of the recording
  // already holds i_0002: its later requests are no longer tagged with it.
  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 9 });
  await page.fetch("/api/notes");
  assert.equal(page.fetches.at(-1).headers.get(HEADER), null, "a refused interaction tags nothing more");
  await nextTask();
  page.dispatch("click", add);
  await page.fetch("/api/notes");
  assert.equal(page.fetches.at(-1).headers.get(HEADER), "i_0009", "numbering continues from the editor's number");
});

test("labels use role or tag and a visible label, never values, and a password field stays generic", async () => {
  const page = bridgePage();
  page.post({ type: PREVIEW_RECORDING_MESSAGE_TYPE, active: true, recordingId: RECORDING_ID, nextInteraction: 1 });
  const password = el("input", { type: "password", "aria-label": "Account password" }, [], { value: "hunter2" });
  const email = el("input", { type: "email", placeholder: "you@example.com" }, [], { value: "person@private.example" });
  const country = el("select", { "aria-labelledby": "country-label" }, [el("option", {}, ["France"]), el("option", {}, ["Italy"])]);
  const countryLabel = el("span", { id: "country-label" }, ["Country"]);
  const editor = el("div", { role: "textbox" }, ["typed into a rich editor"], { isContentEditable: true });
  const long = el("div", { role: "button" }, ["A".repeat(60)]);
  const icon = el("span", {}, []);
  const iconButton = el("button", { "aria-label": "Close dialog" }, [icon]);
  const plain = el("div", {}, ["Customer Ada Lovelace, account 42"]);
  const checkbox = el("input", { type: "checkbox" }, [], { checked: true });
  const remember = el("label", {}, ["Remember me ", checkbox]);
  checkbox.labels = [remember];
  page.body.append(password, email, countryLabel, country, editor, long, iconButton, plain, remember);

  for (const element of [password, email, country, editor, long, icon, plain, checkbox]) {
    page.dispatch("click", element);
    await nextTask();
  }
  const labels = page.of(PREVIEW_INTERACTION_MESSAGE_TYPE).map(({ elementLabel }) => elementLabel);
  assert.deepEqual(labels, [
    "password field",
    "textbox \"you@example.com\"",
    "combobox \"Country\"",
    "textbox",
    `button "${"A".repeat(39)}…"`,
    "button \"Close dialog\"",
    "div",
    "checkbox \"Remember me\""
  ]);
  assert.doesNotMatch(JSON.stringify(page.messages), /hunter2|Account password|private\.example|France|Italy|rich editor|Lovelace/u);
});

test("the locator runs as its own script, cannot close the bridge's element, and a broken one leaves the bridge working", () => {
  const html = injectLaunchPreviewBridge("<head></head>", {
    locatorSource: "globalThis.__jskitLocateElement = () => ({ file: \"</script><script>alert(1)</script>\" }); // <!-- x",
    parentOrigins: [EDITOR_ORIGIN]
  });
  assert.equal(html.match(/<\/script>/giu).length, 2, "only the bridge and locator elements close");
  assert.doesNotMatch(html, /<!--/u);
  const page = bridgePage({ locatorSource: "globalThis.__jskitLocateElement = () => ({ file: \"</SCRIPT>\" });" });
  const button = el("button", {}, ["Go"]);
  page.body.append(button);
  page.post({ type: PREVIEW_PICK_START_MESSAGE_TYPE });
  page.dispatch("click", button);
  assert.equal(page.of(PREVIEW_PICK_RESULT_MESSAGE_TYPE)[0].componentFile, "</SCRIPT>");

  assert.throws(() => bridgePage({ locatorSource: "export default function locate() {}" }), { name: "SyntaxError" },
    "module syntax fails only in its own element");
  const broken = injectLaunchPreviewBridge("<head></head>", { locatorSource: "export default 1;", parentOrigins: [EDITOR_ORIGIN] });
  const [bridgeScript] = [...broken.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gu)].map((match) => match[1]);
  assert.doesNotThrow(() => new vm.Script(bridgeScript));
  assert.equal(injectLaunchPreviewBridge("<head></head>", { locatorSource: "  " }).match(/<script/gu).length, 1);
});

// An object graph of `width` children with `width` counted getters each.
function countedGraph(width) {
  const reads = { count: 0 };
  const graph = {};
  for (let child = 0; child < width; child += 1) {
    const node = {};
    for (let key = 0; key < width; key += 1) {
      Object.defineProperty(node, "field" + key, { enumerable: true, get: () => { reads.count += 1; return "value-" + key; } });
    }
    graph["child" + child] = node;
  }
  return { graph, reads };
}

test("a huge console object is formatted by a bounded walk, never stringified whole", () => {
  const page = bridgePage();
  const stringify = page.countStringify();
  const { graph, reads } = countedGraph(400);
  page.context.window.console.log("state", graph);
  const [entry] = page.diagnostics().console.entries;
  assert.equal(stringify.calls, 0, "no JSON.stringify of the app's value");
  assert.ok(reads.count < 2_000, `read ${reads.count} of 160000 getters`);
  assert.ok(entry.text.length <= 12_000, `kept ${entry.text.length} characters`);
  assert.match(entry.text, /^state \{"child0":\{"field0":"value-0","field1":"value-1",/u);
  assert.match(entry.text, /… \[truncated\]$/u);
});

test("console values keep their JSON form, with cycles, depth and special values bounded", () => {
  const page = bridgePage();
  const cycle = { name: "loop" };
  cycle.self = cycle;
  let deep = { leaf: true };
  for (let level = 0; level < 50; level += 1) deep = { next: deep };
  const wide = Array.from({ length: 1_000 }, (_, index) => index);
  page.context.window.console.log({ a: 1, b: "two", c: [true, null], d: undefined, e: () => 1, f: 10n,
    g: new Date("2026-01-02T03:04:05.000Z"), h: Symbol("s") });
  page.context.window.console.log(cycle);
  page.context.window.console.log(deep);
  page.context.window.console.log(wide);
  const texts = page.diagnostics().console.entries.map((entry) => entry.text);
  assert.equal(texts[0], '{"a":1,"b":"two","c":[true,null],"e":"[Function e]","f":"10n","g":"2026-01-02T03:04:05.000Z","h":"Symbol(s)"}');
  assert.equal(texts[1], '{"name":"loop","self":"[Circular]"}');
  assert.ok(texts[2].length < 400 && texts[2].includes('"[Object]"'), texts[2]);
  assert.ok(texts[3].length < 1_000 && texts[3].endsWith(',"… 900 more"]'), texts[3].slice(-40));
});

test("a visible Preview page sends its presence each minute and on becoming visible, and none while hidden", () => {
  const page = bridgePage();
  assert.deepEqual(page.beacons, [], "the page's load already counted");
  assert.deepEqual([...page.intervals.values()].map(({ ms }) => ms), [PREVIEW_PRESENCE_INTERVAL_MS]);
  page.tick();
  assert.deepEqual(page.beacons, [PREVIEW_PRESENCE_PATH]);

  page.setVisibility("hidden");
  assert.equal(page.intervals.size, 0);
  page.tick();
  assert.equal(page.beacons.length, 1);

  page.setVisibility("visible");
  assert.equal(page.beacons.length, 2);
  page.tick();
  assert.deepEqual(page.beacons, [PREVIEW_PRESENCE_PATH, PREVIEW_PRESENCE_PATH, PREVIEW_PRESENCE_PATH]);

  const hidden = bridgePage({ visibilityState: "hidden" });
  hidden.tick();
  assert.deepEqual([hidden.beacons, hidden.intervals.size], [[], 0]);
});

test("WebSocket messages are recorded as direction, size and time, never their payload", () => {
  const page = bridgePage();
  const stringify = page.countStringify();
  const socket = new page.context.window.WebSocket("wss://preview.example/live");
  const payload = "x".repeat(1_000_000);
  socket.send(payload);
  socket.receive(payload + "y");
  socket.receive(vm.runInContext("new ArrayBuffer(4096)", page.context));
  let reads = 0;
  socket.receive(new Proxy({}, { get: () => { reads += 1; return undefined; } }));
  assert.equal(socket.sent[0], payload, "the app's message is still sent");
  const entries = page.diagnostics().network.entries.filter((entry) => ["SEND", "RECEIVE"].includes(entry.method));
  assert.deepEqual(Array.from(entries, ({ method, requestBody, responseBody }) => [method, requestBody, responseBody]), [
    ["SEND", "[Text message, 1000000 characters]", ""],
    ["RECEIVE", "", "[Text message, 1000001 characters]"],
    ["RECEIVE", "", "[Binary message, 4096 bytes]"],
    ["RECEIVE", "", "[Message]"]
  ]);
  assert.ok(entries.every((entry) => entry.timestamp && entry.url.endsWith("/live")));
  assert.equal(reads, 0, "an unknown message is not walked");
  assert.equal(stringify.calls, 0, "recording network entries serializes nothing");
});

test("the preview debug switch keeps a clipped WebSocket payload", () => {
  const page = bridgePage({ debug: true });
  const socket = new page.context.window.WebSocket("wss://preview.example/live");
  socket.send("hello");
  const entry = page.diagnostics().network.entries.find((candidate) => candidate.method === "SEND");
  assert.equal(entry.requestBody, "hello");
});

test("network entries are updated in place without serializing the log", async () => {
  const page = bridgePage();
  for (let index = 0; index < 300; index += 1) await page.fetch("/api/notes/" + index);
  const stringify = page.countStringify();
  await page.fetch("/api/notes/last");
  const { network } = page.diagnostics();
  assert.equal(stringify.calls, 0);
  assert.equal(network.entries.length, 250);
  assert.equal(network.droppedEntryCount, 51);
  assert.match(network.entries.at(-1).url, /\/api\/notes\/last$/u);
  assert.equal(network.entries.at(-1).status, 200);
});

test("the network log keeps no secret the app sends: secret-named headers and body fields lose their values", async () => {
  const page = bridgePage();
  await page.fetch("/api/login", {
    method: "POST",
    headers: { authorization: "Bearer sign-in-bearer", "content-type": "application/json", "x-api-key": "app-api-key" },
    body: "{\"email\":\"person@example.com\",\"password\":\"hunter2\",\"profile\":{\"refresh_token\":\"refresh-1\"}}"
  });
  await page.fetch("/api/reset", {
    method: "POST",
    body: "email=person%40example.com&new%5Fpassword=hunter3&otp_secret=otp-seed-1"
  });
  const request = new page.context.window.XMLHttpRequest();
  request.open("POST", "/api/legacy");
  request.setRequestHeader("Cookie", "app_session=cookie-session");
  request.setRequestHeader("Accept", "application/json");
  request.send("user=ada&api_key=legacy-key");
  await nextTask();

  const entries = page.diagnostics().network.entries;
  const text = JSON.stringify(entries);
  for (const secret of ["sign-in-bearer", "app-api-key", "hunter2", "refresh-1", "hunter3", "otp-seed-1", "cookie-session", "legacy-key"]) {
    assert.equal(text.includes(secret), false, `${secret} stays out of the network log`);
  }
  const [login, reset, legacy] = entries;
  // The page's records are objects of its own realm: copied, they compare as plain records.
  assert.deepEqual({ ...login.requestHeaders }, {
    authorization: "[redacted]",
    "content-type": "application/json",
    "x-api-key": "[redacted]"
  });
  assert.equal(
    login.requestBody,
    "{\"email\":\"person@example.com\",\"password\":\"[redacted]\",\"profile\":{\"refresh_token\":\"[redacted]\"}}"
  );
  assert.equal(reset.requestBody, "email=person%40example.com&new%5Fpassword=[redacted]&otp_secret=[redacted]");
  assert.deepEqual({ ...legacy.requestHeaders }, { accept: "application/json", cookie: "[redacted]" });
  assert.equal(legacy.requestBody, "user=ada&api_key=[redacted]");
});

test("the bridge and the diagnostics attachment redact by the server log's rule, and cookies", () => {
  const bridge = readFileSync(
    new URL("../../packages/vibe64-terminals/src/server/launchPreviewBridgeScript.txt", import.meta.url),
    "utf8"
  );
  const diagnostics = readFileSync(new URL("../../src/lib/vibe64PreviewDiagnostics.js", import.meta.url), "utf8");
  const literal = bridge.match(/\/\(\?:authorization\|[^\n]*?\)\/iu/u)?.[0] || "";
  assert.ok(literal, "the bridge script, which runs in the app's page, keeps the secret-name rule as one literal");
  const bridgeRule = new RegExp(literal.slice(1, -3), "iu");
  assert.match(
    diagnostics,
    /import \{ isSecretFieldName \} from "@local\/vibe64-core\/shared\/secretFieldNames";/u,
    "the diagnostics attachment uses the shared rule"
  );
  assert.doesNotMatch(diagnostics, /\/\(\?:authorization\|/u, "the diagnostics attachment keeps no copy of the rule");
  const names = [
    "authorization", "proxy-authorization", "cookie", "set-cookie", "password", "new_password", "passphrase", "token",
    "x-csrf-token", "client_secret", "credentials", "x-api-key", "apiToken", "accessToken", "refresh_token",
    "database_url", "dsn", "email", "content-type", "accept", "name", "user",
    "PRIVATE_KEY", "privateKey", "SMTP_PASS", "db-pass", "DB_PASSWD", "MYSQL_PWD", "session_cookie",
    "compass", "bypass_mode", "passenger", "pass_through"
  ];
  // Secrets whose names the rule missed (L144): a private key, a *_PASS or *_PWD, a cookie by any name. Words that only
  // contain "pass" stay readable.
  for (const name of ["PRIVATE_KEY", "privateKey", "SMTP_PASS", "db-pass", "DB_PASSWD", "MYSQL_PWD", "passphrase",
    "session_cookie", "cookie"]) {
    assert.equal(isSecretFieldName(name), true, `${name} is a secret's name`);
  }
  for (const name of ["compass", "bypass_mode", "passenger", "pass_through", "email"]) {
    assert.equal(isSecretFieldName(name), false, `${name} is not a secret's name`);
  }
  for (const name of names) {
    assert.equal(shouldRedactLogField(name), isSecretFieldName(name), `the server log judges ${name} by the shared rule`);
    const expected = isSecretFieldName(name) || /cookie/iu.test(name);
    assert.equal(bridgeRule.test(name), expected, `the bridge judges ${name} as the shared rule, and cookies`);
  }
});

test("the network log is also held to a size, dropping the oldest entries once its characters pass the cap", async () => {
  const page = bridgePage();
  // 60 entries of about 10,000 characters each: far under the 250-entry cap, over the 350,000-character one.
  for (let index = 0; index < 60; index += 1) await page.fetch(`/api/notes/${index}/${"x".repeat(10_000)}`);
  const { network } = page.diagnostics();
  assert.ok(network.entries.length < 60, `the oldest entries were dropped for size (kept ${network.entries.length})`);
  assert.ok(network.entries.length >= 30, `a size cap keeps what fits (kept ${network.entries.length})`);
  assert.equal(network.droppedEntryCount, 60 - network.entries.length);
  assert.match(network.entries.at(-1).url, /\/api\/notes\/59\//u, "the newest entry is kept");
  assert.doesNotMatch(network.entries[0].url, /\/api\/notes\/0\//u, "the oldest is the one dropped");
});

async function identityExchangeFailure(answer) {
  const page = bridgePage({ fetchAnswer: () => answer });
  page.post({ grant: "signed-grant", requestId: "request-1", type: PREVIEW_IDENTITY_REQUEST_MESSAGE_TYPE });
  for (let turn = 0; turn < 5; turn += 1) await nextTask();
  const [failure] = JSON.parse(JSON.stringify(page.of(PREVIEW_IDENTITY_RESPONSE_MESSAGE_TYPE)));
  return failure;
}

test("a Preview identity exchange refused in plain text keeps the proxy's words and status for the editor", async () => {
  const refused = await identityExchangeFailure({
    headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
    ok: false,
    status: 403,
    text: async () => "Launch preview token is missing or invalid."
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "Launch preview token is missing or invalid.");
  assert.equal(refused.status, 403);
  assert.equal(refused.code, "vibe64_preview_identity_exchange_failed");

  const page = await identityExchangeFailure({
    headers: new Headers({ "content-type": "text/html" }),
    ok: false,
    status: 502,
    text: async () => "<html><body>Bad gateway</body></html>"
  });
  assert.equal(page.error, "Preview identity exchange failed.", "a page's markup is never shown as the refusal");
  assert.equal(page.status, 502);

  const json = await identityExchangeFailure({
    headers: new Headers({ "content-type": "application/json" }),
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ code: "vibe64_preview_identity_grant_replayed", error: "Already used.", ok: false })
  });
  assert.deepEqual([json.code, json.error, json.status], ["vibe64_preview_identity_grant_replayed", "Already used.", 409]);
});
