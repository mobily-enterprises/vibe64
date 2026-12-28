import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The pass-run page's layout (passRunPage/index.html): its inline script draws what view.js makes of data.json. It runs
// here in a sandbox with a minimal DOM stand-in whose append and replaceChildren turn anything that isn't a node into
// text, as the browser's DOM does (a null child becomes the text "null"), so a part the view leaves out must never
// reach the page as a word. The page draws only what the owner asked for (24 Dec 2026): which pass runs, each pass's
// state, the running pass's step, bar and findings (each fixed in its commit or not fixed with its reason), and the time since it started while no file is read, and it colours only with the stylesheet's
// variables, so the reader's light or dark mode carries through.
const FOLDER = new URL("../../packages/vibe64-terminals/src/server/passRunPage/", import.meta.url);
const VIEW = readFileSync(new URL("view.js", FOLDER), "utf8");
const LAYOUT = readFileSync(new URL("index.html", FOLDER), "utf8");
const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/u.exec(LAYOUT)[1];

// A node; a text node is one with data.
class Node {
  constructor(data = null) {
    this.data = data;
    this.childNodes = [];
  }

  append(...children) {
    for (const child of children) this.childNodes.push(child instanceof Node ? child : new Node(String(child)));
  }

  replaceChildren(...children) {
    this.childNodes = [];
    this.append(...children);
  }

  get textContent() {
    return this.data ?? this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.childNodes = [new Node(String(value))];
  }
}

class Element extends Node {
  constructor(tagName) {
    super();
    this.tagName = tagName;
    this.attributes = {};
    this.hidden = false;
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
}

const textsOf = (node) => (node.data !== null ? [node.data] : node.childNodes.flatMap(textsOf));

// The reader's clock: an hour after the page was sent.
const NOW = Date.parse("2026-12-24T13:00:00.000Z");
class fixedDate extends Date {
  constructor(...input) {
    super(...(input.length ? input : [NOW]));
  }

