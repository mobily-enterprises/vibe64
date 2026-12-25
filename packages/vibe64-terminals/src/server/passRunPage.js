// `vibe64-helper passes page`: a page everyone on the project can open, showing a pass or Master pass while it runs,
// simply (the owner's request, 24 Dec 2026): which pass runs (pass N of M, by name), each pass's state (done with its
// done commit and date, running, not started), and for the running pass one bar of files ticked of total (changed
// ranges for a run since a commit), its findings found and fixed, when its last file was read, and how many files its AI
// left out wait for the person, who decides each in the session chat's Passes (passLedgerPerson.js): a published page
// runs sandboxed with its own files only and an AI may change it, so it never has a button. Everything else the
// page showed before (catch-up rounds, the plan's count, the Master pass ledger's step in words and its steps, the run
// log's fixes, changes, file lists) is gone: each is read from one source here.
// - The passes of a Master pass, and the running pass's finding and fix counts, from Genesis's run status (`inspect
//   run`: the run's passes in order, and the open run's `finding` and `fix` events); a pass run alone logs no run, so
//   its page has no counts of findings.
// - Each pass's done commit and date from Genesis's pass record (`listGenesisPasses`: its last completed run's time and
//   the commit its next run counts from), done in this run when recorded since the run started. The listing also sizes
//   every pass's runs by walking the source and its connected copies (listSessionPasses, as every listing of a
//   session's passes is; about 200 ms on 6,000 files, growing with them), which the page never reads, so it is asked
//   again only once HEAD, a pass-record file or the session's connected copies changed.
// - The running pass and its counts from its ledger beside the plan (passLedger.js): the session's pass started last,
//   in this run and not yet recorded done, its lines ticked of total and its latest tick.
// The status lives in the session's Git directory, which a page's scheduled refresh (a fresh checkout of the saved
// project) never sees, so the session sends it: the command publishes a run's page once and afterwards replaces its
// data, and a pass's plan change, or a start, tick, add or leave-out on a pass's ledger, updates each page that exists,
// at most every 30 s (a change inside them is sent once they pass). A Master pass needs no command: the first plan change
// of a Master pass request publishes the session's Master pass page (or brings the one it has up to date), once per
// request, and the chat shows its link, with no AI step (passPlanChanged).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { vibe64Error } from "@local/vibe64-core/server/core";
import { sessionConnectedRoots } from "@local/vibe64-core/server/projectRepository";
import { projectSessionKey } from "@local/vibe64-core/server/projectRequestContext";

import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { MASTER_PASS_TASK } from "./masterPassRecord.js";
import { readPassLedger, startedPasses } from "./passLedger.js";
import { ledgerLineRanges } from "./passLedgerReads.js";
import { listSessionPasses } from "./planPasses.js";
import { sourceGit } from "./readCoverage/sourceGit.js";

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
const LISTINGS_KEPT = 32;

const PASSES_GROUP_HELP = `Usage: vibe64-helper passes page [--run <master-pass|pass id>]

Publishes a page everyone on the project can open that shows this session's pass or Master pass as it runs: which pass
runs (pass N of M), each pass's state (done with its commit and date, running, not started), and for the running pass
its files read of those to read, its findings found and fixed, and when its last file was read. The Master pass's page
unless --run names a pass; each run has a page of its own. The first call for a run publishes its page and prints its
link; later calls update its data. Once a page exists, Vibe64 also updates it after each change to a pass's plan and
each start, tick, add or leave-out on a pass's ledger, at most every 30 seconds.
A Master pass's page needs no command: Vibe64 publishes it when the Master pass starts and shows its link in the chat.`;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
// A ranged line's ranges; a line whose ranges are damaged counts as one, so the page is still sent.
const rangesOf = (info) => {
  try {
    return ledgerLineRanges(info);
  } catch {
    return null;
  }
};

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
 * The running pass's ledger counts: its lines ticked of total, left-out lines not counted, and how many left out by its
 * AI wait for the person (a count only: the page lists no file). A run since a commit counts
 * its changed ranges (passLedgerReads.js ledgerLineRanges: a ranged line's ranges tick with it, a file new since the
 * commit is one), as ranges while any line has some; otherwise, a first run's or one that fell back to the whole app,
 * files. With the latest tick's time.
 * @param {import("./types.js").PassLedger} ledger
 */
function ledgerCounts(ledger) {
  let [ticked, total, ranged, lastTick] = [0, 0, false, Number.NEGATIVE_INFINITY];
  for (const file of ledger.files.values()) {
    if (file.state === "left-out") continue;
    const ranges = ledger.record.run === "since" ? rangesOf(file.info) : null;
    const weight = ranges ? ranges.length : 1;
    ranged ||= Boolean(ranges);
    total += weight;
    if (!file.tick) continue;
    ticked += weight;
    const at = Date.parse(file.tick.at);
    if (at > lastTick) lastTick = at;
  }
  return {
    unit: ranged ? "ranges" : "files",
    ticked,
    total,
    waiting: ledger.waiting,
    lastTickAt: Number.isFinite(lastTick) ? new Date(lastTick).toISOString() : null
  };
}

