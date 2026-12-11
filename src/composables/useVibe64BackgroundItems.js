import { computed, onScopeDispose, reactive, ref, toValue, watch } from "vue";

// More than this many items collapse behind a Show tasks expander, so the working line stays calm.
const BACKGROUND_ITEMS_SHOWN = 3;
// A refused stop that gave no reason says what the chat's other refused Stops say.
const STOP_REFUSED = "It did not stop. Try Stop again.";
// A stop the AI accepted but that never took effect: after this long with the item still listed (and not stopping),
// its Stop comes back with this sentence.
const STOP_UNCONFIRMED_MS = 15_000;
const STOP_UNCONFIRMED = "The AI didn't stop it. Try again or stop the whole turn.";
// How long the live region stays empty before a sentence, and holds a sentence before the next: real time, so a
// screen reader sees the change (a Vue tick stays inside one browser task, where a repeat is never noticed).
const ANNOUNCE_GAP_MS = 150;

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
 * (Claude's "local_bash", Codex's "command", and anything else). The fallback label is lower case, since it is read
 * inside names ("Stop background command").
 * @param {string} kind
 */
function backgroundItemKind(kind) {
  return /agent/iu.test(String(kind || ""))
    ? { icon: "$smartToy", kindName: "Helper", fallbackLabel: "background helper" }
    : { icon: "$terminal", kindName: "Command", fallbackLabel: "background command" };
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
 * The background items the Main chat's turn waits on (public #64), as its working line lists them: what each is, how
 * long it has run, and its own Stop, with the stop's result for a polite live region. The turn reports
 * `backgroundItems: [{ id, kind, label, startedAt, status }]`, or `null` with `backgroundItemsUnknown` for an engine
 * that can't list them.
 *
 * One interval ticks every item's time each second, only while items show, and stops with the caller's scope.
 * @param {{
 *   active: () => boolean,
 *   items: () => Array<{ id: string, kind?: string, label?: string, startedAt?: string, status?: string }> | null | undefined,
 *   unknown: () => boolean,
 *   stop: (itemId: string) => Promise<{ ok?: boolean, stopped?: boolean, message?: string }>
 * }} options `active`: the working line says the turn waits on background work; `stop`: the session's stop of one
 *   item, resolving its result or rejecting with an Error whose message is a plain sentence.
 */
function useVibe64BackgroundItems({ active, items, unknown, stop }) {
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
  const expanded = ref(false);
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const unconfirmed = new Map();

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
  onScopeDispose(() => {
    stopTicking();
    clearTimeout(gap);
    for (const timer of unconfirmed.values()) clearTimeout(timer);
    unconfirmed.clear();
  });

  // What the live region says, one sentence after another: each after the region has been empty for
  // ANNOUNCE_GAP_MS, and held that long before the next, so a sentence said again (two items refused alike, or one
  // refused twice) is announced again, and none replaces another unheard.
  let saying = Promise.resolve();
  const wait = () => new Promise((resolve) => { gap = setTimeout(resolve, ANNOUNCE_GAP_MS); });
  /** @param {string} text */
  function announce(text) {
    saying = saying.then(async () => {
      announcement.value = "";
      await wait();
      announcement.value = text;
      await wait();
    });
  }

  // An item that has gone takes its stop's state with it; one this page stopped is said stopped as it goes.
  watch(() => source.value.map((item) => String(item.id)), (ids, oldIds = []) => {
    const present = new Set(ids);
    // Said in the list's order.
    const gone = oldIds.filter((id) => !present.has(id) && id in stopped.value).map((id) => `Stopped ${stopped.value[id]}.`);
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
    if (gone.length) announce(gone.join(" "));
  });

  // The list collapses when it first appears with more than three; a fourth arriving while it shows keeps it open.
  watch([listing, () => source.value.length], ([shown, total], [wasShown, wasTotal]) => {
    if (shown && !wasShown) expanded.value = false;
    else if (shown && wasTotal <= BACKGROUND_ITEMS_SHOWN && total > BACKGROUND_ITEMS_SHOWN) expanded.value = true;
  });

  function labelOf(item) {
    return String(item.label || "").trim() || backgroundItemKind(item.kind).fallbackLabel;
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
  const collapsible = computed(() => rows.value.length > BACKGROUND_ITEMS_SHOWN);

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
   * Stops one item. Its Stop says Stopping… until the stop settles; a stop that worked keeps it stopping until the
   * item goes (said "Stopping <name>…", then "Stopped <name>." as it goes), and a refused one shows why under it,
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
    watchStopTakesEffect(id);
    announce(`Stopping ${name}…`);
    return true;
  }

  return reactive({
    visible: computed(() => listing.value || unknownShown.value),
    rows,
    unknown: unknownShown,
    unknownText: "This AI doesn't say what it's running.",
    collapsible,
    // The expander's words; aria-expanded carries its state.
    expanderLabel: computed(() => expanded.value ? "Hide tasks" : "Show tasks"),
    // Up to three items always show; more show once the person opens them.
    listShown: computed(() => !collapsible.value || expanded.value),
    expanded,
    announcement,
    toggle() {
      expanded.value = !expanded.value;
    },
    stopItem
  });
}

/** @typedef {ReturnType<typeof useVibe64BackgroundItems>} Vibe64BackgroundItemsState */

export {
  ANNOUNCE_GAP_MS,
  BACKGROUND_ITEMS_SHOWN,
  STOP_UNCONFIRMED,
  STOP_UNCONFIRMED_MS,
  backgroundItemClock,
  backgroundItemSpokenTime,
  backgroundItemsOnWorkingLine,
  useVibe64BackgroundItems
};
