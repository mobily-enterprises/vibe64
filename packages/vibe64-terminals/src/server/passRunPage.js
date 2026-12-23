// `vibe64-helper passes page`: a page everyone on the project can open, showing a pass or Master pass while it runs, from
// Genesis's run status (`inspect run`: each pass's state, how far behind it is, its runs, catch-ups, passes undoing each
// other, every change and open questions). The status lives in the session's Git directory, which a page's scheduled
// refresh (a fresh checkout of the saved project) never sees, so the session sends it: the command publishes a run's page
// once and afterwards replaces its data, and a deep run's plan change updates each page that exists, at most every 30 s
// (a change inside them is sent once they pass). A Master pass needs no command: the first deep-run plan of a Master
// pass request publishes the session's Master pass page (or brings the one it has up to date), once per request, and
// the chat shows its link, with no AI step (deepRunPlanChanged). The page's headline progress is the session's plan, as
// the plan bar reads it, only while the plan's `Deep run:` request is the run going on now, and it says when each source
// it shows was last written.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { vibe64Error } from "@local/vibe64-core/server/core";
import { readFileBeneath, statBeneath } from "@local/vibe64-execution/server/filesBeneath";

import { readWorkPlan, readWorkPlanPage } from "./assistantWorkPlan.js";
import { parseDeepRunPlan } from "./deepRunParts.js";
import { MASTER_PASS_TASK } from "./masterPassRecord.js";
import { runGit } from "./sessionSourceCommands.js";

// Where the session keeps its pages, one per run, beside its other host metadata, never in the source:
// `{ "master-pass": { id, version, layout, handMade } }`, the version Vibe64 last wrote and the layout (index.html's hash)
// it wrote; an earlier editor kept the page's id alone (`{ "master-pass": "<page id>" }`).
const PAGES_METADATA = "pass_run_pages";
// The Master pass request whose page the chat last showed: a later deep-run plan of the same request shows none.
const ANNOUNCED_METADATA = "pass_run_page_master_pass";
const REFRESH_MIN_INTERVAL_MS = 30_000;
const RUN_NAME = /^[a-z][a-z0-9-]{0,40}$/u;
// The page's layout: index.html draws what view.js makes of data.json.
const LAYOUT_FILES = Object.freeze(["index.html", "view.js"]);
const LAYOUT_FOLDER = new URL("./passRunPage/", import.meta.url);
// The Master pass's ledger in the session's Git directory (the genesis-master-pass skill's "Keep the Master ledger"):
// its `## Running now` section's first `- Now:` line says the step in words, and its `## Steps` section the running pass's
// five steps with their counts, which Genesis's run status lacks.
const LEDGER_PATH = "genesis/passes/master-pass.md";
const LEDGER_MAX_BYTES = 64 * 1024;
const NOW_STEP_MAX_CHARACTERS = 600;
// `## Steps`: `Pass: <pass id>`, then one `- [<mark>] <name>: <done> of <total> <unit>` line per step (the mark is
// informational; the numbers decide).
const STEPS_PASS_LINE = /^Pass:\s*([a-z][a-z0-9-]{0,40})\s*$/u;
const STEP_LINE = /^- \[[^\]]?\]\s+(.+?):\s+(\d+) of (\d+)(?:\s+(.+?))?\s*$/u;
const STEP_TEXT_MAX_CHARACTERS = 80;
const STEPS_MAX = 20;
// The Master pass's run log (Genesis's `passes log`), one JSON event per line: its `fix` events count each pass's
// commits, including fixes logged after a run ended, which the run status's per-run counts can miss.
const EVENTS_PATH = "genesis/passes/master-pass.events.jsonl";
const EVENTS_MAX_BYTES = 4 * 1024 * 1024;

const PASSES_GROUP_HELP = `Usage: vibe64-helper passes page [--run <master-pass|pass id>]

Publishes a page everyone on the project can open that shows this session's pass or Master pass as it runs: each pass's
state, how far behind it is, its runs and catch-ups, passes undoing each other, every change with its pass and files,
and open questions. It reads Genesis's run status (genesis inspect run), the Master pass's unless --run names a pass;
each run has a page of its own. The first call for a run publishes its page and prints its link; later calls update its
data. Once a page exists, Vibe64 also updates it after each change to a deep run's plan, at most every 30 seconds.
A Master pass's page needs no command: Vibe64 publishes it when the Master pass starts and shows its link in the chat.`;

