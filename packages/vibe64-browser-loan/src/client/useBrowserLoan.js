import { computed, getCurrentScope, onScopeDispose, reactive, ref, toValue, watch } from "vue";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import { vibe64ApiError } from "/src/lib/vibe64ApiResponses.js";

import { BROWSER_EXTENSION_DOWNLOAD_PATH, BROWSER_EXTENSION_STORE_URL, BROWSER_LOAN_CHANGED_EVENT } from "../shared/browserExtension.js";
import { clockTime } from "./clockTime.js";

// How long Lend waits for an installed extension to answer before showing the code to paste. The extension answers
// `pair` at once ({ ok: true, pending: true }) and asks the person in its own window; a busy browser can still be slow.
const PAIR_ANSWER_MS = 20_000;
// While a session's loan could not be read, it is read again this often.
const RETRY_MS = 30_000;
const CONFIRMATION_REQUIRED = "vibe64_browser_confirmation_required";
// The server's refusal to read a saved site lists file that is corrupt: the person can start again with empty lists.
const SITE_LISTS_UNREADABLE = "vibe64_browser_site_lists_unreadable";
// The extension's refusals of a pairing (background.js), as the dialog says them.
const PAIR_REFUSALS = Object.freeze({
  "already-lent": "This browser is already lent to another session. Stop that loan first, then lend it here.",
  declined: "You declined the pairing in your browser.",
  "refused-host": "The Vibe64 extension pairs only with an editor's own page, at that editor's own address."
});

// The loan's routes are the editor's, not a project's (a session's loan names its project in the path): the page's
// HTTP client leaves them unscoped on a project page (studioUrls.js isGlobalApiPathname).
async function loanRequest(pathname, options = {}) {
  const response = await getHttpWebClient().request(`/api/vibe64${pathname}`, options);
  if (response?.ok === false) throw vibe64ApiError(response, "The browser loan did not answer.");
  return response;
}

/**
 * The page's chrome.runtime, which Chrome gives a page only when an installed extension lists the page's site as one
 * it talks to (the Vibe64 extension's externally_connectable); null in any other browser.
 */
function chromeRuntime() {
  // readable-check: allow platform-probe - platform object: chrome.runtime exists only in Chrome with an extension that talks to this site
  const runtime = globalThis.chrome?.runtime;
  // readable-check: allow method-probe - platform object: a page's chrome.runtime has sendMessage only for an extension that answers it
  return runtime && typeof runtime.sendMessage === "function" ? runtime : null;
}

