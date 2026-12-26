import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import { masterPassPageNote } from "../../packages/vibe64-terminals/src/server/masterPassRecord.js";
import {
  ANNOUNCED_METADATA,
  createPassesCommandGroup,
  createPassRunPages,
  PAGES_METADATA,
  REFRESH_MIN_INTERVAL_MS
} from "../../packages/vibe64-terminals/src/server/passRunPage.js";

// `vibe64-helper passes page`: the session's pass or Master pass as a page everyone on the project can open, from
// Genesis's pass status of the session's open pass run (genesisPassRun.js), Genesis's pass record and Genesis's run
// status (genesis.pass-run.v1). The
// command publishes it once, then replaces its data; a pass's plan change updates each page that exists, with its own
// run, at most every 30 seconds (a change inside them is sent once they pass), and never fails its caller. What the data
// holds, and how the page draws it, passRunPageView.unit.test.js and passRunPageLayout.unit.test.js prove.

const STATUS = {
  schema: "genesis.pass-run.v1",
  run: "master-pass",
  request: "Master pass the whole app.",
  state: "running",
  step: { pass: "security-pass", kind: "catch-up", round: 1 },
  passes: [{ id: "review", title: "Review", state: "settled", runs: [], questions: [] }],
  catchUps: [],
  bounces: [],
  changes: []
};

// Genesis's pass listing: Review recorded done at its commit.
const LISTING = { passes: [{ id: "review", title: "Review", lastRun: "2026-12-18T09:00:00Z", runs: [{ id: "since-last", commit: "a".repeat(40) }] }] };

// The session's managed source and its connected copy, which every listing of its passes gives Genesis.
const SESSION_SOURCE = "/workspace/sessions/active/s1/source";
const LIBRARY_COPY = "/workspace/sessions/active/s1/connected/library";
const copyRecord = (copyPath) => JSON.stringify({ library: { repository: "example/library", branch: "main", path: copyPath,
  baseCommit: "b".repeat(40), canonicalCommit: "b".repeat(40) } });
const SESSION_METADATA = Object.freeze({
  source_path: SESSION_SOURCE, source_path_authority: "managed_session_source", source_kind: "session_clone",
  connected_copies: copyRecord(LIBRARY_COPY)
});

function world({ status = STATUS, failInspect = false, failListing = false, passStatus = () => ({ run: null, queue: null }) } = {}) {
  let clock = Date.parse("2026-12-18T10:00:00Z");
  const metadata = new Map();
  const calls = [];
  const warnings = [];
  const scheduled = [];
  // Each pass status the page asked Genesis for, through the adapter: its input and the context it was asked in.
  const statusAsked = [];
  let published = 0;
  // Each page's current version, as the pages service keeps it: every write adds one. An archived page stays readable.
  const versions = new Map([["page-1", 1], ["page-2", 1]]);
  const archived = new Set();
  const written = (id) => {
    versions.set(id, (versions.get(id) || 0) + 1);
    return { id, title: "Passes: Master pass", link: `/app/project/shop/pages/${id}`, version: versions.get(id) };
  };
  const pages = {
    publishPage: async (input) => {
      calls.push(["publish", input]);
      const id = `page-${++published}`;
      versions.set(id, 1);
      return { ok: true, page: { id, title: input.title, link: `/app/project/shop/pages/${id}`, version: 1 } };
    },
    updatePageData: async (input) => {
      calls.push(["data", input]);
      return { ok: true, page: written(input.pageId) };
    },
    updatePage: async (input) => {
      calls.push(["layout", input]);
      return { ok: true, page: written(input.pageId) };
    },
    // A page that doesn't exist is refused as the pages service refuses it.
    readPage: async ({ pageId }) => {
      if (!versions.has(pageId)) throw Object.assign(new Error(`No page ${pageId} exists in this project.`), { code: "vibe64_pages_not_found", status: 404 });
      return { ok: true, page: { id: pageId, version: versions.get(pageId), archived: archived.has(pageId) } };
    }
  };
  // The session as its store keeps it: a managed source with one connected copy beside it.
  const session = { metadata: { ...SESSION_METADATA } };
  const store = {
    readSessionSourceDescriptor: async () => ({}),
    readSession: async () => session,
    readMetadataValue: async (_sessionId, key) => metadata.get(key) || "",
    writeMetadataValue: async (_sessionId, key, value) => metadata.set(key, value)
  };
  // The session's pass runs as the adapter answers them (genesisPassRun.js): passStatus answers each status asked.
  const passRun = {
    status: async (context, input) => {
      statusAsked.push({ input, context });
      return passStatus(input);
    }
  };
  const passRunPages = createPassRunPages({
    readPages: () => pages,
    inspectRun: async ({ projectRoot, run }) => {
      calls.push(["inspect", { projectRoot, run }]);
      if (failInspect) throw new Error("Genesis is unavailable.");
      return status;
    },
    listPasses: async (input) => {
      calls.push(["list", input]);
      if (failListing) throw new Error("Genesis can't list the passes.");
      return LISTING;
    },
    passRun,
    storeFor: async () => store,
    pageAuthor: async () => ({ id: "alice", name: "Alice" }),
    logger: { warn: (details, message) => warnings.push(message) },
    now: () => clock,
    schedule: (run, ms) => scheduled.push({ run, ms })
  });
  return { passRunPages, store, session, calls, statusAsked, metadata, warnings, scheduled, versions, archived,
    advance: (ms) => { clock += ms; } };
}

