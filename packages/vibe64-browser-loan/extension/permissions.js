// Site permissions, as in Claude in Chrome: the AI's first action on a site asks the person, who allows that one
// action, always allows the site, or declines. A site is a URL's origin (scheme, host and port). The always-allowed
// sites stay in this browser profile's chrome.storage.local, kept per editor (the host the browser is lent to), so
// one editor never inherits another's, and are never sent anywhere. The lender's allow and block lists
// come over the loan's socket and are kept only in memory, and are checked again after the person answers. With them
// comes whether to ask before each new site (askBeforeNewSites): when the lender switched it off, the lists alone
// decide and no site prompt opens.
// Confirmations (confirm) ask again on any site, allowed or not, before a sensitive step or a pairing: their window
// offers only Allow or Decline. Every prompt declines itself after PROMPT_TIMEOUT_MS.
import { CONFIRM_ANSWERS, MESSAGE_TYPES, PROMPT_ANSWERS, PROMPT_TIMEOUT_MS } from "./protocol.js";

export const ALWAYS_ALLOWED_KEY = "alwaysAllowed";
const PROMPT_SIZE = Object.freeze({ width: 420, height: 300 });
// Windows closed before chrome.windows.create told the extension their id; a few are enough to cover that race.
const EARLY_CLOSES_KEPT = 20;

/**
 * A web address as a URL, or null when it is not http or https.
 * @param {unknown} value
 * @returns {URL | null}
 */
export function webUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function hostEntries(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry) => typeof entry === "string")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether an owner's list entry (a host, optionally starting "*.") covers an origin. "*.example.com" covers
 * example.com and every subdomain of it.
 * @param {string} entry
 * @param {string} origin
 * @returns {boolean}
 */
export function hostMatches(entry, origin) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  if (entry.startsWith("*.")) {
    const domain = entry.slice(2);
    return hostname === domain || hostname.endsWith(`.${domain}`);
  }
  return entry === hostname || entry === url.host.toLowerCase();
}

/**
 * @param {{ chrome: any, clock?: { setTimeout: Function, clearTimeout: Function },
 *   onAsking?: (message: { type: string, id: unknown }) => void }} options
 */
