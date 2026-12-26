// `vibe64-helper passes page`: a page everyone on the project can open, showing a pass or Master pass while it runs,
// simply (the owner's request, 24 Dec 2026): which pass runs (pass N of M, by name), each pass's state (done with its
// done commit and date, running, not started), and for the running pass its step (N of 6), one bar of files ticked of
// those to read, its findings found and fixed, and how many files wait for the person, who decides each in the session
// chat's Passes (passLedgerPerson.js): a published page runs sandboxed with its own files only and an AI may change it,
// so it never has a button. Everything else the page showed before (catch-up rounds, the plan's count, the run log's
// fixes, changes, file lists) is gone: each is read from one source here.
// - The passes of a Master pass from Genesis's run status (`inspect run`: the run's passes in order).
// - Each pass's done commit and date from Genesis's pass record (`listGenesisPasses`: its last completed run's time and
//   the commit its next run counts from), done in this run when recorded since the run started. The listing also sizes
//   every pass's runs by walking the source and its connected copies (listSessionPasses, as every listing of a
//   session's passes is; about 200 ms on 6,000 files, growing with them), which the page never reads, so it is asked
//   again only once HEAD, a pass-record file, the Stack, the installed Genesis or the connected copies changed.
// - The running pass, its step, its ledger's counts and its findings from Genesis's pass status (genesisPassRun.js
//   `status`): the session's open pass run, in this run and not yet recorded done. Genesis keeps it in the editor's
//   private state, and the page never reads Genesis's files itself.
// The state lives in the editor's private state and the session's Git directory, which a page's scheduled refresh (a
// fresh checkout of the saved project) never sees, so the session sends it: the command publishes a run's page once and
// afterwards replaces its data, and a change to a pass run's state (refreshSoon), updates each page that exists,
// at most every 30 s (a change inside them is sent once they pass). A Master pass needs no command: the first plan change
// of a Master pass request publishes the session's Master pass page (or brings the one it has up to date), once per
// request, and the chat shows its link, with no AI step (passPlanChanged).
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { vibe64Error } from "@local/vibe64-core/server/core";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

import { createGenesisPassRun } from "./genesisPassRun.js";
import { MASTER_PASS_TASK } from "./masterPassRecord.js";
import { listSessionPasses } from "./planPasses.js";
import { regularFileText, sourceHeadCommit } from "./sourceHead.js";

// Where the session keeps its pages, one per run, beside its other host metadata, never in the source:
// `{ "master-pass": { id, version, layout, handMade } }`, the version Vibe64 last wrote and the layout (index.html's hash)
// it wrote; an earlier editor kept the page's id alone (`{ "master-pass": "<page id>" }`).
const PAGES_METADATA = "pass_run_pages";
// The Master pass request whose page the chat last showed: a later plan change of the same request shows none.
const ANNOUNCED_METADATA = "pass_run_page_master_pass";
const REFRESH_MIN_INTERVAL_MS = 30_000;
const RUN_NAME = /^[a-z][a-z0-9-]{0,40}$/u;
const MASTER_PASS = "master-pass";
// The page's layout: index.html draws what view.js makes of data.json.
const LAYOUT_FILES = Object.freeze(["index.html", "view.js"]);
const LAYOUT_FOLDER = new URL("./passRunPage/", import.meta.url);
const SHORT_COMMIT = 7;
// Genesis's pass record (genesis-compiler's pass-record.js): what each pass's done date and commit are read from.
const PASS_RECORD_FILES = Object.freeze(["genesis/passes.json", "genesis/passes-added.json"]);
// What else Genesis's listing reads in the source, besides HEAD: the record and the Stack, each at most this long.
const LISTING_FILES = Object.freeze([...PASS_RECORD_FILES, "genesis/stack.md"]);
const LISTING_FILE_BYTES = 16 * 1024 * 1024;
const NOT_REGULAR_FILE = "vibe64_source_file_not_regular";
const LISTINGS_KEPT = 32;