const decoded = (base64) => JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
// The session's pages by run, as their ids (a record, or an earlier editor's id alone).
const pageIds = (w) => Object.fromEntries(Object.entries(JSON.parse(w.metadata.get(PAGES_METADATA) || "{}"))
  .map(([run, entry]) => [run, typeof entry === "string" ? entry : entry.id]));
const record = (w, run = "master-pass") => JSON.parse(w.metadata.get(PAGES_METADATA) || "{}")[run];
// The data.json the page was last sent, published with it or alone.
const lastData = (w) => {
  const [kind, input] = w.calls.filter(([name]) => ["publish", "data", "layout"].includes(name)).at(-1);
  return decoded(kind === "data" ? input.data : input.files.at(-1).base64);
};

test("passes page publishes the page once, with the run's data, then replaces only its data", async () => {
  const w = world();
  const group = createPassesCommandGroup(w.passRunPages);
  const out = [];
  const output = { stdout: (text) => out.push(text), stderr: (text) => out.push(text) };
  const request = { sessionId: "s1", sourceRoot: "/source", args: ["page"] };
  assert.deepEqual(await group.run(request, output), { exit: 0 });
  const [, published] = w.calls.find(([kind]) => kind === "publish");
  assert.equal(published.title, "Passes: Master pass");
  assert.deepEqual(published.files.map((file) => file.path), ["index.html", "view.js", "data.json"]);
  assert.match(Buffer.from(published.files[0].base64, "base64").toString("utf8"), /fetch\("data\.json"\)/u);
  assert.equal(decoded(published.files[2].base64).title, "Master pass");
  assert.deepEqual(pageIds(w), { "master-pass": "page-1" });
  assert.match(out.join(""), /\[Passes: Master pass\]\(\/app\/project\/shop\/pages\/page-1\)/u);
  await group.run(request, output);
  assert.deepEqual(w.calls.filter(([kind]) => kind === "publish").length, 1);
  const [, data] = w.calls.at(-1);
  assert.equal(data.pageId, "page-1");
  // Another run's page is a page of its own, never the Master pass's page with that run's data.
  await group.run({ ...request, args: ["page", "--run", "review"] }, output);
  const [, reviewPage] = w.calls.at(-1);
  assert.equal(reviewPage.title, "Passes: review");
  assert.deepEqual(pageIds(w), { "master-pass": "page-1", review: "page-2" });
  assert.deepEqual(w.calls.filter(([kind]) => kind === "inspect").map(([, input]) => input),
    [{ projectRoot: "/source", run: "master-pass" }, { projectRoot: "/source", run: "master-pass" }, { projectRoot: "/source", run: "review" }]);
  assert.deepEqual(await group.run({ ...request, args: ["list"] }, output), { exit: 2 });
  assert.deepEqual(await group.run({ ...request, args: ["page", "--all"] }, output), { exit: 2 });
});

test("a plan change updates an existing page at most every 30 seconds, and a session without one is left alone", async () => {
  const w = world();
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), false);
  assert.equal(w.calls.length, 0);
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  const sent = [];
  for (let change = 0; change < 3; change += 1) {
    sent.push(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }));
    w.advance(5_000);
  }
  assert.deepEqual(sent, [true, false, false]);
  w.advance(REFRESH_MIN_INTERVAL_MS);
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), true);
  assert.equal(w.calls.filter(([kind]) => kind === "data").length, 2);
});