/**
 * The page's data: Genesis's run status as it is, the session's plan's count (planCount) while the plan is the run going
 * on now's (isRunGoingOn), what the Master pass's ledger and run log add when they say it (the step in words, the
 * running pass's steps, each pass's fix count, when the ledger was last written), and when it was read.
 * @param {object} status @param {Date} now
 * @param {{ nowStep?: string, passSteps?: object | null, fixCounts?: object | null, ledgerWrittenAt?: string,
 *   plan?: { built: number, items: number, updatedAt: string } | null }} [extras]
 */
function passRunPageData(status, now, { nowStep = "", passSteps = null, fixCounts = null, ledgerWrittenAt = "", plan = null } = {}) {
  return {
    ...status,
    ...(plan ? { plan } : {}),
    ...(nowStep ? { nowStep } : {}),
    ...(passSteps ? { passSteps } : {}),
    ...(fixCounts ? { fixCounts } : {}),
    ...(ledgerWrittenAt ? { ledgerWrittenAt } : {}),
    generatedAt: now.toISOString()
  };
}

/**
 * The session's current plan as the plan bar reads it (the plan's summary, `/work-plan?summary=true`): its step, with
 * its record, and when the AI last brought it up to date; with the run its `Deep run:` line names (parseDeepRunPlan),
 * read from the same revision of the plan, else no summary. @param {object} store @param {string} sessionId
 */
async function sessionPlanSummary(store, sessionId) {
  const context = { runtime: { store }, session: { sessionId } };
  const plan = await readWorkPlan(context);
  const summary = (await readWorkPlanPage(context, { summary: true })).current;
  if (!plan || summary?.revision !== plan.revision) return null;
  return { ...summary, deepRun: parseDeepRunPlan(plan.text) };
}

/**
 * Whether a plan's `Deep run:` request is the run going on now, as the run status names it: its latest run (`step`),
 * that pass's run still open, and the pass's title. The request names the pass (Genesis words a pass's run with its
 * title, a whole-app run with the pass's own request, such as "Give the whole app its visual identity.", which holds
 * it), and its scope is that run's: the whole app for a full run (any request that isn't one since a commit, as the
 * identity pass's reads to parseDeepRunPlan as no scope), the changes since the commit a run since a commit or a
 * catch-up starts from. Either Genesis wording reads ("deeply", "since base commit"); a finished or stopped run, or
 * one between passes, runs nothing.
 * @param {ReturnType<typeof parseDeepRunPlan> | undefined} deepRun the plan's run @param {object} status
 */
function isRunGoingOn(deepRun, status) {
  const { request, scope } = deepRun || {};
  if (!request || ["finished", "stopped"].includes(status?.state)) return false;
  const step = status?.step;
  const pass = Array.isArray(status?.passes) ? status.passes.find((entry) => entry?.id === step?.pass) : null;
  const run = Array.isArray(pass?.runs) ? pass.runs.findLast((entry) => !entry?.endedAt) : null;
  const title = typeof pass?.title === "string" ? pass.title.toLowerCase() : "";
  if (!run || !title) return false;
  const words = request.toLowerCase().replace(/ deeply(?=[.:])/gu, "");
  if (scope?.kind !== "since") return run.kind === "full" && words.includes(title);
  const from = String(typeof run.from === "string" ? run.from : run.from?.id || run.from?.short || "").toLowerCase();
  return run.kind !== "full" && words.split(": the changes since ")[0] === title &&
    Boolean(from) && (from.startsWith(scope.commit) || scope.commit.startsWith(from));
}

/**
 * The plan's count, the one the plan bar shows (`<built> of <items> built`: every item once the plan is past building),
 * and when the AI last brought the plan up to date (the plan view's Updated, otherwise when it was saved); null without
 * a current plan with items. @param {{ step?: object | null, updatedAt?: string } | null} summary
 */
function planCount(summary) {
  const step = summary?.step;
  if (!Number.isSafeInteger(step?.items) || step.items < 1) return null;
  return { built: step.step === "implementation" ? step.built : step.items, items: step.items, updatedAt: summary.updatedAt || "" };
}

/** Text in one line, at most `max` characters, ending with an ellipsis when cut. @param {string} text @param {number} max */
function oneLine(text, max) {
  const characters = Array.from(String(text).replace(/\s+/gu, " ").trim());
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : characters.join("");
}

/**
 * The lines of one ledger section, from its `## <heading>` line to the next heading of any level; null without it.
 * @param {string} ledger @param {string} heading
 */
function ledgerSection(ledger, heading) {
  const lines = String(ledger).split(/\r?\n/u);
  const start = lines.findIndex((line) => line.replace(/\s+$/u, "") === `## ${heading}`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,6}\s/u.test(line));
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * The ledger's step in words: its `## Running now` section's first `- Now:` line, without the prefix, in one line of
 * plain text and at most 600 characters; empty when the ledger has no such section or line. @param {string} ledger
 */