export function createPermissions({ chrome, clock = globalThis, onAsking = () => {} }) {
  const storage = chrome.storage.local;
  let lists = { allow: [], block: [], ask: true };
  // origin -> { promptId, answer: Promise<string> } for the one prompt each site may have open.
  const prompts = new Map();
  // promptId -> { resolve, windowId, answers, waiters: Set of command ids, timer }
  const open = new Map();
  const closedEarly = new Set();
  let nextPrompt = 1;
  // The always-allowed sites' read-modify-writes, one after another, so two answered at once both stay.
  let writing = Promise.resolve();

  // { [workspace host]: origins }, whatever the storage holds.
  async function alwaysAllowedSites() {
    const stored = (await storage.get(ALWAYS_ALLOWED_KEY))?.[ALWAYS_ALLOWED_KEY];
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
    const sites = {};
    for (const [workspace, origins] of Object.entries(stored)) {
      const kept = Array.isArray(origins) ? origins.filter((origin) => typeof origin === "string") : [];
      if (kept.length > 0) sites[workspace] = kept;
    }
    return sites;
  }

  async function alwaysAllowed(workspace) {
    return (await alwaysAllowedSites())[workspace] || [];
  }

  // Runs change(sites) on the stored sites after every earlier change, and stores what it returns.
  function changeAlwaysAllowed(change) {
    const changed = writing.then(async () => {
      const sites = change(await alwaysAllowedSites());
      if (sites) await storage.set({ [ALWAYS_ALLOWED_KEY]: sites });
    });
    writing = changed.catch(() => {});
    return changed;
  }

  function allowAlways(workspace, origin) {
    return changeAlwaysAllowed((sites) =>
      ((sites[workspace] || []).includes(origin) ? null : { ...sites, [workspace]: [...(sites[workspace] || []), origin] }));
  }

  async function removeAlwaysAllowed(workspace, origin) {
    await changeAlwaysAllowed((sites) => {
      const kept = (sites[workspace] || []).filter((site) => site !== origin);
      if (kept.length > 0) sites[workspace] = kept;
      else delete sites[workspace];
      return sites;
    });
    return alwaysAllowedSites();
  }

  // Asking stays on unless the lists say false.
  function setSiteLists({ allow, block, askBeforeNewSites } = {}) {
    lists = { allow: hostEntries(allow), block: hostEntries(block), ask: askBeforeNewSites !== false };
  }

  // The owner's refusal of a site, or "".
  function listRefusal(origin) {
    if (lists.block.some((entry) => hostMatches(entry, origin))) return "blocked-site";
    if (lists.allow.length > 0 && !lists.allow.some((entry) => hostMatches(entry, origin))) return "not-allowed-site";
    return "";
  }

  function pageUrl(query, { project, workspace }) {
    if (project) query.set("project", String(project));
    if (workspace) query.set("workspace", String(workspace));
    return chrome.runtime.getURL(`prompt.html?${query}`);
  }

  function promptUrl(promptId, details) {
    const query = new URLSearchParams({ id: String(promptId), site: details.origin, op: String(details.op || "") });
    if (details.op === "cdp" && details.method) query.set("method", String(details.method));
    return pageUrl(query, details);
  }

  function confirmUrl(promptId, details) {
    const query = new URLSearchParams({ id: String(promptId), confirm: String(details.kind), site: details.origin });
    if (details.file) query.set("file", String(details.file));
    return pageUrl(query, details);
  }

  function closeWindow(windowId) {
    if (windowId !== null && windowId !== undefined) chrome.windows.remove(windowId)?.catch?.(() => {});
  }

  function settle(promptId, answer) {
    const prompt = open.get(promptId);
    if (!prompt) return false;
    open.delete(promptId);
    clock.clearTimeout(prompt.timer);
    prompt.resolve(prompt.answers.includes(answer) ? answer : "decline");
    return true;
  }

  // Declines a prompt nobody answered and closes its window.
  function decline(promptId) {
    const prompt = open.get(promptId);
    if (!prompt) return;
    settle(promptId, "decline");
    closeWindow(prompt.windowId);
  }

  // Opens one prompt window for a command (or none, commandId undefined); its answer is one of answers, and anything
  // else declines.
  function openWindow(url, answers, commandId) {
    const promptId = String(nextPrompt++);
    const answer = new Promise((resolve) => {
      const timer = clock.setTimeout(() => decline(promptId), PROMPT_TIMEOUT_MS);
      open.set(promptId, { resolve, windowId: null, answers, waiters: new Set([commandId]), timer });
    });
    Promise.resolve()
      .then(() => chrome.windows.create({ type: "popup", url: url(promptId), ...PROMPT_SIZE }))
      .then((window) => {
        const prompt = open.get(promptId);
        if (!prompt) closeWindow(window?.id);
        else if (closedEarly.delete(window?.id)) settle(promptId, "decline");
        else prompt.windowId = window?.id ?? null;
      })
      .catch(() => settle(promptId, "decline"));
    return { promptId, answer };
  }

  function openPrompt(details) {
    const prompt = openWindow((promptId) => promptUrl(promptId, details), PROMPT_ANSWERS, details.commandId);
    prompts.set(details.origin, prompt);
    prompt.answer.finally(() => {
      if (prompts.get(details.origin) === prompt) prompts.delete(details.origin);
    });
    return prompt;
  }

  // Waits for the person, one prompt per site. A command that finds another command's prompt open waits for it: an
  // "always" or "decline" covers it too, a "once" covers only the command that asked, so it asks again after.
  async function ask(details) {
    onAsking({ type: MESSAGE_TYPES.asking, id: details.commandId });
    for (;;) {
      const waiting = prompts.get(details.origin);
      if (!waiting) break;
      open.get(waiting.promptId)?.waiters.add(details.commandId);
      const answer = await waiting.answer;
      if (answer === "always") return "allowed";
      if (answer === "decline") return "declined";
      if ((await alwaysAllowed(details.workspaceHost)).includes(details.origin)) return "allowed";
    }
    const answer = await openPrompt(details).answer;
    if (answer === "always") await allowAlways(details.workspaceHost, details.origin);
    return answer === "decline" ? "declined" : "allowed";
  }

  /**
   * "allowed", or the refusal's code: "blocked-site", "not-allowed-site" or "declined". workspaceHost keys the
   * always-allowed sites; project and workspace are what the prompt shows.
   * @param {{ origin: string, workspaceHost: string, op?: string, method?: string, project?: string,
   *   workspace?: string, commandId?: unknown }} details
   * @returns {Promise<string>}
   */
  async function checkSite(details) {
    const refusal = listRefusal(details.origin);
    if (refusal) return refusal;
    if (!lists.ask || (await alwaysAllowed(details.workspaceHost)).includes(details.origin)) return "allowed";
    const answer = await ask(details);
    // The owner's lists may have changed while the person was asked.
    return answer === "allowed" ? listRefusal(details.origin) || "allowed" : answer;
  }

  /**
   * Asks the person to confirm one step, even on an always-allowed site: "allowed" or "declined". Each confirmation
   * has its own window, never shared and never remembered. A command's confirmation tells the workspace it is asking;
   * a download's or a pairing's has no command waiting.
   * @param {{ kind: string, origin: string, file?: string, project?: string, workspace?: string, commandId?: unknown }} details
   * @returns {Promise<string>}
   */
  async function confirm(details) {
    if (details.commandId !== undefined) onAsking({ type: MESSAGE_TYPES.asking, id: details.commandId });
    const answer = await openWindow((promptId) => confirmUrl(promptId, details), CONFIRM_ANSWERS, details.commandId).answer;
    return answer === "allow" ? "allowed" : "declined";
  }

  // The prompt page posts its answer and closes itself.
  function onPromptAnswer({ promptId, answer } = {}) {
    return settle(String(promptId), answer);
  }

  // Closing the prompt's window without answering declines, even before the browser said the window opened.
  function onWindowRemoved(windowId) {
    let matched = false;
    for (const [promptId, prompt] of open) {
      if (prompt.windowId !== windowId) continue;
      matched = true;
      settle(promptId, "decline");
    }
    if (matched || open.size === 0) return;
    closedEarly.add(windowId);
    if (closedEarly.size > EARLY_CLOSES_KEPT) closedEarly.delete(closedEarly.values().next().value);
  }

  // A command the workspace gave up on stops waiting: a prompt no other command waits for declines and closes.
  function cancel(commandId) {
    for (const [promptId, prompt] of [...open]) {
      if (prompt.waiters.delete(commandId) && prompt.waiters.size === 0) decline(promptId);
    }
  }

  // A loan that ends declines every open prompt and closes its window.
  function declineAll() {
    for (const promptId of [...open.keys()]) decline(promptId);
  }

  return {
    checkSite,
    confirm,
    cancel,
    setSiteLists,
    onPromptAnswer,
    onWindowRemoved,
    declineAll,
    alwaysAllowedSites,
    removeAlwaysAllowed
  };
}