test("a failing update is logged and never fails the plan change", async () => {
  const w = world({ failInspect: true });
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), false);
  assert.deepEqual(w.warnings, ["The pass-run page could not be updated."]);
});

test("a plan change updates each of the session's pages with its own run", async () => {
  const w = world();
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1", review: "page-2" }));
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), true);
  const sent = w.calls.filter(([kind]) => !["publish", "list"].includes(kind)).map(([kind, input]) => kind === "inspect" ? input.run : input.pageId);
  assert.deepEqual(sent, ["master-pass", "page-1", "review", "page-2"]);
});

test("a plan change inside the 30 seconds reaches the page once they pass, sent once", async () => {
  const w = world();
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" });
  w.advance(10_000);
  await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" });
  await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(w.scheduled.map(({ ms }) => ms), [REFRESH_MIN_INTERVAL_MS - 10_000], "one later update, at the window's end");
  w.advance(REFRESH_MIN_INTERVAL_MS - 10_000);
  await w.scheduled[0].run();
  assert.equal(w.calls.filter(([kind]) => kind === "data").length, 2);
});

// The owner's case (a workspace's Master pass, release 60): nothing published the run's page and the AI hand-built one. Now a
// Master pass needs no command: its first pass run's step publishes the page, and the chat shows its link (26 Dec 2026:
// a step Vibe64 writes in a pass run, assistantRouting.js passRunUpdated, no longer a plan change).
const MASTER_PASS = { task: "master-pass", messageId: "m1", status: "working" };

test("a Master pass's first pass plan publishes its page once; later plans and other requests only update pages", async () => {
  const w = world();
  const change = (request) => w.passRunPages.passPlanChanged({ sessionId: "s1", sourceRoot: "/source", request });
  const page = await change(MASTER_PASS);
  assert.equal(page.title, "Passes: Master pass");
  assert.deepEqual(pageIds(w), { "master-pass": "page-1" });
  assert.equal(w.metadata.get(ANNOUNCED_METADATA), "m1");
  w.advance(REFRESH_MIN_INTERVAL_MS);
  assert.equal(await change(MASTER_PASS), null, "the same Master pass shows its link once");
  assert.equal(await change({ task: "review", messageId: "m2" }), null, "a single pass's plan publishes nothing");
  assert.equal(w.calls.filter(([kind]) => kind === "publish").length, 1);
  // A later Master pass in the same session brings the same page up to date and shows its link again.
  w.advance(REFRESH_MIN_INTERVAL_MS);
  const next = await change({ ...MASTER_PASS, messageId: "m3" });
  assert.equal(next.id, "page-1");
  assert.equal(w.calls.filter(([kind]) => kind === "publish").length, 1);
  assert.equal(w.metadata.get(ANNOUNCED_METADATA), "m3");
});

test("a Master pass page that can't be published is logged and never fails the plan change", async () => {
  const w = world({ failInspect: true });
  assert.equal(await w.passRunPages.passPlanChanged({ sessionId: "s1", sourceRoot: "/source", request: MASTER_PASS }), null);
  assert.deepEqual(w.warnings, ["The Master pass page could not be published."]);
  assert.equal(w.metadata.get(ANNOUNCED_METADATA), undefined, "the next plan change tries again");
});

test("the Master pass page's link joins the chat of the Master pass request, and of no other", async () => {
  const notices = [];
  // The session's saved routing request, as routing keeps it (schema version 8): a pass request driving a run of the
  // Master pass's queue (passes out of plans, 26 Dec 2026: no request keeps the task "master-pass" any more).
  const passRun = { pass: "security-pass", title: "Security pass", runId: "r1", startCommit: "a", queueId: "queue-1", master: true };
  let state = { messageId: "m1", status: "working", task: "security-pass", passRun, schemaVersion: 8, delivery: "accepted" };
  const planFinish = createAssistantRoutingPlanFinish({
    records: { writeNotice: async (_context, _state, notice) => notices.push(notice) },
    publish: async () => {}, onPlanCompleted: () => "",
    logger: { warn: () => {} }
  });
  const context = { session: { sessionId: "s1" }, runtime: { store: { readMetadataValue: async () => JSON.stringify(state) } } };
  const page = { id: "page-1", title: "Passes: Master pass", link: "/app/project/shop/pages/page-1" };
  await planFinish.masterPassPageShown(context, page);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /^Master pass started\. Its live page, which Vibe64 keeps current from Genesis's pass runs \(their status and queue\): \[Passes: Master pass\]\(\/app\/project\/shop\/pages\/page-1\)$/u);
  state = { ...state, task: "review", passRun: undefined };
  await planFinish.masterPassPageShown(context, page);
  assert.equal(notices.length, 1, "a request that replaced the Master pass shows no link");
  // The request being admitted, which started the Master pass's queue, is not saved yet: its chat shows the link.
  await planFinish.masterPassPageShown(context, page, { messageId: "m2", status: "working" });
  assert.equal(notices.length, 2, "the request being admitted gets the link");
});

