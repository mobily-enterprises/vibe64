import { computed, getCurrentScope, onScopeDispose, reactive, ref, toValue, watch } from "vue";
import { quietWaitMinutes } from "@/lib/vibe64BackgroundWorkLabel.js";

// A refused stop that gave no reason says what the chat's other refused Stops say.
const STOP_REFUSED = "It did not stop. Try Stop again.";
// A stop the AI accepted but that never took effect: after this long with the item still listed (and not stopping),
// its Stop comes back with this sentence.
const STOP_UNCONFIRMED_MS = 15_000;
const STOP_UNCONFIRMED = "The AI didn't stop it. Try again or stop the whole turn.";
// How long the live region stays empty before a sentence, and holds a sentence before the next: real time, so a
// screen reader sees the change (a Vue tick stays inside one browser task, where a repeat is never noticed).
const ANNOUNCE_GAP_MS = 150;
// How long a sentence stays in the live region once said, so a reader moving through the page later does not meet an
// old result there.
const ANNOUNCE_CLEAR_MS = 5_000;
// Said as the last task goes and the panel closes.
const ALL_FINISHED = "All background tasks finished.";
// The one noun every state uses (the icon, the panel, the working line and what is said), and an unlabelled item's name.
const UNLABELLED = "background task";

/**
 * How long an item has run, as a clock: "0:05", "59:59", "1:02:03". Each unit keeps its digits' count, and the figures
 * are tabular where it shows, so the time never jitters as it ticks. A time before its start reads as none.
 * @param {number} ms
 */