const PASSES_GROUP_HELP = `Usage: vibe64-helper passes page [--run <master-pass|pass id>]

Publishes a page everyone on the project can open that shows this session's pass or Master pass as it runs: which pass
runs (pass N of M), each pass's state (done with its commit and date, running, not started), and for the running pass
its step (N of 6), its files read of those to read, and its findings found and fixed. The Master pass's page
unless --run names a pass; each run has a page of its own. The first call for a run publishes its page and prints its
link; later calls update its data. Once a page exists, Vibe64 also updates it after each change to a pass run's state
(a start, tick, add or leave-out, a finding or a step), at most every 30 seconds.
A Master pass's page needs no command: Vibe64 publishes it when the Master pass starts and shows its link in the chat.`;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const countOf = (value) => (isCount(value) ? value : 0);

/**
 * Each pass's done record, by pass id, from Genesis's pass listing: when its last completed run was recorded (`at`, a
 * UTC time) and the commit its next run counts from, short (null when the record carries none yet), with its title.
 * @param {{ passes?: { id: string, title?: string, lastRun?: string | null, runs?: { id?: string, commit?: string }[] }[] } | null} listing
 * @returns {Map<string, { title: string, at: string | null, commit: string | null }>}
 */
function doneRecords(listing) {
  const records = new Map();
  for (const pass of Array.isArray(listing?.passes) ? listing.passes : []) {
    const commit = (pass.runs || []).find((run) => run?.id === "since-last")?.commit;
    records.set(pass.id, {
      title: pass.title || pass.id,
      at: typeof pass.lastRun === "string" && pass.lastRun ? pass.lastRun : null,
      commit: typeof commit === "string" && commit ? commit.slice(0, SHORT_COMMIT) : null
    });
  }
  return records;
}

/**
 * The running pass's counts, from Genesis's status of its open run: its step (N of 6), its files ticked of those to
 * read (ticked and still unread; what is left out, or waits for the person, is not to read), how many wait for the
 * person (a count only: the page lists no file), and its findings found and proven fixed.
 * @param {{ step?: { n: number, of: number, name: string }, ledger?: object, findings?: object[] }} passStatus
 */
function runCounts(passStatus) {
  const ledger = passStatus.ledger || {};
  const ticked = countOf(ledger.ticked);
  const findings = Array.isArray(passStatus.findings) ? passStatus.findings : null;
  const step = passStatus.step;
  return {
    step: step && isCount(step.n) && isCount(step.of) ? { n: step.n, of: step.of, name: String(step.name || "") } : null,
    ticked,
    total: ticked + countOf(ledger.unreadCount),
    waiting: Array.isArray(ledger.waiting) ? ledger.waiting.length : 0,
    findings: findings ? findings.length : null,
    fixes: findings ? findings.filter((finding) => finding?.state === "proven").length : null
  };
}

/**
 * The page's data (data.json), and nothing else: the run's passes in order, each done (recorded by Genesis since this
 * run started, with its done commit and date), running (the pass whose open run started in this run and Genesis has
 * not recorded done) or not started; and the running pass's place (N of M) with its counts (runCounts). A Master
 * pass's passes are its run status's, and with none logged the page is empty; a single pass's page shows that pass
 * alone, its run starting with its open run.
 * @param {{ run: string, status: object | null, listing: object | null, passStatus: object | null, now: Date }} input
 *   run: master-pass or a pass id; status: Genesis's run status of that run; listing: Genesis's pass listing (its
 *   record of done passes), or null when it couldn't be read; passStatus: Genesis's pass status of the session's open
 *   pass run (genesisPassRun.js), for a single pass's page that pass's, or null with none
 */