// A page whose layout someone changed keeps it, and gets only the page's data, whose fields changed on 24 Dec 2026
// (Genesis's whole run status, the plan, the ledgers' file lists and steps are gone): the chat's note says so, and how
// to get Vibe64's own layout back.
test("the chat's note for a page with a hand-made layout says its data changed and how to get Vibe64's layout back", () => {
  const page = { id: "page-1", title: "Passes: Master pass", link: "/app/project/shop/pages/page-1" };
  assert.doesNotMatch(masterPassPageNote(page), /by hand/u);
  const note = masterPassPageNote({ ...page, keptLayout: true });
  assert.match(note, /Its layout was changed by hand, so Vibe64 keeps that layout and updates only its data\./u);
  assert.match(note, /each pass's state and the running pass's counts/u);
  assert.match(note, /a layout made before 24 Dec 2026 may show nothing/u);
  assert.match(note, /archive the page and Vibe64 publishes its own again\.$/u);
});

// A project's Master pass (20 Dec 2026): an AI replaced the run page's layout with a better one of its own. Vibe64 gives a
// page its newer layout only while nobody else changed it since Vibe64 last wrote it; a page changed by hand keeps its
// layout for good and gets only its data, with one warning.
test("a page Vibe64 published, and nobody changed since, gets Vibe64's newer layout with its data", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const published = record(w);
  assert.equal(published.handMade, false);
  assert.match(published.layout, /^[0-9a-f]{16}$/u);
  assert.deepEqual(w.calls.find(([kind]) => kind === "publish")[1].files.map((file) => file.path), ["index.html", "view.js", "data.json"]);
  // An older layout of Vibe64's own: the next send replaces it, layout and data together.
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": { ...published, layout: "0000000000000000" } }));
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const [, layout] = w.calls.at(-1);
  assert.equal(w.calls.at(-1)[0], "layout");
  assert.deepEqual(layout.files.map((file) => file.path), ["index.html", "view.js", "data.json"]);
  assert.deepEqual([record(w).layout, record(w).version, record(w).handMade], [published.layout, 2, false]);
  // The same layout again: only the data changes.
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "data");
  assert.deepEqual(w.warnings, []);
});

test("a page someone changed by hand keeps its layout for good and gets only its data, saying so once", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  // Someone's own layout (pages update), then a Vibe64 layout newer than the one it wrote.
  w.versions.set("page-1", 7);
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": { ...record(w), layout: "0000000000000000" } }));
  const page = await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "data", "its layout stays");
  assert.equal(page.keptLayout, true);
  assert.deepEqual([record(w).handMade, record(w).version], [true, 8]);
  assert.deepEqual(w.warnings, ["The pass-run page's layout was changed by hand, so Vibe64 keeps it and updates only its data."]);
  // Even once its version is Vibe64's last write again, it stays hand-made, and the warning is not repeated.
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "data");
  assert.equal(w.calls.filter(([kind]) => kind === "layout").length, 0);
  assert.equal(w.warnings.length, 1);
});

test("an earlier editor's page, kept by its id alone, keeps its layout; a page gone is published again", async () => {
  const w = world();
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  assert.equal((await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" })).keptLayout, true);
  assert.deepEqual(w.calls.filter(([kind]) => !["inspect", "list"].includes(kind)).map(([kind]) => kind), ["data"]);
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": { id: "page-gone", version: 3, layout: "x", handMade: false } }));
  const again = await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "publish");
  assert.equal(record(w).id, again.id);
});

test("an archived page is published again as a new page, and the session keeps the new one", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(record(w).id, "page-1");
  w.archived.add("page-1");
  const again = await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(w.calls.filter(([kind]) => ["publish", "data", "layout"].includes(kind)).map(([kind]) => kind), ["publish", "publish"],
    "the archived page gets neither data nor layout");
  assert.equal(again.id, "page-2");
  assert.deepEqual([record(w).id, record(w).handMade], ["page-2", false]);
});