function backgroundItemClock(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/**
 * How long an item has run, as a screen reader says it: whole seconds under a minute ("41 seconds"), whole minutes
 * under an hour ("2 minutes"), then hours and minutes ("1 hour 5 minutes"). Never put in a live region.
 * @param {number} ms
 */
function backgroundItemSpokenTime(ms) {
  const unit = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const seconds = Math.max(0, Math.floor(Number(ms) / 1000) || 0);
  if (seconds < 60) return unit(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const hours = unit(Math.floor(minutes / 60), "hour");
  return minutes % 60 ? `${hours} ${unit(minutes % 60, "minute")}` : hours;
}

/**
 * What kind of item it is, from its engine's kind: a helper agent (Claude's "local_agent", "agent", …) or a command
 * (Claude's "local_bash", Codex's "command", and anything else), told apart by its icon and the kind screen readers hear
 * before its label. An item the AI gave no label is a "background task", the one noun every state uses, lower case
 * since it is read inside names ("Stop background task").
 * @param {string} kind
 */
function backgroundItemKind(kind) {
  return /agent/iu.test(String(kind || ""))
    ? { icon: "$smartToy", kindName: "Helper" }
    : { icon: "$terminal", kindName: "Command" };
}

/**
 * How many background tasks a turn runs, as the working line, the icon and the panel all say it, from the same turn
 * snapshot, so they change together: an engine that lists its tasks runs none once its list is empty (whatever count
 * it still says), else at least as many as it lists, more where its own count says more (it lists at most 50); an
 * engine that can't list them runs its own count.
 * @param {{ backgroundItems?: unknown, backgroundTasks?: unknown }} turn
 */
function backgroundTaskCount(turn) {
  const said = Number(turn?.backgroundTasks);
  const count = Number.isSafeInteger(said) && said > 0 ? said : 0;
  const items = turn?.backgroundItems;
  if (!Array.isArray(items)) return count;
  const listed = items.filter((item) => item && typeof item === "object" && String(item.id || "")).length;
  return listed ? Math.max(count, listed) : 0;
}

/**
 * Whether the working line lists the turn's background items: while it speaks for the AI's own active turn, whatever the
 * turn's phase (Claude's items while it works or waits on them; Codex's, whose turn has no background phase, while it
 * works), never in place of a reconnection, an unconfirmed stop or compaction.
 * @param {{ active: boolean, observationLost: boolean, reconnecting: boolean, phase?: string }} turn
 */
function backgroundItemsOnWorkingLine({ active, observationLost, reconnecting, phase }) {
  return Boolean(active) && !observationLost && !reconnecting && phase !== "compacting";
}

/**
 * The background items the Main chat's turn waits on (public #64): the running-figure icon's count and name, whether
 * its panel is open, and the panel's rows (what each is, how long it has run, and its own Stop), with each stop's
 * result for a polite live region. The turn reports `backgroundItems: [{ id, kind, label, startedAt, status }]` and
 * `backgroundTasks`, its count, or `null` with `backgroundItemsUnknown` for an engine that can't list them.
 *
 * One interval ticks every item's time each second, only while items show, and stops with the caller's scope.
 * @param {{
 *   active: () => boolean,
 *   items: () => Array<{ id: string, kind?: string, label?: string, startedAt?: string, status?: string }> | null | undefined,
 *   count?: () => number | null | undefined,
 *   unknown: () => boolean,
 *   stop: (itemId: string) => Promise<{ ok?: boolean, stopped?: boolean, message?: string }>
 * }} options `active`: the working line speaks for the turn (backgroundItemsOnWorkingLine); `count`: the turn's own
 *   count, which can be more than the at most 50 it lists; `stop`: the session's stop of one item, resolving its result
 *   or rejecting with an Error whose message is a plain sentence.
 */
function useVibe64BackgroundItems({ active, items, count = () => 0, unknown, stop }) {
  const source = computed(() => {
    const list = toValue(items);
    return Array.isArray(list) ? list.filter((item) => item && typeof item === "object" && String(item.id || "")) : [];
  });
  const listing = computed(() => Boolean(toValue(active)) && source.value.length > 0);
  // The items whose stop is on its way, those this page stopped (by the name the stop was said with, shown stopping
  // until the server's read drops them), and each refused stop's sentence, by item id.
  const pending = ref({});
  const stopped = ref({});
  const refusals = ref({});
  const announcement = ref("");
  // The panel the icon opens and closes.
  const open = ref(false);
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const unconfirmed = new Map();
  /**
   * The rows' label tooltips open now, by row id, each with what closes it: Escape closes those before the panel.
   * @type {Map<string, () => void>}
   */
  const openTooltips = new Map();

  const now = ref(Date.now());
  let ticker = 0;
  function stopTicking() {
    clearInterval(ticker);
    ticker = 0;
  }
  watch(listing, (shown) => {
    if (!shown) {
      stopTicking();
      return;
    }
    now.value = Date.now();
    if (!ticker) ticker = setInterval(() => { now.value = Date.now(); }, 1000);
  }, { immediate: true });
  let gap = 0;
  let clearing = 0;
  onScopeDispose(() => {
    stopTicking();
    clearTimeout(gap);
    clearTimeout(clearing);
    for (const timer of unconfirmed.values()) clearTimeout(timer);
    unconfirmed.clear();
  });

  // What the live region says, one sentence after another: each after the region has been empty for
  // ANNOUNCE_GAP_MS, and held that long before the next, so a sentence said again (two items refused alike, or one
  // refused twice) is announced again, and none replaces another unheard. ANNOUNCE_CLEAR_MS after the last one, the
  // region is emptied.
  let saying = Promise.resolve();
  const wait = () => new Promise((resolve) => { gap = setTimeout(resolve, ANNOUNCE_GAP_MS); });
  /** @param {string} text */
  function announce(text) {
    saying = saying.then(async () => {
      clearTimeout(clearing);
      announcement.value = "";
      await wait();
      announcement.value = text;
      await wait();
      clearing = setTimeout(() => {
        if (announcement.value === text) announcement.value = "";
      }, ANNOUNCE_CLEAR_MS);
    });
  }

  function labelOf(item) {
    return String(item.label || "").trim() || UNLABELLED;
  }

  // Each item's name in what is said: its label, with "2 of 3" where two or more items share it.
  const names = computed(() => {
    const labels = source.value.map(labelOf);
    const seen = new Map();
    return new Map(source.value.map((item, index) => {
      const label = labels[index];
      const total = labels.filter((other) => other === label).length;
      const nth = (seen.get(label) || 0) + 1;
      seen.set(label, nth);
      return [String(item.id), total > 1 ? `${label} ${nth} of ${total}` : label];
    }));
  });

  /** Tasks that finished on their own, in one sentence. @param {string[]} finished their names */
  function finishedSentence(finished) {
    if (finished.length === 1) return `${finished[0]} finished.`;
    if (finished.length === 2) return `${finished[0]} and ${finished[1]} finished.`;
    return `${finished.length} background tasks finished.`;
  }

  // An item that has gone takes its stop's state with it, and is said as it goes, in the list's order: one this page
  // stopped as "Stopped <name>.", one that finished on its own as "<name> finished." (several in one sentence), and the
  // last one going, which closes the panel, as "All background tasks finished." Nothing is said for items a turn that
  // has ended takes with it.
  const listed = computed(() => source.value.map((item) => ({ id: String(item.id), name: names.value.get(String(item.id)) || labelOf(item) })));
  watch(listed, (current, before = []) => {
    const present = new Set(current.map((entry) => entry.id));
    const leaving = before.filter((entry) => !present.has(entry.id));
    const sentences = leaving.filter((entry) => entry.id in stopped.value).map((entry) => `Stopped ${stopped.value[entry.id]}.`);
    // One whose stop is still on its way is said by stopItem once that stop settles.
    const finished = leaving.filter((entry) => !(entry.id in stopped.value) && !pending.value[entry.id]).map((entry) => entry.name);
    if (leaving.length && toValue(active)) {
      if (!current.length) sentences.push(ALL_FINISHED);
      else if (finished.length) sentences.push(finishedSentence(finished));
    }
    for (const state of [pending, stopped, refusals]) {
      if (Object.keys(state.value).some((id) => !present.has(id))) {
        state.value = Object.fromEntries(Object.entries(state.value).filter(([id]) => present.has(id)));
      }
    }
    for (const [id, timer] of unconfirmed) {
      if (present.has(id)) continue;
      clearTimeout(timer);
      unconfirmed.delete(id);
    }
    if (sentences.length) announce(sentences.join(" "));
  });

  const rows = computed(() => source.value.map((item) => {
    const id = String(item.id);
    const kind = backgroundItemKind(item.kind);
    const label = labelOf(item);
    const name = names.value.get(id) || label;
    const stopping = item.status === "stopping" || id in stopped.value;
    const busy = stopping || pending.value[id] === true;
    const started = Date.parse(String(item.startedAt || ""));
    const ran = Number.isFinite(started) ? now.value - started : NaN;
    return {
      id,
      icon: kind.icon,
      kindName: kind.kindName,
      label,
      clock: Number.isFinite(ran) ? backgroundItemClock(ran) : "",
      spokenElapsed: Number.isFinite(ran) ? `running for ${backgroundItemSpokenTime(ran)}` : "",
      state: stopping ? "stopping" : busy ? "pending" : "running",
      busy,
      stopName: `${busy ? "Stopping" : "Stop"} ${name}`,
      // A refusal stays while Stop is pressed again, until a stop works.
      refusal: stopping ? "" : String(refusals.value[id] || "")
    };
  }));

  const unknownShown = computed(() => Boolean(toValue(active)) && !source.value.length && toValue(unknown) === true);
  const visible = computed(() => listing.value || unknownShown.value);
  // The panel closes with the last task, and the next tasks' icon starts closed.
  watch(visible, (shown) => { if (!shown) open.value = false; });
  // How many run (backgroundTaskCount): none known for an engine that can't list them and gives no count.
  const running = computed(() => {
    const total = backgroundTaskCount({ backgroundItems: unknownShown.value ? null : source.value, backgroundTasks: toValue(count) });
    return unknownShown.value && !total ? null : total;
  });

  /**
   * After a stop the AI accepted: an item still listed, and not stopping, once STOP_UNCONFIRMED_MS have passed did
   * not stop, so its Stop comes back with why.
   * @param {string} id
   */
  function watchStopTakesEffect(id) {
    clearTimeout(unconfirmed.get(id));
    unconfirmed.set(id, setTimeout(() => {
      unconfirmed.delete(id);
      const item = source.value.find((entry) => String(entry.id) === id);
      if (!item || item.status === "stopping" || !(id in stopped.value)) return;
      const name = stopped.value[id];
      const { [id]: _dropped, ...stillStopped } = stopped.value;
      stopped.value = stillStopped;
      refusals.value = { ...refusals.value, [id]: STOP_UNCONFIRMED };
      announce(`${name}: ${STOP_UNCONFIRMED}`);
    }, STOP_UNCONFIRMED_MS));
  }

  /**
   * Stops one item. Its Stop says Stopping… until the stop settles; a stop that worked says "Stopping <name>." and keeps
   * it stopping until the item goes (its Stop's name says "Stopping <name>"; "Stopped <name>." is said as it goes), and a refused one shows why under it,
   * the last refusal staying while Stop is pressed again, and says "<name>: <why>".
   * @param {string} itemId
   * @returns {Promise<boolean>} whether it stopped
   */
  async function stopItem(itemId) {
    const id = String(itemId || "");
    const item = source.value.find((entry) => String(entry.id) === id);
    if (!item || item.status === "stopping" || pending.value[id] || id in stopped.value) return false;
    const name = names.value.get(id) || labelOf(item);
    pending.value = { ...pending.value, [id]: true };
    let refusal = "";
    try {
      const result = await stop(id);
      if (result?.ok === false || result?.stopped === false) {
        refusal = String(result?.message || "").trim() || STOP_REFUSED;
      }
    } catch (error) {
      refusal = String(error?.message || "").trim() || STOP_REFUSED;
    } finally {
      const { [id]: _settled, ...stillPending } = pending.value;
      pending.value = stillPending;
    }
    // The item went while its stop was on its way: a stop that worked is said done.
    if (!source.value.some((entry) => String(entry.id) === id)) {
      if (!refusal) announce(`Stopped ${name}.`);
      return !refusal;
    }
    if (refusal) {
      refusals.value = { ...refusals.value, [id]: refusal };
      announce(`${name}: ${refusal}`);
      return false;
    }
    const { [id]: _cleared, ...otherRefusals } = refusals.value;
    refusals.value = otherRefusals;
    stopped.value = { ...stopped.value, [id]: name };
    announce(`Stopping ${name}.`);
    watchStopTakesEffect(id);
    return true;
  }

  return reactive({
    visible,
    rows,
    unknown: unknownShown,
    unknownText: "This AI doesn't list its background tasks.",
    count: running,
    // The icon's accessible name; aria-expanded carries whether its panel is open.
    buttonLabel: computed(() => running.value === null ? "Background tasks" : `Background tasks, ${running.value} running`),
    heading: computed(() => running.value === null ? "Background tasks" : `Background tasks · ${running.value}`),
    open,
    announcement,
    toggleOpen() {
      open.value = !open.value && visible.value;
    },
    close() {
      open.value = false;
    },
    /** A row's label tooltip opened (with what closes it) or closed (null). @param {string} id @param {(() => void) | null} closeIt */
    labelTooltip(id, closeIt) {
      if (closeIt) openTooltips.set(String(id), closeIt);
      else openTooltips.delete(String(id));
    },
    /** Closes every open label tooltip: whether there was one, which Escape then closes instead of the panel. */
    closeTooltips() {
      if (!openTooltips.size) return false;
      for (const closeIt of [...openTooltips.values()]) closeIt();
      openTooltips.clear();
      return true;
    },
    stopItem
  });
}

/**
 * How many whole minutes the turn's background tasks have all been quiet, for the working line's "quiet for M min":
 * the turn carries its `quietWait` only once the server's watchdog finds the wait quiet. A clock ticks every 30 s only
 * while it does, and stops with the caller's scope.
 * @param {() => { quietWait?: { since?: string } } | null | undefined} turn
 */
function useVibe64QuietWaitMinutes(turn) {
  const now = ref(Date.now());
  let ticker = 0;
  watch(() => toValue(turn)?.quietWait?.since || "", (since) => {
    clearInterval(ticker);
    ticker = 0;
    if (!since) return;
    now.value = Date.now();
    ticker = setInterval(() => { now.value = Date.now(); }, 30_000);
  }, { immediate: true });
  if (getCurrentScope()) onScopeDispose(() => clearInterval(ticker));
  return computed(() => quietWaitMinutes(toValue(turn)?.quietWait, now.value));
}

/** @typedef {ReturnType<typeof useVibe64BackgroundItems>} Vibe64BackgroundItemsState */

export {
  ALL_FINISHED,
  ANNOUNCE_CLEAR_MS,
  ANNOUNCE_GAP_MS,
  STOP_UNCONFIRMED,
  STOP_UNCONFIRMED_MS,
  backgroundItemClock,
  backgroundItemSpokenTime,
  backgroundItemsOnWorkingLine,
  backgroundTaskCount,
  useVibe64BackgroundItems,
  useVibe64QuietWaitMinutes
};