function passRunPageData({ run, status, listing, passStatus, now }) {
  const master = run === MASTER_PASS;
  const generatedAt = now.toISOString();
  const statusPasses = Array.isArray(status?.passes) ? status.passes : [];
  if (master && (!status?.state || status.state === "none")) return { run, title: "Master pass", empty: true, generatedAt };
  const records = doneRecords(listing);
  const ids = master ? statusPasses.map((pass) => pass.id) : [run];
  const open = passStatus?.run || null;
  const titleOf = (id) => statusPasses.find((pass) => pass.id === id)?.title ||
    (open?.pass === id ? open.title : "") || records.get(id)?.title || id;
  // This run's start: the Master pass's logged start, or a single pass's open run's; without one, any record counts.
  const from = Date.parse(master ? status.startedAt : open?.startedAt);
  const inRun = (iso) => Number.isNaN(from) || Date.parse(iso) >= from;
  const done = (id) => {
    const record = records.get(id);
    return record?.at && inRun(record.at) ? record : null;
  };
  const runningId = open && ids.includes(open.pass) && inRun(open.startedAt) && !done(open.pass) &&
    !(master && ["finished", "stopped"].includes(status.state)) ? open.pass : null;
  const running = runningId ? {
    id: runningId,
    title: titleOf(runningId),
    number: ids.indexOf(runningId) + 1,
    of: ids.length,
    ...runCounts(passStatus),
    start: open.startedAt
  } : null;
  return {
    run,
    title: master ? "Master pass" : titleOf(run),
    passes: ids.map((id) => {
      const record = done(id);
      return {
        id,
        title: titleOf(id),
        state: record ? "done" : id === runningId ? "running" : "not-started",
        commit: record?.commit ?? null,
        doneAt: record?.at ?? null
      };
    }),
    running,
    generatedAt
  };
}

/**
 * The installed Genesis's stamp: its package.json's identity and change time, as Vibe64 resolves the genesis-compiler
 * it runs (from @local/vibe64-genesis, whose `genesis` command and listing are that Genesis). A reinstall, of any
 * version, replaces the file and changes the stamp, so what Genesis answers is asked again.
 * @returns {Promise<string>}
 */
async function genesisInstallStamp() {
  genesisManifest ??= path.join(path.dirname(createRequire(fileURLToPath(import.meta.resolve("@local/vibe64-genesis/server")))
    .resolve("genesis-compiler")), "..", "package.json");
  const entry = await stat(genesisManifest, { bigint: true });
  return `${genesisManifest}\0${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`;
}
let genesisManifest = null;

/**
 * What Genesis's pass listing reads at in a source: HEAD, both record files' text and the Stack's (genesis/stack.md,
 * whose passes' guidance and catalog the listing reads; a missing file is empty), and the installed Genesis
 * (genesisInstallStamp). A listing made at the same state gives the same done dates and commits. HEAD is read without
 * Git where it can be (sourceHead.js), so a poll at an unchanged state starts no process. The files are in the source,
 * which the session's AI writes, and every poll reads them, so each is read only as a regular file (sourceHead.js
 * regularFileText): a pipe, a link or a device in their place rejects with vibe64_source_file_not_regular at once, and
 * the record is unknown, never read by Genesis.
 * @param {string} sourceRoot
 */