test("a refresh of several pages keeps every run's record", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  w.advance(REFRESH_MIN_INTERVAL_MS);
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), true);
  assert.deepEqual(Object.keys(JSON.parse(w.metadata.get(PAGES_METADATA))), ["master-pass", "review"]);
  assert.deepEqual([record(w).version, record(w, "review").version], [2, 2]);
});

// The data a page is sent (passRunPage.js passRunPageData) from Genesis's pass status of the session's open run and
// Genesis's records, and nothing else of the run status: no request, catch-up rounds, changes or run log.
const SECURITY_START = "2026-12-18T09:30:00.000Z";
const SECURITY_RUNNING = {
  ...STATUS,
  startedAt: "2026-12-18T08:00:00.000Z",
  step: { pass: "security-pass", kind: "full", round: null },
  passes: [...STATUS.passes, { id: "security-pass", title: "Security pass", state: "running", runs: [{ kind: "full", endedAt: null, findings: 40, fixes: 10 }], questions: [] }],
  catchUps: [{ after: "review", round: 1, passes: ["review"] }],
  changes: [{ commit: { short: "c0ffee1" }, subject: "A fix", pass: "review" }]
};
/** Genesis's status of an open Security pass run (genesis.pass.v1) with the counts given. */
const securityStatus = ({ ticked = 1, unreadCount = 1, waiting = [], step = { n: 2, of: 6, name: "read" },
  findings = [{ n: 1, state: "proven" }, { n: 2, state: "open" }] } = {}) => ({
  run: { schema: "genesis.pass.v1", runId: "security-pass-20261218T093000Z", pass: "security-pass", title: "Security pass",
    scope: { kind: "whole" }, startCommit: "c".repeat(40), startedAt: SECURITY_START, request: "Security pass the whole app.", queueId: null },
  step,
  steps: [],
  ledger: { total: ticked + unreadCount + waiting.length + 1, ticked, leftOut: [{ path: "package-lock.json", reason: "lockfile" }], waiting, unread: [], unreadCount },
  findings,
  queue: null
});
// Genesis answers status for the pass named, or with none named the open run; a pass with no open run answers none.
const openSecurityRun = (status) => (input) => (!input.pass || input.pass === "security-pass" ? status : { run: null, queue: null });

test("a page's data is each pass's state and the running pass's step and counts, from Genesis's pass status", async () => {
  const w = world({ status: SECURITY_RUNNING, passStatus: openSecurityRun(securityStatus()) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(lastData(w), {
    run: "master-pass",
    title: "Master pass",
    passes: [
      { id: "review", title: "Review", state: "done", commit: "aaaaaaa", doneAt: "2026-12-18T09:00:00Z" },
      { id: "security-pass", title: "Security pass", state: "running", commit: null, doneAt: null }
    ],
    running: { id: "security-pass", title: "Security pass", number: 2, of: 2, step: { n: 2, of: 6, name: "read" },
      ticked: 1, total: 2, waiting: 0, findings: 2, fixes: 1, start: SECURITY_START },
    generatedAt: "2026-12-18T10:00:00.000Z"
  });
  // The Master pass's page asks for the session's open run, in the session's source and with its store.
  assert.deepEqual(w.statusAsked.map(({ input }) => input), [{}]);
  const { context } = w.statusAsked[0];
  assert.deepEqual([context.session, context.sourceRoot, context.runtime.store], [{ sessionId: "s1" }, "/source", w.store]);
  // Genesis lists the session's source with its connected copy, as every listing of a session's passes does.
  assert.deepEqual(w.calls.find(([kind]) => kind === "list")[1],
    { projectRoot: SESSION_SOURCE, connectedRoots: [LIBRARY_COPY], rootMode: "directory" });
  // A single pass's page asks for that pass's own run; a pass without one runs nothing, and the page is sent.
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "security-pass" });
  assert.deepEqual([lastData(w).passes.length, lastData(w).running.ticked, w.statusAsked.at(-1).input], [1, 1, { pass: "security-pass" }]);
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "data-pass" });
  assert.deepEqual([lastData(w).passes, lastData(w).running, w.warnings],
    [[{ id: "data-pass", title: "data-pass", state: "not-started", commit: null, doneAt: null }], null, []]);
  // A status that names another pass than the page's is no run of that pass.
  const other = world({ passStatus: () => securityStatus() });
  await other.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "data-pass" });
  assert.equal(lastData(other).running, null);
});