/**
 * The page's data (data.json), and nothing else: the run's passes in order, each done (recorded by Genesis since this
 * run started, with its done commit and date), running (the pass whose ledger this run started and Genesis has not
 * recorded done) or not started; and the running pass's place (N of M), its ledger's counts and latest tick, and its
 * run's findings found and fixed where Genesis's run status records them (null where it doesn't). A Master pass's
 * passes are its run status's, and with none logged the page is empty; a single pass's page shows that pass alone,
 * its run starting with its ledger.
 * @param {{ run: string, status: object | null, listing: object | null,
 *   ledger: import("./types.js").PassLedger | null, now: Date }} input
 *   run: master-pass or a pass id; status: Genesis's run status of that run; listing: Genesis's pass listing (its
 *   record of done passes), or null when it couldn't be read; ledger: the session's pass started last for a Master
 *   pass, the pass's own for a single pass, or null
 */
function passRunPageData({ run, status, listing, ledger, now }) {
  const master = run === MASTER_PASS;
  const generatedAt = now.toISOString();
  const statusPasses = Array.isArray(status?.passes) ? status.passes : [];
  if (master && (!status?.state || status.state === "none")) return { run, title: "Master pass", empty: true, generatedAt };
  const records = doneRecords(listing);
  const ids = master ? statusPasses.map((pass) => pass.id) : [run];
  const titleOf = (id) => statusPasses.find((pass) => pass.id === id)?.title || records.get(id)?.title || id;
  // This run's start: the Master pass's logged start, or a single pass's ledger's; without one, any record counts.
  const from = Date.parse(master ? status.startedAt : ledger?.record.start);
  const inRun = (iso) => Number.isNaN(from) || Date.parse(iso) >= from;
  const done = (id) => {
    const record = records.get(id);
    return record?.at && inRun(record.at) ? record : null;
  };
  const pass = ledger?.record.pass;
  const runningId = ledger && ids.includes(pass) && inRun(ledger.record.start) && !done(pass) &&
    !(master && ["finished", "stopped"].includes(status.state)) ? pass : null;
  // The run's own finding and fix counts: the running pass's open run in Genesis's run status.
  const open = runningId ? (statusPasses.find((entry) => entry.id === runningId)?.runs || []).findLast((entry) => !entry?.endedAt) : null;
  const running = runningId ? {
    id: runningId,
    title: titleOf(runningId),
    number: ids.indexOf(runningId) + 1,
    of: ids.length,
    ...ledgerCounts(ledger),
    findings: isCount(open?.findings) ? open.findings : null,
    fixes: isCount(open?.fixes) ? open.fixes : null,
    start: ledger.record.start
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
 * What Genesis's pass record reads at in a source: HEAD and both record files' text (a missing file is empty). A
 * listing made at the same state gives the same done dates and commits.
 * @param {string} sourceRoot
 */
async function passRecordState(sourceRoot) {
  const text = (file) => readFile(path.join(sourceRoot, file), "utf8").catch((error) => {
    if (error?.code === "ENOENT") return "";
    throw error;
  });
  const parts = await Promise.all([sourceGit(sourceRoot, ["rev-parse", "--verify", "HEAD^{commit}"]), ...PASS_RECORD_FILES.map(text)]);
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/**
 * The ledger a run's page reads: a Master pass's, the session's pass started last (the one that may be running); a
 * single pass's, its own; null with none. @param {object} context the plan's context (passLedgerDirectory) @param {string} run
 */
async function runLedger(context, run) {
  const planFolder = passLedgerDirectory(context);
  const started = await startedPasses(planFolder);
  const record = run === MASTER_PASS ? started[0] : started.find((entry) => entry.pass === run);
  return record ? readPassLedger(planFolder, record.pass) : null;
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
   * once HEAD, a record file or the copies changed since the one kept. The state is read before the listing, so a
   * change made while Genesis lists is seen by the next send. A source whose state can't be read is asked every time; a
   * listing that fails is not kept.
   */
  async function passListing({ sessionId, sourceRoot, store }) {
    const descriptor = await store.readSessionSourceDescriptor(sessionId);
    const session = { ...descriptor, ...await store.readSession(sessionId), id: sessionId, sessionId };
    const copies = sessionConnectedRoots(session).join("\0");
    const state = await passRecordState(sourceRoot).then((records) => `${records}\0${copies}`, () => null);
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
    // A ledger or a listing that can't be read leaves the page without that part, never unsent.
    const context = { runtime: { store }, session: { sessionId } };
    const [status, listing, ledger] = await Promise.all([
      inspectRun({ projectRoot: sourceRoot, run }),
      passListing({ sessionId, sourceRoot, store }).catch(() => null),
      runLedger(context, run).catch(() => null)
    ]);
    const data = encoded(passRunPageData({ run, status, listing, ledger, now: new Date(now()) }));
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
  passRecordState,
  passRunPageData,
  REFRESH_MIN_INTERVAL_MS
};
