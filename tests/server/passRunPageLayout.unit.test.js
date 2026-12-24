import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The pass-run page's layout (passRunPage/index.html): its inline script draws what view.js makes of data.json. It runs
// here in a sandbox with a minimal DOM stand-in whose append and replaceChildren turn anything that isn't a node into
// text, as the browser's DOM does (a null child becomes the text "null"), so a part the view leaves out must never
// reach the page as a word.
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
  const sandbox = { document, Node, fetch: async () => ({ json: async () => data }) };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(VIEW, sandbox);
  vm.runInContext(INLINE_SCRIPT, sandbox);
  await new Promise((resolve) => setImmediate(resolve));
  return elements;
}

const PASS_RUNNING = {
  schema: "genesis.pass-run.v1",
  run: "master-pass",
  state: "running",
  startedAt: "2026-12-20T00:00:00Z",
  step: { pass: "speed-pass", kind: "full", round: null },
  passes: [
    { id: "review", title: "Review", state: "settled", questions: [], runs: [{ kind: "full", fixes: 2, endedAt: "2026-12-20T01:00:00Z" }] },
    { id: "speed-pass", title: "Speed pass", state: "running", questions: [], runs: [{ kind: "full", fixes: 0 }] }
  ],
  catchUps: [],
  changes: [],
  generatedAt: "2026-12-20T03:40:00Z"
};

test("a view without the step in words, a why or a checklist draws no \"null\" or \"undefined\" text", async () => {
  const elements = await drawPage(PASS_RUNNING);
  assert.equal(elements.get("#problem")?.hidden ?? true, true, elements.get("#problem-text")?.textContent);
  const now = elements.get("#now");
  assert.match(now.textContent, /Speed pass/u);
  for (const [selector, element] of elements) {
    for (const text of textsOf(element)) assert.equal(["null", "undefined"].includes(text), false, `${selector} reads ${text}`);
  }
  assert.equal(/null|undefined/u.test(now.textContent), false, now.textContent);
});

test("the running pass's step bar is drawn where the view puts it: in what happens now, in full, and on its card", async () => {
  const passSteps = { pass: "speed-pass", steps: [{ name: "Read every part", done: 3, total: 3, unit: "parts" }, { name: "Fix and prove", done: 1, total: 4, unit: "findings" }] };
  const elements = await drawPage({ ...PASS_RUNNING, nowStep: "fixing the second finding", passSteps, fixCounts: { review: 5 } });
  const [now, passes] = [elements.get("#now").textContent, elements.get("#passes").textContent];
  assert.match(now, /^Right now: fixing the second finding/u);
  assert.match(now, /Step 2 of 2: Fix and prove · 1 of 4 findings.*Read every part3 of 3 parts/u);
  assert.match(passes, /▶ Now: fixing the second findingStep 2 of 2: Fix and prove · 1 of 4 findings63% of this pass/u);
  assert.match(passes, /5 fixes in all/u);
});

test("the page draws when the plan and the ledger were last written under its subtitle, and the plan's bar first", async () => {
  const plan = { built: 2, items: 3, updatedAt: "2026-12-23T08:31:00.000Z" };
  const elements = await drawPage({ ...PASS_RUNNING, plan, ledgerWrittenAt: "2026-12-22T18:34:00.000Z" });
  const sources = elements.get("#sources");
  assert.equal(sources.hidden, false);
  assert.match(sources.textContent, /^plan: .+ · ledger: written .+$/u);
  assert.match(elements.get("#now").textContent, /^Now · pass 2 of 2Speed passPlan: 2 of 3 built67%/u);
  const without = (await drawPage(PASS_RUNNING)).get("#sources");
  assert.deepEqual([without.hidden, without.textContent], [true, ""]);
});

// Each pass's ledger (view.js's ledgerOf, from the session's passLedgers): files read of those to read, with the files
// left out by reason and the first unread files folded, in what happens now and on the pass's card, and on a single
// pass's page with no run logged, where the ledger is all it has.
const speedLedger = { request: "Speed pass the whole app.", run: "first", since: null, start: "2026-12-24T08:00:00.000Z", goingOn: true,
  read: 120, unread: 23, leftOut: 7, leftOutReasons: [{ reason: "lockfiles", count: 4 }, { reason: "binary files", count: 3 }],
  unreadPaths: ["src/a.js", "src/b.js"] };

test("a pass's ledger is drawn in what happens now and on its card, with no \"null\" or \"undefined\" text", async () => {
  const elements = await drawPage({ ...PASS_RUNNING, passLedgers: { "speed-pass": speedLedger, review: { ...speedLedger, goingOn: false,
    read: 9, unread: 0, leftOut: 0, leftOutReasons: [], unreadPaths: [] } } });
  assert.equal(elements.get("#problem")?.hidden ?? true, true, elements.get("#problem-text")?.textContent);
  const [now, passes] = [elements.get("#now").textContent, elements.get("#passes").textContent];
  const drawn = /Files: 120 of 143 read23 unread · 7 left outLeft out, by reasonlockfiles: 4binary files: 3Unread: the first 2src\/a\.jssrc\/b\.jsand 21 more/u;
  assert.match(now, drawn);
  assert.match(passes, drawn);
  assert.match(passes, /ReviewdoneFiles: 9 of 9 read0 unread/u, "a pass all read draws no folded lists");
  for (const [selector, element] of elements) {
    for (const text of textsOf(element)) assert.equal(["null", "undefined"].includes(text), false, `${selector} reads ${text}`);
  }
  const single = await drawPage({ schema: "genesis.pass-run.v1", run: "speed-pass", state: "none", generatedAt: "2026-12-24T09:00:00.000Z",
    passLedgers: { "speed-pass": speedLedger } });
  assert.equal(single.has("#empty"), false, "a single pass's page with its ledger is not the empty page");
  assert.match(single.get("#now").textContent, /^Reading every filespeed-passFiles: 120 of 143 read/u);
  for (const [selector, element] of single) {
    for (const text of textsOf(element)) assert.equal(["null", "undefined"].includes(text), false, `${selector} reads ${text}`);
  }
});