function ledgerNowStep(ledger) {
  const line = ledgerSection(ledger, "Running now")?.find((entry) => entry.startsWith("- Now:"));
  return line ? oneLine(line.slice("- Now:".length), NOW_STEP_MAX_CHARACTERS) : "";
}

/**
 * The ledger's `## Steps` section: `{ pass, steps: [{ name, done, total, unit }] }`, at most 20 steps, names and units
 * at most 80 characters. A step line that doesn't match, or whose done is above its total, is skipped (`0 of 0` is a
 * step done); without a `Pass:` line or any valid step there are none (null). @param {string} ledger
 */
function ledgerPassSteps(ledger) {
  let pass = "";
  const steps = [];
  for (const line of ledgerSection(ledger, "Steps") || []) {
    const named = STEPS_PASS_LINE.exec(line);
    if (named) {
      pass ||= named[1];
      continue;
    }
    const step = STEP_LINE.exec(line);
    if (!step || steps.length >= STEPS_MAX) continue;
    const [done, total] = [Number(step[2]), Number(step[3])];
    if (!Number.isSafeInteger(total) || done > total) continue;
    steps.push({ name: oneLine(step[1], STEP_TEXT_MAX_CHARACTERS), done, total, unit: oneLine(step[4] || "", STEP_TEXT_MAX_CHARACTERS) });
  }
  return pass && steps.length ? { pass, steps } : null;
}

/** Each pass's `fix` events in the run log, by pass id; lines that aren't JSON are ignored; null with none. @param {string} log */
function runLogFixCounts(log) {
  const counts = new Map();
  for (const line of String(log).split(/\r?\n/u)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.kind === "fix" && typeof event.pass === "string" && event.pass) counts.set(event.pass, (counts.get(event.pass) || 0) + 1);
  }
  return counts.size ? Object.fromEntries(counts) : null;
}