async function passRecordState(sourceRoot) {
  const text = async (file) => (await regularFileText(path.join(sourceRoot, file), LISTING_FILE_BYTES)) ?? "";
  const parts = await Promise.all([sourceHeadCommit(sourceRoot), genesisInstallStamp(), ...LISTING_FILES.map(text)]);
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/** Whether passRecordState refused a file of the source that is not a regular one: the record is unknown. */
const notRegularFile = (error) => error?.code === NOT_REGULAR_FILE;

/**
 * Genesis's status of the open pass run a run's page reads: a Master pass's, the session's open run (the queue's
 * running item); a single pass's, that pass's own; null with none.
 * @param {{ status: Function }} passRun @param {object} context the session's pass context @param {string} run
 */
async function runStatus(passRun, context, run) {
  const answer = await passRun.status(context, run === MASTER_PASS ? {} : { pass: run });
  return answer?.run && (run === MASTER_PASS || answer.run.pass === run) ? answer : null;
}

const encoded = (value) => Buffer.from(JSON.stringify(value)).toString("base64");

/** A run's page as the session keeps it, whichever editor wrote it. @param {string | object} entry */
const pageRecord = (entry) => (typeof entry === "string" ? { id: entry, version: 0, layout: "", handMade: false } : entry);

/** The session's pages by run. @param {object} store @param {string} sessionId */
async function readPageIds(store, sessionId) {
  const text = await store.readMetadataValue(sessionId, PAGES_METADATA);
  return text ? JSON.parse(text) : {};
}

/**
 * The session's pass-run pages: publish one or update its data, and update the existing ones at most every 30 seconds.
 * @param {object} dependencies
 * @param {() => object | null} dependencies.readPages the installed pages service, or null
 * @param {(input: { projectRoot: string, run: string }) => Promise<object>} dependencies.inspectRun Genesis's run status
 * @param {(input: { projectRoot: string, connectedRoots: string[], rootMode: string }) => Promise<object>} dependencies.listPasses
 *   Genesis's pass listing (listGenesisPasses), its record of each pass's last completed run, asked as every listing of
 *   a session's passes is (planPasses.js listSessionPasses)
 * @param {import("./types.js").GenesisPassRun} [dependencies.passRun] the session's pass runs, through Genesis
 * @param {(sessionId: string) => Promise<object>} dependencies.storeFor the session's store
 * @param {(store: object, sessionId: string) => Promise<{ id: string, name: string }>} dependencies.pageAuthor who the
 *   page is by, as the pages command names it
 * @param {{ warn: Function }} dependencies.logger
 * @param {() => number} [dependencies.now]
 * @param {(run: () => unknown, ms: number) => unknown} [dependencies.schedule] runs the update a change inside the 30
 *   seconds waits for, once they pass
 */
function createPassRunPages({
  readPages,
  inspectRun,
  listPasses,
  passRun = createGenesisPassRun(),
  storeFor,
  pageAuthor,
  logger,
  now = Date.now,
  schedule = laterUnref
}) {
  // Both are kept by project and session (projectSessionKey): a session's id is unique only within its project, so
  // another project's session of the same id never waits for this one's update window.
  const lastRefresh = new Map();
  const waiting = new Set();
  // Each source's last pass listing, by the pass record's state it was made at (passRecordState).
  const listings = new Map();

  /**
   * Genesis's pass listing of the session's source with its connected copies (listSessionPasses), asked again only
   * once HEAD, a record file, the Stack, the installed Genesis or the copies changed since the one kept. The state is
   * read before the listing, so a change made while Genesis lists is seen by the next send. A source whose state can't
   * be read is asked every time; a listing that fails is not kept.
   */
  async function passListing({ sessionId, sourceRoot, store }) {
    const descriptor = await store.readSessionSourceDescriptor(sessionId);
    const session = { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId };
    const copies = sessionConnectedRoots(session).join("\0");
    // A record file that is no regular one leaves the record unknown: Genesis, which would wait on it, is never asked.
    const state = await passRecordState(sourceRoot).then((records) => `${records}\0${copies}`, (error) => {
      if (notRegularFile(error)) throw error;
      return null;
    });
    const kept = listings.get(sourceRoot);
    if (state && kept?.state === state) return kept.listing;
    const listing = await listSessionPasses(listPasses, session);
    if (state) {
      listings.delete(sourceRoot);
      listings.set(sourceRoot, { state, listing });
      if (listings.size > LISTINGS_KEPT) listings.delete(listings.keys().next().value);
    }
    return listing;
  }

  /**
   * One run's page with the run's data now. A new run's page is published with Vibe64's layout. An existing one gets
   * Vibe64's newer layout only while nobody else changed the page since Vibe64 last wrote it; a page someone changed
   * (an AI's or a person's own layout, as one project's Master pass page was, 21 Dec 2026, version 66) keeps its layout
   * for good and gets only its data.json, with a warning when Vibe64's layout is newer, and the page answers
   * `keptLayout`. A page that is gone or archived is published again.
   */
  async function sendPage({ sessionId, sourceRoot, run, store, pageIds }) {
    const pages = readPages();
    if (!pages) throw vibe64Error("Vibe64 pages are unavailable here.", "vibe64_passes_pages_unavailable");
    // A pass status or a listing that can't be read leaves the page without that part, never unsent.
    const context = { runtime: { store }, session: { sessionId }, sourceRoot };
    const [status, listing, passStatus] = await Promise.all([
      inspectRun({ projectRoot: sourceRoot, run }),
      passListing({ sessionId, sourceRoot, store }).catch(() => null),
      runStatus(passRun, context, run).catch(() => null)
    ]);
    const data = encoded(passRunPageData({ run, status, listing, passStatus, now: new Date(now()) }));
    const by = await pageAuthor(store, sessionId);
    const readLayout = async (name) => ({ path: name, content: await readFile(new URL(name, LAYOUT_FOLDER)) });
    const layoutFiles = await Promise.all(LAYOUT_FILES.map(readLayout));
    const layout = layoutFiles.reduce((hash, file) => hash.update(`${file.path}\0`).update(file.content), createHash("sha256")).digest("hex").slice(0, 16);
    const files = [...layoutFiles.map((file) => ({ path: file.path, base64: file.content.toString("base64") })), { path: "data.json", base64: data }];
    const kept = pageIds[run] ? pageRecord(pageIds[run]) : null;
    const current = kept && (await pages.readPage({ pageId: kept.id }).catch(() => null))?.page;
    let page;
    let record;
    if (current && !current.archived) {
      const handMade = kept.handMade || current.version !== kept.version;
      if (!handMade && kept.layout !== layout) {
        page = (await pages.updatePage({ pageId: kept.id, files, by, sessionId })).page;
        record = { id: kept.id, version: page.version, layout, handMade: false };
      } else {
        if (handMade && kept.layout !== layout && !kept.handMade) {
          logger.warn({ sessionId, run, pageId: kept.id }, "The pass-run page's layout was changed by hand, so Vibe64 keeps it and updates only its data.");
        }
        const updated = (await pages.updatePageData({ pageId: kept.id, data, by, sessionId })).page;
        page = handMade ? { ...updated, keptLayout: true } : updated;
        record = { id: kept.id, version: page.version, layout: kept.layout, handMade };
      }
    } else {
      page = (await pages.publishPage({ title: run === MASTER_PASS ? "Passes: Master pass" : `Passes: ${run}`, files, by, sessionId })).page;
      record = { id: page.id, version: page.version, layout, handMade: false };
    }
    // The caller's map takes it too: a refresh sends each run's page in turn from one read.
    pageIds[run] = record;
    await store.writeMetadataValue(sessionId, PAGES_METADATA, JSON.stringify(pageIds));
    return page;
  }

  /** Publishes the run's page, or replaces its data, and answers with the page. */
  async function publish({ sessionId, sourceRoot, run = MASTER_PASS }) {
    if (!RUN_NAME.test(run)) throw vibe64Error(`--run takes master-pass or a pass id, not ${JSON.stringify(run)}.`, "vibe64_passes_run_invalid");
    const store = await storeFor(sessionId);
    lastRefresh.set(projectSessionKey(sessionId), now());
    return sendPage({ sessionId, sourceRoot, run, store, pageIds: await readPageIds(store, sessionId) });
  }

  /**
   * After a pass's plan changes, or a pass's ledger starts or takes a tick, an added file or a file left out: updates
   * each of the session's pages with its own run. Within 30 seconds of the
   * last update, the change waits for them to pass, and one update then sends every change made meanwhile. It never
   * fails its caller; a failure is logged.
   */
  async function refreshSoon({ sessionId, sourceRoot }) {
    const key = projectSessionKey(sessionId);
    const wait = REFRESH_MIN_INTERVAL_MS - (now() - (lastRefresh.get(key) ?? -Infinity));
    if (wait > 0) {
      if (!waiting.has(key)) {
        waiting.add(key);
        schedule(() => {
          waiting.delete(key);
          return refreshSoon({ sessionId, sourceRoot });
        }, wait);
      }
      return false;
    }
    try {
      const store = await storeFor(sessionId);
      const pageIds = await readPageIds(store, sessionId);
      if (!Object.keys(pageIds).length) return false;
      lastRefresh.set(key, now());
      for (const run of Object.keys(pageIds)) await sendPage({ sessionId, sourceRoot, run, store, pageIds });
      return true;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass-run page could not be updated.");
      return false;
    }
  }

  /**
   * After a pass's plan changes (agentSessionCommand.js passPlanChange: a plan new or write while a pass ledger is open,
   * or inside a running Master pass), for the session's routing request: the first change of a Master pass request
   * publishes the session's Master pass page, or updates the one it has, and answers it for the chat to show; any other
   * change updates the pages that exist (refreshSoon) and answers null. It never fails its caller; a failure is logged.
   * @param {{ sessionId: string, sourceRoot: string, request: { task?: string, messageId?: string } | null }} change
   * @returns {Promise<object | null>} the page, when this Master pass request's page is new to the chat
   */
  async function passPlanChanged({ sessionId, sourceRoot, request }) {
    const messageId = request?.task === MASTER_PASS_TASK ? request.messageId : "";
    try {
      const store = await storeFor(sessionId);
      if (!messageId || await store.readMetadataValue(sessionId, ANNOUNCED_METADATA) === messageId) {
        await refreshSoon({ sessionId, sourceRoot });
        return null;
      }
      const page = await publish({ sessionId, sourceRoot, run: MASTER_PASS });
      await store.writeMetadataValue(sessionId, ANNOUNCED_METADATA, messageId);
      return page;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The Master pass page could not be published.");
      return null;
    }
  }

  return Object.freeze({
    publish,
    refreshSoon,
    passPlanChanged
  });
}

// A later update that never keeps the server running.
function laterUnref(run, ms) {
  setTimeout(run, ms).unref();
}

/**
 * vibe64-helper's own `passes` group, which the session command serves.
 * @param {{ publish: Function }} passRunPages
 */
function createPassesCommandGroup(passRunPages) {
  async function run(request, output) {
    const [command, ...rest] = request.args;
    let runName = MASTER_PASS;
    if (command !== "page") {
      output.stderr(`${PASSES_GROUP_HELP}\n`);
      return { exit: 2 };
    }
    for (let index = 0; index < rest.length; index += 1) {
      if (rest[index] === "--run" && rest[index + 1]) {
        runName = rest[++index];
      } else {
        output.stderr(`passes page does not read ${rest[index]}.\n\n${PASSES_GROUP_HELP}\n`);
        return { exit: 2 };
      }
    }
    const page = await passRunPages.publish({ sessionId: request.sessionId, sourceRoot: request.sourceRoot, run: runName });
    output.stdout(`${page.link}\nGive it in the chat as: [${page.title}](${page.link})\n`);
    return { exit: 0 };
  }

  return Object.freeze({
    name: "passes",
    summary: "A live page of this session's pass or Master pass",
    help: PASSES_GROUP_HELP,
    run
  });
}

// A session command without a pass-run page: nothing to update.
const NO_PASS_RUN_PAGES = Object.freeze({
  publish: async () => {
    throw vibe64Error("The pass-run page is unavailable here.", "vibe64_passes_page_unavailable");
  },
  refreshSoon: async () => false,
  passPlanChanged: async () => null
});

export {
  ANNOUNCED_METADATA,
  createPassRunPages,
  createPassesCommandGroup,
  NO_PASS_RUN_PAGES,
  PAGES_METADATA,
  genesisInstallStamp,
  notRegularFile,
  PASS_RECORD_FILES,
  passRecordState,
  passRunPageData,
  REFRESH_MIN_INTERVAL_MS
};