/** The extension's answer to one message, or null when it is not installed or does not answer in time. */
function askExtension(runtime, extensionId, message) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), PAIR_ANSWER_MS);
    try {
      runtime.sendMessage(extensionId, message, (answer) => {
        clearTimeout(timer);
        // Reading lastError is what tells Chrome the page saw it: no extension with this ID.
        resolve(runtime.lastError ? null : answer || null);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

/** The extension's refusal of a pairing as a sentence. */
function pairRefusal(code) {
  return Object.hasOwn(PAIR_REFUSALS, code) ? PAIR_REFUSALS[code] : `The Vibe64 extension said: ${code || "no"}.`;
}

/**
 * Hands the lent loan's code to the lender's own Vibe64 extension, trying each of its IDs: asking the person in the
 * browser (`pending`, then the loan's `connected` says it paired), paired, or why not, or nothing answered (then the
 * page shows the code to paste into the extension's popup).
 * @param {{ code: string, socketUrl: string, extensionIds: string[] }} pairing
 * @returns {Promise<{ paired: boolean, pending: boolean, error: string }>}
 */
async function pairWithExtension({ code, socketUrl, extensionIds }) {
  const runtime = chromeRuntime();
  if (!runtime) return { paired: false, pending: false, error: "" };
  for (const extensionId of extensionIds) {
    const answer = await askExtension(runtime, extensionId, { type: "pair", socketUrl, code });
    if (answer?.ok === true) return { paired: answer.pending !== true, pending: answer.pending === true, error: "" };
    if (answer) return { paired: false, pending: false, error: pairRefusal(String(answer.error || "")) };
  }
  return { paired: false, pending: false, error: "" };
}

/**
 * One session's lent browser (the server's browserLoan.js): whether a browser is lent to it, until when (or until its
 * lender stops it), by whom, whether the extension is connected and the newest command, read again whenever the loan
 * changes (its realtime event); for the person the server lets lend (`canLend`), the loan lengths it offers
 * (`durations`), Lend and Stop, the fresh sign-in Lend may ask for, and the pairing with the extension. The Lend
 * dialog's state is here, so the banner can open it again on the code to paste (pasteCode).
 * @param {{ projectSlug: import("vue").MaybeRef<string>, sessionId: import("vue").MaybeRef<string> }} target
 */
function useBrowserLoan({ projectSlug, sessionId }) {
  const status = ref(null);
  const loadError = ref("");
  const actionError = ref("");
  const busy = ref("");
  const loading = ref(false);
  // Lend's refusal for a sign-in too old for the host: where the person confirms it's them.
  const confirmation = ref(null);
  // After Lend: the code and address, with whether the extension took them; shown to paste when it did not answer.
  const pairing = ref(null);
  // Whether the Lend dialog is open: the switch opens it, and the banner opens it again on the code.
  const dialogOpen = ref(false);
  let generation = 0;
  const loan = computed(() => (status.value?.active === true ? status.value : null));
  // The server says whether this person may lend here: the client holds no rule of its own.
  const canLend = computed(() => status.value?.canLend === true);
  // Empty for a loan that lasts until its lender stops it.
  const endsAt = computed(() => clockTime(loan.value?.endsAt));
  const target = () => ({ slug: String(toValue(projectSlug) || ""), session: String(toValue(sessionId) || "") });
  const enabled = computed(() => Boolean(target().slug && target().session));

  // A read that failed is tried again every 30 seconds until one succeeds, so the banner never stays unsure.
  let retry = null;
  const stopRetrying = () => {
    clearInterval(retry);
    retry = null;
  };

  async function load() {
    const { slug, session } = target();
    const asked = ++generation;
    if (!slug || !session) {
      // No session shown: nothing to check, and a read still out is dropped.
      status.value = null;
      loadError.value = "";
      loading.value = false;
      stopRetrying();
      return;
    }
    loading.value = true;
    try {
      const answer = await loanRequest(`/projects/${encodeURIComponent(slug)}/browser-loan?sessionId=${encodeURIComponent(session)}`, { method: "GET" });
      if (asked !== generation) return;
      status.value = answer;
      loadError.value = "";
      if (!answer.active) pairing.value = null;
    } catch (error) {
      if (asked === generation) loadError.value = error.message;
    } finally {
      if (asked === generation) loading.value = false;
    }
  }

  async function act(name, work) {
    if (busy.value) return;
    busy.value = name;
    actionError.value = "";
    try {
      await work();
      await load();
    } catch (error) {
      if (error.code === CONFIRMATION_REQUIRED) confirmation.value = { message: error.message, url: String(error.details?.signInUrl || "") };
      else actionError.value = error.message;
    } finally {
      busy.value = "";
    }
  }

  /** @param {number | "until-stopped"} minutes one of the status's durations */
  function lend(minutes) {
    const { slug, session } = target();
    return act("lend", async () => {
      const answer = await loanRequest(`/projects/${encodeURIComponent(slug)}/browser-loan`, {
        method: "POST",
        body: { sessionId: session, minutes }
      });
      confirmation.value = null;
      const offered = { code: answer.pairingCode, socketUrl: answer.socketUrl, extensionIds: answer.extensionIds || [] };
      pairing.value = { ...offered, pairing: true, paired: false, pending: false, error: "" };
      const extension = await pairWithExtension(offered);
      pairing.value = { ...offered, pairing: false, ...extension };
    });
  }

  function stop() {
    const { slug, session } = target();
    return act("stop", () => loanRequest(`/projects/${encodeURIComponent(slug)}/browser-loan/stop`, {
      method: "POST",
      body: { sessionId: session }
    }));
  }

  function clearError() {
    actionError.value = "";
    confirmation.value = null;
  }

  function setDialogOpen(value) {
    dialogOpen.value = value === true;
  }

  /** The address and code this page got from Lend, to paste into the extension's popup: the dialog opens on them. */
  function pasteCode() {
    if (!pairing.value?.code) return;
    pairing.value = { ...pairing.value, pairing: false, paired: false, pending: false, error: "", chosen: true };
    dialogOpen.value = true;
  }

  useRealtimeEvent({
    event: BROWSER_LOAN_CHANGED_EVENT,
    enabled,
    onEvent: ({ payload = {} } = {}) => {
      const { slug, session } = target();
      if (payload.projectSlug === slug && payload.sessionId === session) void load();
    }
  });
  // A change missed while disconnected: read again once connected.
  useRealtimeEvent({ event: "connect", enabled, onEvent: () => void load() });

  watch(loadError, (failed) => {
    stopRetrying();
    if (failed) retry = setInterval(() => void load(), RETRY_MS);
  });
  if (getCurrentScope()) onScopeDispose(stopRetrying);

  watch(() => `${target().slug}\0${target().session}`, async () => {
    status.value = null;
    pairing.value = null;
    dialogOpen.value = false;
    clearError();
    await load();
  }, { immediate: true });

  return {
    actionError, busy, canLend, clearError, confirmation, dialogOpen, endsAt, lend, load, loadError, loading, loan, pairing,
    pasteCode, setDialogOpen, status, stop
  };
}

/** @typedef {ReturnType<typeof useBrowserLoan>} BrowserLoan */

/** Splits a textarea's sites, one per line or separated by commas or spaces. */
function siteLines(text) {
  return String(text || "").split(/[\s,]+/u).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * Your browser, in the person's settings: where the extension comes from, the sites the AI may and may not use in the
 * lent browser (with a refused entry's sentence beside its own list), whether the extension asks before each new site,
 * and where the browser is lent. The site lists' read says whether this person may lend (`canLend`); only then does it
 * read the loan, again after its own Stop, and both again when the realtime connection comes back. It also reads the
 * loan on the loan's change event, which the editor sends only to the lent session's viewers: elsewhere the card shows
 * the loan as last read.
 */
function useBrowserExtension() {
  const storeUrl = BROWSER_EXTENSION_STORE_URL;
  const downloadUrl = BROWSER_EXTENSION_DOWNLOAD_PATH;
  const allowText = ref("");
  const blockText = ref("");
  const askBeforeNewSites = ref(true);
  const canLend = ref(false);
  const loading = ref(true);
  const loadError = ref("");
  // Whether the saved lists could not be read at all, so the person may start again with empty ones.
  const listsUnreadable = ref(false);
  // The settings as last read or saved: a read again leaves them alone once the person has edited them.
  const readSettings = reactive({ allow: "", block: "", ask: true });
  const saving = ref(false);
  // Saved. holds only while the lists on the screen are the ones saved.
  const savedNow = ref(false);
  const saved = computed(() => savedNow.value && !edited());
  // A refusal of one list's entry, shown under that list; any other under the Save button.
  const listErrors = ref({ allow: "", block: "" });
  const saveError = ref("");
  const loan = ref(null);
  const loanError = ref("");
  const stopping = ref(false);
  // Each read of the loan is numbered: only the newest one's answer is shown, whatever order they come back in.
  let loanReads = 0;
  // Whether the settings' form shows: once read, a read again that fails leaves it, and the person's edits, alone.
  let settingsShown = false;

  async function readLoan() {
    const asked = ++loanReads;
    try {
      const answer = await loanRequest("/browser-loan", { method: "GET" });
      if (asked !== loanReads) return;
      loan.value = answer;
      loanError.value = "";
    } catch (error) {
      if (asked === loanReads) loanError.value = error.message;
    }
  }

  function showSettings(lists) {
    readSettings.allow = allowText.value = (lists.allow || []).join("\n");
    readSettings.block = blockText.value = (lists.block || []).join("\n");
    readSettings.ask = askBeforeNewSites.value = lists.askBeforeNewSites !== false;
  }

  function edited() {
    return allowText.value !== readSettings.allow || blockText.value !== readSettings.block ||
      askBeforeNewSites.value !== readSettings.ask;
  }

  async function readLists() {
    try {
      const lists = await loanRequest("/browser-loan/site-lists", { method: "GET" });
      // Edits the person has not saved stay, made before this read or while it was out.
      if (!(settingsShown && edited())) showSettings(lists);
      canLend.value = lists.canLend === true;
      settingsShown = true;
      loadError.value = "";
      listsUnreadable.value = false;
    } catch (error) {
      if (!settingsShown) {
        loadError.value = error.message;
        listsUnreadable.value = error.code === SITE_LISTS_UNREADABLE;
      }
    }
  }

  /** After a corrupt lists file: the form opens with empty lists, and Save replaces the file. Only its lender gets here. */
  async function startAgain() {
    showSettings({});
    canLend.value = true;
    settingsShown = true;
    loadError.value = "";
    listsUnreadable.value = false;
    await readLoan();
  }

  /** The first read, and Try again: the settings' form shows only once they are read. */
  async function load() {
    loading.value = true;
    try {
      await readLists();
    } finally {
      loading.value = false;
    }
    if (canLend.value) await readLoan();
  }

  async function save() {
    if (saving.value) return;
    saving.value = true;
    savedNow.value = false;
    listErrors.value = { allow: "", block: "" };
    saveError.value = "";
    try {
      const lists = await loanRequest("/browser-loan/site-lists", {
        method: "PUT",
        body: { allow: siteLines(allowText.value), block: siteLines(blockText.value), askBeforeNewSites: askBeforeNewSites.value }
      });
      showSettings(lists);
      savedNow.value = true;
    } catch (error) {
      const list = error.details?.list;
      if (list === "allow" || list === "block") listErrors.value = { ...listErrors.value, [list]: error.message };
      else saveError.value = error.message;
    } finally {
      saving.value = false;
    }
  }

  async function stopLoan() {
    const current = loan.value;
    if (stopping.value || !current?.active) return;
    stopping.value = true;
    try {
      await loanRequest(`/projects/${encodeURIComponent(current.projectSlug)}/browser-loan/stop`, {
        method: "POST",
        body: { sessionId: current.sessionId }
      });
    } catch (error) {
      loanError.value = error.message;
    } finally {
      stopping.value = false;
    }
    await readLoan();
  }

  useRealtimeEvent({ event: BROWSER_LOAN_CHANGED_EVENT, enabled: canLend, onEvent: () => void readLoan() });
  // A change missed while disconnected: read both again once connected.
  useRealtimeEvent({ event: "connect", enabled: canLend, onEvent: () => void Promise.all([readLists(), readLoan()]) });

  void load();
  return {
    allowText, askBeforeNewSites, blockText, canLend, downloadUrl, listErrors, listsUnreadable, load, loadError, loading, loan,
    loanError, readLoan, save, saveError, saved, saving, startAgain, stopLoan, stopping, storeUrl
  };
}

export { useBrowserExtension, useBrowserLoan };
