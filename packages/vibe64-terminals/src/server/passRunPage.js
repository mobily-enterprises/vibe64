// `vibe64-helper passes page`: a page everyone on the project can open, showing a pass or Master pass while it runs, from
// Genesis's run status (`inspect run`: each pass's state, how far behind it is, its runs, catch-ups, passes undoing each
// other, every change and open questions). The status lives in the session's Git directory, which a page's scheduled
// refresh (a fresh checkout of the saved project) never sees, so the session sends it: the command publishes a run's page
// once and afterwards replaces its data, and a deep run's plan change updates each page that exists, at most every 30 s
// (a change inside them is sent once they pass). A Master pass needs no command: the first deep-run plan of a Master
// pass request publishes the session's Master pass page (or brings the one it has up to date), once per request, and
// the chat shows its link, with no AI step (deepRunPlanChanged).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { vibe64Error } from "@local/vibe64-core/server/core";

import { MASTER_PASS_TASK } from "./masterPassRecord.js";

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

const PASSES_GROUP_HELP = `Usage: vibe64-helper passes page [--run <master-pass|pass id>]

Publishes a page everyone on the project can open that shows this session's pass or Master pass as it runs: each pass's
state, how far behind it is, its runs and catch-ups, passes undoing each other, every change with its pass and files,
and open questions. It reads Genesis's run status (genesis inspect run), the Master pass's unless --run names a pass;
each run has a page of its own. The first call for a run publishes its page and prints its link; later calls update its
data. Once a page exists, Vibe64 also updates it after each change to a deep run's plan, at most every 30 seconds.
A Master pass's page needs no command: Vibe64 publishes it when the Master pass starts and shows its link in the chat.`;

/** The page's data: Genesis's run status as it is, and when it was read. @param {object} status @param {Date} now */
function passRunPageData(status, now) {
  return { ...status, generatedAt: now.toISOString() };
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
 * @param {() => number} [dependencies.now]
 * @param {(run: () => unknown, ms: number) => unknown} [dependencies.schedule] runs the update a change inside the 30
 *   seconds waits for, once they pass
 */
function createPassRunPages({ readPages, inspectRun, storeFor, pageAuthor, logger, now = Date.now, schedule = laterUnref }) {
  const lastRefresh = new Map();
  const waiting = new Set();

  /**
   * One run's page with the run's status now. A new run's page is published with Vibe64's layout. An existing one gets
   * Vibe64's newer layout only while nobody else changed the page since Vibe64 last wrote it; a page someone changed
   * (an AI's or a person's own layout, as beepollen's Master pass page was, 20 Dec 2026) keeps its layout for good and
   * gets only its data.json, with a warning when Vibe64's layout is newer, and the page answers `keptLayout`. A page
   * that is gone or archived is published again.
   */
  async function sendPage({ sessionId, sourceRoot, run, store, pageIds }) {
    const pages = readPages();
    if (!pages) throw vibe64Error("Vibe64 pages are unavailable here.", "vibe64_passes_pages_unavailable");
    const data = encoded(passRunPageData(await inspectRun({ projectRoot: sourceRoot, run }), new Date(now())));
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