/** The session's own Git directory, as Git names it: a session's `.git` can be a file. @param {string} sourceRoot */
async function sessionGitDirectory(sourceRoot) {
  return (await runGit(sourceRoot, ["rev-parse", "--absolute-git-dir"], [sourceRoot])).trim();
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
 * @param {(sessionId: string) => Promise<object>} dependencies.storeFor the session's store
 * @param {(store: object, sessionId: string) => Promise<{ id: string, name: string }>} dependencies.pageAuthor who the
 *   page is by, as the pages command names it
 * @param {{ warn: Function }} dependencies.logger
 * @param {(sourceRoot: string) => Promise<string>} [dependencies.gitDirectoryOf] the session's Git directory, where
 *   the Master pass ledger is
 * @param {() => number} [dependencies.now]
 * @param {(run: () => unknown, ms: number) => unknown} [dependencies.schedule] runs the update a change inside the 30
 *   seconds waits for, once they pass
 */
function createPassRunPages({
  readPages,
  inspectRun,
  storeFor,
  pageAuthor,
  logger,
  gitDirectoryOf = sessionGitDirectory,
  now = Date.now,
  schedule = laterUnref
}) {
  const lastRefresh = new Map();
  const waiting = new Set();

  /**
   * What the Master pass's ledger and run log add to the page, each read once, bounded and through no link: the step
   * in words, the running pass's steps and when the ledger was last written, from the ledger, each pass's fix count
   * from the log. Anything missing or unreadable gives none of it: the page shows the run without it.
   */
  async function readMasterPassExtras(sourceRoot) {
    const gitDirectory = await gitDirectoryOf(sourceRoot).catch(() => null);
    if (!gitDirectory) return {};
    const beneath = { area: "the session's Git directory", links: "none" };
    const read = (relativePath, maxBytes) => readFileBeneath(gitDirectory, relativePath, { ...beneath, encoding: "utf8", maxBytes })
      .catch(() => "");
    const [ledger, log, ledgerEntry] = await Promise.all([read(LEDGER_PATH, LEDGER_MAX_BYTES), read(EVENTS_PATH, EVENTS_MAX_BYTES),
      statBeneath(gitDirectory, LEDGER_PATH, beneath).catch(() => null)]);
    return {
      nowStep: ledgerNowStep(ledger),
      passSteps: ledgerPassSteps(ledger),
      fixCounts: runLogFixCounts(log),
      ledgerWrittenAt: ledger && ledgerEntry ? ledgerEntry.mtime.toISOString() : ""
    };
  }

  /**
   * One run's page with the run's status now. A new run's page is published with Vibe64's layout. An existing one gets
   * Vibe64's newer layout only while nobody else changed the page since Vibe64 last wrote it; a page someone changed
   * (an AI's or a person's own layout, as beepollen's Master pass page was, 21 Dec 2026, version 66) keeps its layout for
   * good and gets only its data.json (its own layout ignores what it doesn't draw, such as nowStep or passSteps), with a warning
   * when Vibe64's layout is newer, and the page answers `keptLayout`. A page that is gone or archived is published again.
   */
  async function sendPage({ sessionId, sourceRoot, run, store, pageIds }) {
    const pages = readPages();
    if (!pages) throw vibe64Error("Vibe64 pages are unavailable here.", "vibe64_passes_pages_unavailable");
    const status = await inspectRun({ projectRoot: sourceRoot, run });
    const master = run === "master-pass" ? await readMasterPassExtras(sourceRoot) : {};
    // A plan that can't be read, or one of another run than the one going on now, leaves the page without its count,
    // never unsent.
    const summary = await sessionPlanSummary(store, sessionId).catch(() => null);
    const plan = isRunGoingOn(summary?.deepRun, status) ? planCount(summary) : null;
    const data = encoded(passRunPageData(status, new Date(now()), { ...master, plan }));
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
      page = (await pages.publishPage({ title: run === "master-pass" ? "Passes: Master pass" : `Passes: ${run}`, files, by, sessionId })).page;
      record = { id: page.id, version: page.version, layout, handMade: false };
    }
    // The caller's map takes it too: a refresh sends each run's page in turn from one read.
    pageIds[run] = record;
    await store.writeMetadataValue(sessionId, PAGES_METADATA, JSON.stringify(pageIds));
    return page;
  }

  /** Publishes the run's page, or replaces its data, and answers with the page. */
  async function publish({ sessionId, sourceRoot, run = "master-pass" }) {
    if (!RUN_NAME.test(run)) throw vibe64Error(`--run takes master-pass or a pass id, not ${JSON.stringify(run)}.`, "vibe64_passes_run_invalid");
    const store = await storeFor(sessionId);
    lastRefresh.set(sessionId, now());
    return sendPage({ sessionId, sourceRoot, run, store, pageIds: await readPageIds(store, sessionId) });
  }

  /**
   * After a deep run's plan changes: updates each of the session's pages with its own run. Within 30 seconds of the
   * last update, the change waits for them to pass, and one update then sends every change made meanwhile. It never
   * fails its caller; a failure is logged.
   */
  async function refreshSoon({ sessionId, sourceRoot }) {
    const wait = REFRESH_MIN_INTERVAL_MS - (now() - (lastRefresh.get(sessionId) ?? -Infinity));
    if (wait > 0) {
      if (!waiting.has(sessionId)) {
        waiting.add(sessionId);
        schedule(() => {
          waiting.delete(sessionId);
          return refreshSoon({ sessionId, sourceRoot });
        }, wait);
      }
      return false;
    }
    try {
      const store = await storeFor(sessionId);
      const pageIds = await readPageIds(store, sessionId);
      if (!Object.keys(pageIds).length) return false;
      lastRefresh.set(sessionId, now());
      for (const run of Object.keys(pageIds)) await sendPage({ sessionId, sourceRoot, run, store, pageIds });
      return true;
    } catch (error) {
      logger.warn({ sessionId, error: error?.message }, "The pass-run page could not be updated.");
      return false;
    }
  }

  /**
   * After a deep run's plan changes, for the session's routing request: the first change of a Master pass request
   * publishes the session's Master pass page, or updates the one it has, and answers it for the chat to show; any other
   * change updates the pages that exist (refreshSoon) and answers null. It never fails its caller; a failure is logged.
   * @param {{ sessionId: string, sourceRoot: string, request: { task?: string, messageId?: string } | null }} change
   * @returns {Promise<object | null>} the page, when this Master pass request's page is new to the chat
   */
  async function deepRunPlanChanged({ sessionId, sourceRoot, request }) {
    const messageId = request?.task === MASTER_PASS_TASK ? request.messageId : "";
    try {
      const store = await storeFor(sessionId);
      if (!messageId || await store.readMetadataValue(sessionId, ANNOUNCED_METADATA) === messageId) {
        await refreshSoon({ sessionId, sourceRoot });
        return null;
      }
      const page = await publish({ sessionId, sourceRoot, run: "master-pass" });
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
    deepRunPlanChanged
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
    let runName = "master-pass";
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
  deepRunPlanChanged: async () => null
});

export {
  ANNOUNCED_METADATA,
  createPassRunPages,
  createPassesCommandGroup,
  NO_PASS_RUN_PAGES,
  PAGES_METADATA,
  passRunPageData,
  REFRESH_MIN_INTERVAL_MS
};
