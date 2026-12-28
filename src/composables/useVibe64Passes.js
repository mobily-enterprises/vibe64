import { computed, inject, ref, unref, watch } from "vue";
import { useEndpointResource } from "@jskit-ai/http-web/client/composables/useEndpointResource";
import { FULL_TEST_SUITE_ID, passRunsOnlyWhenNamed } from "@local/vibe64-runtime/shared/assistantFinishing";
import { useVibe64ProjectSlug } from "@/composables/useVibe64ProjectScope.js";
import { LOCAL_ASSISTANT_VIEWER, VIBE64_ASSISTANT_VIEWER_KEY } from "@/lib/vibe64AssistantHost.js";
import { vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { readRefOrGetterValue } from "@/lib/vueRefOrGetterValue.js";

/**
 * One run Genesis offers for a pass, as Genesis gives it: its label and the request Run sends verbatim; a run may also
 * carry the files and lines it reads, which its label shows, and the since-last run the commit it starts from.
 * @typedef {{ id: string, label: string, request: string, files?: number, lines?: number, commit?: string }} Vibe64PassRun
 */

/**
 * One pass as the chat lists it: Genesis's pass with its last completed run in this project (lastRun,
 * an ISO time, or null when it never completed), the files changed since the commit that run started
 * from (every file in the app when it never completed; null when its record names no such commit), the
 * runs Genesis offers for it, and why the Genesis serving the project cannot run it (null when it can).
 * @typedef {{ id: string, title: string, description: string, recommend: { when: string, hint: string }, request: string,
 *   lastRun: string | null, filesSince: number | null, unavailable: string | null, runs: Vibe64PassRun[],
 *   snoozedUntil: string, dismissed: boolean }} Vibe64Pass
 */

/**
 * The session's running pass as Passes shows it, from Genesis's pass status: its id, its counts, Genesis's step (Step n
 * of m, named by its marker: started, read, reviewed, verified, finished), and the files its AI left out on its own,
 * which wait for the person's Leave out or Add (each with the AI's reason); null while no pass runs.
 * @typedef {{ pass: string, counts: { total: number, ticked: number, leftOut: number, waiting: number, unread: number },
 *   step?: { n: number, of: number, name: string }, waiting: { path: string, reason: string }[] }} Vibe64PassLedger
 */

/**
 * When the project's full test suite last passed (an ISO time, or null when no pass is recorded), the commits since, and
 * its reminder's snooze and dismissal.
 * @typedef {{ lastPassedAt: string | null, commitsSince: number | null, snoozedUntil: string, dismissed: boolean }} Vibe64FullTestSuite
 */

const FULL_TEST_SUITE_MESSAGE = "Run the full test suite";

/**
 * The key starting holds while a run is being sent.
 * @param {Vibe64Pass} pass
 * @param {Vibe64PassRun} passRun
 */
const runKey = (pass, passRun) => `${pass.id}:${passRun.id}`;

/**
 * The run a person's choice starts: since its last completed run when it has one, otherwise (and for "whole") the
 * full codebase.
 * @param {Vibe64Pass} pass
 * @param {"since-last" | "whole"} scope
 * @returns {Vibe64PassRun | null}
 */
const scopeRun = (pass, scope) => (scope === "since-last" && pass.runs.find(({ id }) => id === "since-last"))
  || pass.runs.find(({ id }) => id === "whole") || null;

const SERIES_WORDS = Object.freeze({ whole: "on the whole app", "since-last": "since their last completed run" });
const titleList = (titles) => titles.length < 2 ? titles.join("") : `${titles.slice(0, -1).join(", ")} and ${titles.at(-1)}`;

/**
 * A count with its noun, in the person's own number format: "1 file", "1,897 files".
 * @param {number} count
 * @param {string} noun singular
 */
const counted = (count, noun) => `${count.toLocaleString()} ${count === 1 ? noun : `${noun}s`}`;

/**
 * Genesis's step of a running pass in words, "Step 2 of 5: Read" (26 Dec 2026, Genesis's pass status): the marker's name
 * as Genesis gives it, so one this release doesn't know still reads; empty without a whole step.
 * @param {{ n?: number, of?: number, name?: string } | null | undefined} step
 */
function stepLabel(step) {
  const name = typeof step?.name === "string" ? step.name.trim() : "";
  if (!name || !Number.isSafeInteger(step.n) || !Number.isSafeInteger(step.of) || step.n < 1 || step.n > step.of) return "";
  return `Step ${step.n} of ${step.of}: ${name[0].toUpperCase()}${name.slice(1)}`;
}

// When a pass last completed, or the full test suite last passed, in the person's own clock: date and time, so two runs
// the same day read apart.
const RUN_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
/** @param {string} at ISO time */
const runTime = (at) => RUN_TIME_FORMAT.format(new Date(at));

/**
 * The message a series of passes sends: "Run Security pass, Data pass and Deslop since their last completed run."
 * @param {string[]} titles in the order they run
 * @param {"whole" | "since-last"} runId the one run all of them take
 */
const seriesMessage = (titles, runId) => `Run ${titleList(titles)} ${SERIES_WORDS[runId]}.`;

/**
 * The chat's Passes: the passes Genesis offers with their runs, the one the server's rule suggests now, the
 * suggestion's Later and Dismiss, and the running pass's step and files its AI left out, with the person's own Leave out
 * and Add (the one way such a file is settled: no AI does it) and Abandon (the one way a pass is stopped). Nothing here marks a pass done: a pass's last completed run
 * moves only when Genesis finishes the pass. Run and a series of ticked passes each send the person's own message, one
 * request (several passes too: the server queues them); so does the full test suite's Run, which the server may suggest
 * in place of a pass. The chat's plan Pause and Resume ride along here and act on the plan alone.
 * Nothing here ever runs a pass by itself.
 * @param {{
 *   session: import("vue").MaybeRefOrGetter<object | null>,
 *   sessionsApiPath: import("vue").MaybeRefOrGetter<string>,
 *   enabled: import("vue").MaybeRefOrGetter<boolean>,
 *   idle: import("vue").MaybeRefOrGetter<boolean>,
 *   send: (input: object) => Promise<unknown> | unknown
 * }} options idle is true while Main chat has no turn running; the list is read again each time it
 *   becomes idle, as a finished turn may have run a pass or changed files.
 */
function useVibe64Passes({ session, sessionsApiPath, enabled, idle, send }) {
  const projectSlug = useVibe64ProjectSlug();
  /** @type {import("@/lib/vibe64AssistantHost.js").AssistantViewerSource} */
  const viewer = inject(VIBE64_ASSISTANT_VIEWER_KEY, LOCAL_ASSISTANT_VIEWER);
  const actorKey = computed(() => unref(viewer)?.actorKey || "");
  const sessionId = computed(() => readRefOrGetterValue(session)?.sessionId || "");
  const sessionsPath = computed(() => String(readRefOrGetterValue(sessionsApiPath) || ""));
  const path = computed(() => vibe64SessionPath(sessionsPath.value, sessionId.value, "/passes"));
  const readable = computed(() => readRefOrGetterValue(enabled) && Boolean(sessionId.value && sessionsPath.value && actorKey.value));
  const resource = useEndpointResource({
    enabled: readable,
    path,
    queryKey: computed(() => ["vibe64-passes", projectSlug.value, sessionsPath.value, sessionId.value, actorKey.value]),
    fallbackLoadError: "Passes could not be loaded.",
    queryOptions: { meta: { jskit: { requestRecovery: false } }, retry: false, refetchOnWindowFocus: false }
  });
  watch(() => readRefOrGetterValue(idle), (now, before) => {
    if (now && before === false && readable.value) void resource.reload();
  });
  /** @type {import("vue").ComputedRef<Vibe64Pass[]>} */
  const passes = computed(() => resource.data.value?.passes || []);
  // Why the Genesis serving the project runs no pass; empty when it runs them.
  const unavailable = computed(() => resource.data.value?.unavailable || "");
  /** @type {import("vue").ComputedRef<Vibe64FullTestSuite | null>} */
  const fullTestSuite = computed(() => resource.data.value?.fullTestSuite || null);
  /** @type {import("vue").ComputedRef<Vibe64PassLedger | null>} */
  const ledger = computed(() => resource.data.value?.ledger || null);
  // The items the project's passes left for later: the server counts the `- ` item lines of Genesis's later.md.
  const laterItems = computed(() => Number(resource.data.value?.laterItems) || 0);
  // The one suggestion: a pass, or the full test suite as a pass-shaped suggestion of its own, which has no runs.
  const recommendation = computed(() => {
    const id = resource.data.value?.recommendation;
    if (id === FULL_TEST_SUITE_ID) {
      return fullTestSuite.value && { id, title: "Full test suite", lastRun: fullTestSuite.value.lastPassedAt, runs: [], ...fullTestSuite.value };
    }
    return passes.value.find((pass) => pass.id === id) || null;
  });
  // Genesis's order for running several passes (its Master pass order), each pass's id once, without the passes it
  // runs only when a person names them, which run from their own rows.
  const order = computed(() => {
    const ids = resource.data.value?.master?.passes || [];
    const several = passes.value.filter((pass) => !passRunsOnlyWhenNamed(pass)).map(({ id }) => id);
    return [...ids.filter((id) => several.includes(id)), ...several.filter((id) => !ids.includes(id))];
  });
  // Genesis's Master pass, when it can run here: Run sends it when every pass in `order` is selected.
  const master = computed(() => {
    const listed = resource.data.value?.master;
    return listed?.id && !listed.unavailable && listed.runs?.length ? listed : null;
  });
  const starting = ref("");
  const changing = ref("");
  const error = ref("");

  /**
   * Sends one Passes message as the person's own: it shows in the chat, Stop pauses the pass it runs, and Main chat
   * refuses it while a turn or goal is running, except the plan's Pause and Resume (the server's controlPlan), which
   * act whatever runs. starting holds key meanwhile.
   * @param {string} key
   * @param {object} input
   * @param {string} failed what the error says when the server gives no reason
   */
  async function sendPasses(key, input, failed) {
    if (starting.value) return false;
    starting.value = key;
    error.value = "";
    try {
      const result = await send({ ...input, submissionKind: "send" });
      if (result === false || result?.ok === false) throw new Error(result?.error || failed);
      return true;
    } catch (failure) {
      error.value = failure?.message || failed;
      return false;
    } finally {
      starting.value = "";
      void resource.reload();
    }
  }

  /**
   * Runs one of a pass's runs as a request of its own, with the request Genesis wrote for it as the message. The Master
   * pass runs this way too, exactly as Colleague sends it (genesisTask master-pass).
   * @param {Vibe64Pass} pass
   * @param {Vibe64PassRun} passRun
   */
  function run(pass, passRun) {
    return sendPasses(runKey(pass, passRun), { message: passRun.request, genesisTask: pass.id, passRun: passRun.id },
      `${pass.title} did not start.`);
  }

  /** Runs the project's full test suite once, as Main chat's request of its own (on Senior, as a pass is). */
  function runFullTestSuite() {
    return sendPasses(FULL_TEST_SUITE_ID, { message: FULL_TEST_SUITE_MESSAGE, fullTestSuite: true }, "The full test suite did not start.");
  }

  /**
   * Runs the ticked passes, in Genesis's order, each with the same run, one after another in one request.
   * @param {string[]} ticked pass ids
   * @param {"whole" | "since-last"} runId
   */
  function runSeries(ticked, runId) {
    const ids = order.value.filter((id) => ticked.includes(id));
    if (!ids.length) return Promise.resolve(false);
    const titles = ids.map((id) => passes.value.find((pass) => pass.id === id).title);
    return sendPasses(`series:${runId}`, { message: seriesMessage(titles, runId), passes: ids, passRun: runId }, "The passes did not start.");
  }

  /**
   * The person's Pause of the plan (15 Dec 2026): the AI's running turn, or a running final check, finishes, and nothing
   * of it starts after it; the chat's messages are ordinary chat until Resume. It writes no message.
   */
  function planPause() {
    return sendPasses("plan:pause", { message: "Pause", planAction: "pause" }, "The plan could not be paused.");
  }

  /**
   * The person's Resume of the plan: with nothing of it running it goes on with its next step (its turn, its Review and
   * Deslop or its final check); one that waits for the person shows why again, and their next message carries it on.
   */
  function planResume() {
    return sendPasses("plan:resume", { message: "Resume", planAction: "resume" }, "The plan could not be resumed.");
  }

  /**
   * One change to the list, saved through the session's passes and read again: Later or Dismiss, the person's Leave
   * out or Add of a running pass's files, or their Abandon of the running pass. changing holds key meanwhile, and nothing
   * else changes the list until it settles.
   * @param {string} key
   * @param {"recommendation" | "ledger" | "abandon"} route
   * @param {object} body
   * @param {string} failed what the error says when the server gives no reason
   */
  async function changePasses(key, route, body, failed) {
    if (changing.value) return false;
    changing.value = key;
    error.value = "";
    try {
      const result = await resource.save(body, { path: `${path.value}/${route}`, method: "POST" });
      if (result?.ok === false) throw new Error(result.error || failed);
      await resource.reload();
      return true;
    } catch (failure) {
      error.value = failure?.message || failed;
      return false;
    } finally {
      changing.value = "";
    }
  }

  /**
   * @param {Vibe64Pass} pass
   * @param {"snooze" | "dismiss"} action Later hides the suggestion for a week; Dismiss until the pass completes again.
   */
  function changeRecommendation(pass, action) {
    return changePasses(action, "recommendation", { passId: pass.id, action }, "The suggestion could not be changed.");
  }

  /**
   * The person's own Leave out or Add of files of the running pass: Leave out keeps each out of the pass, recorded as
   * theirs; Add puts it back for the AI to read. changing holds `ledger:<decision>:<path>` (or `:all`) meanwhile.
   * @param {string[]} files paths from the source's root
   * @param {"leave-out" | "add"} decision
   */
  function decideFiles(files, decision) {
    const running = ledger.value;
    if (!running || !files.length) return Promise.resolve(false);
    const key = `ledger:${decision}:${files.length === 1 ? files[0] : "all"}`;
    const failed = decision === "add" ? "The files could not be added." : "The files could not be left out.";
    return changePasses(key, "ledger", { pass: running.pass, decision, files }, failed);
  }

  /**
   * The person's own Abandon of the running pass (only they stop a pass: no AI can): Genesis ends its run, recording no
   * pass, and what it changed stays. changing holds `abandon` meanwhile.
   */
  function abandon() {
    const running = ledger.value;
    if (!running) return Promise.resolve(false);
    return changePasses("abandon", "abandon", { pass: running.pass }, "The pass could not be abandoned.");
  }

  return {
    passes,
    unavailable,
    recommendation,
    order,
    master,
    fullTestSuite,
    ledger,
    laterItems,
    decideFiles,
    abandon,
    loading: resource.isLoading,
    loadError: resource.loadError,
    starting,
    changing,
    error,
    run,
    runSeries,
    runFullTestSuite,
    planPause,
    planResume,
    snooze: (pass) => changeRecommendation(pass, "snooze"),
    dismiss: (pass) => changeRecommendation(pass, "dismiss"),
    reload: () => resource.reload()
  };
}

export { FULL_TEST_SUITE_ID, counted, runKey, runTime, scopeRun, seriesMessage, stepLabel, titleList, useVibe64Passes };
