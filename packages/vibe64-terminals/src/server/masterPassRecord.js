// What holds while a pass run is open, and a Master pass's page note. Since 26 Dec 2026 (the owner: passes come out of
// plans) a Master pass is Genesis's pass queue, verified at its end: each of its passes is a pass request of its own
// (passRequests.js), and Genesis's last finish records the Master pass itself, so Vibe64 records nothing at a request's
// end. A pass run keeps commit ids in Genesis's state (its fixes' proofs, its Review and Deslop's `through`, its
// Verification's head) that a Save or Update would rewrite, so while Genesis's status shows a run open in the session,
// the AI's `vibe64-helper session save` and `update` are refused, and every save the person didn't choose waits
// (automaticSaveWait.js), as the Master pass request's hold did before. Vibe64's own save after a pass's finish runs
// once Genesis has closed the run (assistantRoutingPlanFinish.js finishPass), so nothing holds it. The person's own Save
// and Update stay theirs to choose: a run stopped and never finished would otherwise hold them for good.
import { access } from "node:fs/promises";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { createGenesisPassRun } from "./genesisPassRun.js";
import { savesAutomatically } from "./assistantRoutingRequests.js";

// The task a typed Master pass names as it is admitted; its request then takes its queue's first pass as its task.
const MASTER_PASS_TASK = "master-pass";

/**
 * Whether a pass run is open in the session, as Genesis's status says it (`status` with no pass: the open run, the
 * queue's running item first): the run's pass and title, and whether its finish saves its work, Main chat's Automatically
 * save changes switch (only Main chat runs passes: a temporary chat's routing has no pass runs). Null when none is open,
 * the session's record (its metadata names its source) has no source, or Vibe64 never kept pass state for it (no state
 * folder, so Genesis isn't asked); a status Genesis refuses or fails to give is no run Vibe64 can name either.
 * @param {{ passRun?: { stateDir: Function, status: Function } }} [dependencies] Genesis's pass runs (genesisPassRun.js)
 * @returns {(runtime: { store: object }, session: { sessionId: string, metadata: Record<string, string> }) =>
 *   Promise<{ pass: string, title: string, autoSave: boolean } | null>}
 */
function createSessionPassRunOpen({ passRun } = {}) {
  let runs = passRun;
  return async function sessionPassRunOpen(runtime, session) {
    const sourceRoot = sessionSourcePath(session);
    if (!sourceRoot) return null;
    runs ||= createGenesisPassRun();
    const context = { runtime, session, sourceRoot };
    const kept = await access(runs.stateDir(context)).then(() => true, () => false);
    if (!kept) return null;
    const run = (await runs.status(context, {}).catch(() => null))?.run;
    if (!run?.pass) return null;
    return { pass: run.pass, title: run.title || run.pass, autoSave: savesAutomatically(session.metadata) };
  };
}

/** The session's open pass run with Genesis's own pass runs (createSessionPassRunOpen). */
const sessionPassRunOpen = createSessionPassRunOpen();

/**
 * The chat's note with a Master pass's live page, which Vibe64 published as it started. A page whose layout someone
 * changed keeps it and gets only the page's data, which since 24 Dec 2026 holds only each pass's state and the running
 * pass's counts (passRunPage.js passRunPageData), so a layout made for the earlier data may show nothing: the note says
 * so, and that an archived page is published again with Vibe64's own layout.
 * @param {{ title: string, link: string, keptLayout?: boolean }} page
 */
function masterPassPageNote(page) {
  const kept = page.keptLayout ? " Its layout was changed by hand, so Vibe64 keeps that layout and updates only its data. That " +
    "data now holds only each pass's state and the running pass's counts: a layout made before 24 Dec 2026 may show nothing; " +
    "archive the page and Vibe64 publishes its own again." : "";
  return `Master pass started. Its live page, which Vibe64 keeps current from Genesis's pass runs (their status and queue): [${page.title}](${page.link})${kept}`;
}

export { MASTER_PASS_TASK, createSessionPassRunOpen, masterPassPageNote, sessionPassRunOpen };