  static now() {
    return NOW;
  }
}

/** Draws data.json as the page does, and answers the page's elements by selector once it has drawn. */
async function drawPage(data) {
  const elements = new Map();
  const document = {
    createElement: (tag) => new Element(tag),
    createTextNode: (text) => new Node(String(text)),
    querySelector: (selector) => {
      if (!elements.has(selector)) elements.set(selector, new Element("div"));
      return elements.get(selector);
    }
  };
  // The page reads its data again each minute, so the time since the last tick moves on while it is open.
  const timers = [];
  const sandbox = { document, Node, fetch: async () => ({ json: async () => data }), Date: fixedDate, setInterval: (run, ms) => timers.push(ms) };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(VIEW, sandbox);
  vm.runInContext(INLINE_SCRIPT, sandbox);
  await new Promise((resolve) => setImmediate(resolve));
  elements.timers = timers;
  return elements;
}

// The data passRunPage.js sends (passRunPageData): a Master pass of three passes, its second running.
const RUNNING = {
  run: "master-pass",
  title: "Master pass",
  passes: [
    { id: "review", title: "Review", state: "done", commit: "abc1234", doneAt: "2026-12-24T09:40:00Z" },
    { id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null },
    { id: "speed-pass", title: "Speed pass", state: "not-started", commit: null, doneAt: null }
  ],
  running: { id: "security-pass", title: "Security pass", number: 2, of: 3, step: { n: 3, of: 6, name: "fixed" }, ticked: 1234,
    total: 2000, waiting: 0, start: "2026-12-24T08:00:00.000Z", findings: [
      { summary: "Sign-in accepted an expired session", commit: "eeeeeee", reason: null },
      { summary: "Uploads kept no size limit", commit: null, reason: "the proxy already limits uploads" }] },
  generatedAt: "2026-12-24T12:00:00.000Z"
};

const noNullText = (elements) => {
  for (const [selector, element] of elements) {
    for (const text of textsOf(element)) assert.equal(/null|undefined/u.test(text), false, `${selector} reads ${text}`);
  }
};
const classOf = (node) => node.attributes?.class || "";
const nodesOf = (node) => [node, ...node.childNodes.flatMap(nodesOf)];

test("the page draws which pass runs, the tiles, the running pass's bar and each pass's state with its commit", async () => {
  const elements = await drawPage(RUNNING);
  assert.equal(elements.get("#problem")?.hidden ?? true, true, elements.get("#problem-text")?.textContent);
  assert.equal(elements.get("#headline").textContent, "Pass 2 of 3: Security pass");
  assert.equal(elements.get("#tiles").textContent, "1 / 3Passes done");
  assert.equal(elements.get("#running").hidden, false);
  const running = elements.get("#running-card");
  assert.match(running.textContent, /^Security passRunningStep 3 of 6: Fixed1,234 of 2,000 files read62%$/u);
  const bar = nodesOf(running).find((node) => classOf(node).includes("v64-progress"));
  assert.match(classOf(bar), /v64-progress--running/u);
  assert.deepEqual([bar.attributes.role, bar.attributes["aria-valuenow"]], ["progressbar", "62"]);
  assert.equal(bar.childNodes[0].attributes.style, "width: 62%");
  // The done date is the reader's own local time.
  assert.match(elements.get("#passes").textContent, /^1\. ReviewDoneabc1234 · .*\d\d:\d\d.*2\. Security passRunning3\. Speed passNot started$/u);
  assert.deepEqual(elements.timers, [60_000]);
  noNullText(elements);
});

test("three hours with no file read draw an error chip with words; a page with nothing running draws no bar", async () => {
  const stalled = await drawPage({ ...RUNNING, running: { ...RUNNING.running, ticked: 0, start: "2026-12-24T09:48:00.000Z" } });
  const chip = nodesOf(stalled.get("#running-card")).find((node) => classOf(node).includes("v64-pill--error"));
  assert.equal(chip.textContent, "No file read for 3 h 12 min");
  noNullText(stalled);
  const between = await drawPage({ ...RUNNING, running: null, passes: RUNNING.passes.map((pass, index) => index ? { ...pass, state: "not-started" } : pass) });
  assert.equal(between.get("#headline").textContent, "1 of 3 passes done");
  assert.equal(between.get("#running").hidden, true);
  assert.equal(between.get("#tiles").textContent, "1 / 3Passes done");
  noNullText(between);
  // A single pass whose run records no findings has no tile at all: the row takes no room.
  const single = await drawPage({ ...RUNNING, run: "security-pass", title: "Security pass", passes: [RUNNING.passes[1]],
    running: { ...RUNNING.running, number: 1, of: 1, findings: null } });
  assert.deepEqual([single.get("#tiles").hidden, single.get("#tiles").textContent, single.get("#running").hidden], [true, "", false]);
  assert.equal(between.get("#tiles").hidden, false, "a Master pass always has its passes-done tile");
  const empty = await drawPage({ run: "master-pass", title: "Master pass", empty: true, generatedAt: "2026-12-24T12:00:00.000Z" });
  assert.equal(empty.get("#empty").hidden, false);
  noNullText(empty);
});

// Passes out of plans, 26 Dec 2026: the running card says the pass's step as Genesis's status gives it, under its title.
test("the running card draws Genesis's step under the pass's title, and nothing where the status has none", async () => {
  const stepped = await drawPage({ ...RUNNING, running: { ...RUNNING.running, step: { n: 2, of: 6, name: "read" } } });
  assert.match(stepped.get("#running-card").textContent, /^Security passRunningStep 2 of 6: Read1,234 of 2,000 files read62%/u);
  const line = nodesOf(stepped.get("#running-card")).find((node) => node.tagName && node.textContent === "Step 2 of 6: Read");
  assert.equal(classOf(line), "v64-card-meta");
  noNullText(stepped);
  noNullText(await drawPage({ ...RUNNING, running: { ...RUNNING.running, step: null } }));
});

// The simplification, 28 Dec 2026: a finding is only a record, so the page lists each one, fixed in its commit or not
// fixed with its reason, and counts no proven or dismissed findings.
test("the page lists each finding, fixed in its commit or not fixed with its reason, and hides the list without any", async () => {
  const elements = await drawPage(RUNNING);
  assert.equal(elements.get("#findings").hidden, false);
  const list = elements.get("#findings-list");
  assert.equal(list.textContent,
    "Sign-in accepted an expired sessionFixed in eeeeeeeUploads kept no size limitNot fixed: the proxy already limits uploads");
  assert.deepEqual(list.childNodes.map((item) => item.childNodes.map(classOf)), [
    ["v64-card-title", "v64-card-meta"], ["v64-card-title", "v64-card-meta"]]);
  noNullText(elements);
  for (const findings of [[], null]) {
    const none = await drawPage({ ...RUNNING, running: { ...RUNNING.running, findings } });
    assert.deepEqual([none.get("#findings").hidden, none.get("#findings-list").textContent], [true, ""]);
  }
  assert.equal((await drawPage({ ...RUNNING, running: null })).get("#findings").hidden, true);
});

// Vibe64 Pages' rule: colour only with the stylesheet's tokens (or color-mix() of them), never a fixed colour, so the
// reader's light or dark mode carries through.
const NAMED_COLOURS = ["black", "white", "red", "green", "blue", "yellow", "orange", "purple", "pink", "gray", "grey", "silver", "maroon",
  "navy", "teal", "olive", "lime", "aqua", "fuchsia", "brown", "gold", "cyan", "magenta", "indigo", "violet", "crimson", "coral", "salmon",
  "tomato", "beige", "ivory", "khaki", "lavender", "tan", "wheat", "snow", "azure", "linen", "plum", "orchid"];

test("index.html colours nothing by hand: no hex, rgb(), hsl() or named colour outside the stylesheet's variables", () => {
  const styles = [...LAYOUT.matchAll(/<style>([\s\S]*?)<\/style>/gu)].map((match) => match[1]);
  const inline = [...LAYOUT.matchAll(/style(?:=|: )["'`]([^"'`]*)["'`]/gu)].map((match) => match[1]);
  const values = [...styles, ...inline].join("\n").replace(/\/\*[\s\S]*?\*\//gu, "")
    .split(/[;{}\n]/u).map((declaration) => declaration.split(":").slice(1).join(":")).filter(Boolean)
    .map((value) => value.replace(/var\(--[a-z0-9-]+\)/giu, ""));
  assert.ok(styles.length, "the layout has its own style");
  for (const value of values) {
    assert.equal(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(/iu.test(value), false, value);
    for (const name of NAMED_COLOURS) assert.equal(new RegExp(`\\b${name}\\b`, "iu").test(value), false, `${name} in ${value}`);
  }
  assert.equal(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/iu.test(LAYOUT.replace(/&#\d+;/gu, "")), false, "no colour anywhere in the file");
});