// Genesis's pass listing sizes every pass's runs by walking the source (about 200 ms on this repository's 6,000 files,
// growing with them), while the page reads only its pass records: each pass's last completed run and done commit, which
// change only with HEAD or the pass-record files. So a send asks Genesis again only when one of them changed.
test("a send asks Genesis for its pass listing again only once HEAD or a pass-record file changed", async (t) => {
  const sourceRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-run-listing-"));
  t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", sourceRoot, ...args], { encoding: "utf8" });
  const commit = async (file, text) => {
    await writeFile(path.join(sourceRoot, file), text);
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", file);
  };
  git("init", "-q");
  await mkdir(path.join(sourceRoot, "genesis"));
  await commit("a.js", "a\n");
  const w = world();
  const listings = async () => {
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot });
    return w.calls.filter(([kind]) => kind === "list").length;
  };
  assert.equal(await listings(), 1);
  assert.equal(await listings(), 1, "nothing changed: the record Genesis gave is reused");
  assert.equal(lastData(w).passes[0].commit, "aaaaaaa", "and the page still shows it");
  await writeFile(path.join(sourceRoot, "genesis", "passes.json"), "{\"review\":{\"lastRun\":\"2026-12-18T09:00:00Z\"}}\n");
  assert.equal(await listings(), 2, "a pass record written");
  await writeFile(path.join(sourceRoot, "genesis", "passes-added.json"), "{}\n");
  assert.equal(await listings(), 3, "the added passes' record written");
  assert.equal(await listings(), 3);
  await commit("b.js", "b\n");
  assert.equal(await listings(), 4, "a new HEAD");
  w.session.metadata = { ...SESSION_METADATA, connected_copies: "" };
  assert.equal(await listings(), 5, "a connected copy gone");
  assert.equal(await listings(), 5);
  // A source whose HEAD can't be read asks Genesis every time.
  const bare = world();
  await bare.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  await bare.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(bare.calls.filter(([kind]) => kind === "list").length, 2);
});

test("a listing Genesis can't give, or a pass status it can't answer, leave the page sent without them", async () => {
  const w = world({ status: SECURITY_RUNNING, failListing: true, passStatus: () => ({ run: null, queue: null }) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual([lastData(w).passes.map((pass) => pass.state), lastData(w).running], [["not-started", "not-started"], null]);
  const failing = world({ status: SECURITY_RUNNING, passStatus: () => {
    throw Object.assign(new Error("genesis pass status failed"), { code: "vibe64_genesis_pass_failed", statusCode: 500 });
  } });
  await failing.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual([lastData(failing).passes[0].state, lastData(failing).running, failing.warnings], ["done", null, []]);
});

test("after a tick, a leave-out or a step, the next send shows the running pass's new step and counts, and what waits", async () => {
  let current = securityStatus({ ticked: 0, unreadCount: 2, findings: [] });
  const w = world({ status: SECURITY_RUNNING, passStatus: (input) => openSecurityRun(current)(input) });
  const counts = async () => {
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    const { step, ticked, total, waiting, findings, fixes } = lastData(w).running;
    return { step: step.n, ticked, total, waiting, findings, fixes };
  };
  assert.deepEqual(await counts(), { step: 2, ticked: 0, total: 2, waiting: 0, findings: 0, fixes: 0 });
  current = securityStatus({ ticked: 1, unreadCount: 1, findings: [] });
  assert.deepEqual(await counts(), { step: 2, ticked: 1, total: 2, waiting: 0, findings: 0, fixes: 0 });
  // The AI's leave-out waits for the person's own decision in Passes: no longer to read, and counted as waiting.
  current = securityStatus({ ticked: 1, unreadCount: 0, waiting: [{ path: "src/b.js", reason: "generated" }], findings: [] });
  assert.deepEqual(await counts(), { step: 2, ticked: 1, total: 1, waiting: 1, findings: 0, fixes: 0 });
  current = securityStatus({ ticked: 2, unreadCount: 0, step: { n: 3, of: 6, name: "fixed" }, findings: [{ n: 1, state: "proven" }] });
  assert.deepEqual(await counts(), { step: 3, ticked: 2, total: 2, waiting: 0, findings: 1, fixes: 1 });
});
