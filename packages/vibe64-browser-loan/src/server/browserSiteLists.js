// The lender's site lists for a lent browser: an allow list and a block list, set in their settings, and whether the
// browser asks the person before the AI's first action on each new site (askBeforeNewSites, on unless they switch it
// off). The block list always wins; a non-empty allow list limits the AI to those sites; with asking off, the lists
// alone decide, and the browser's confirmations (passwords, payments, downloads, authorization pages) still ask. The
// lent browser (the Vibe64 extension) enforces them: it receives them when it pairs (the relay's ready) and again
// whenever they change (onChange).
//
// An entry is a host, optionally starting "*." for a domain and every subdomain of it: no scheme, path or port. The
// lists are one file in the editor's private state, which no session, agent or Preview can see or write. Only the
// person the host's lender policy admits reads or changes them (lenderPolicy.js); anyone else's read says only that
// they cannot lend (canLend: false), so their settings show why there is nothing to set.
import { readFile } from "node:fs/promises";

import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { privateStatePath } from "@local/vibe64-core/server/privateStores";

import { admitLender } from "./lenderPolicy.js";

const MAX_SITES = 200;
const HOST_LABEL = /^[a-z0-9-]{1,63}$/;
const MAX_HOST_LENGTH = 253;

function isHost(entry) {
  const host = entry.startsWith("*.") ? entry.slice(2) : entry;
  return host.length > 0 && host.length <= MAX_HOST_LENGTH && host.split(".").every((label) => HOST_LABEL.test(label));
}

/** One list, trimmed, lowercased and without repeats; an entry that is not a host is refused by name. */
function normalizeList(list, name) {
  if (!Array.isArray(list)) {
    throw new AppError(400, `The ${name} list must be a list of sites.`, { code: "vibe64_browser_site_lists_invalid", details: { list: name } });
  }
  const sites = [];
  for (const raw of list) {
    const entry = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (!isHost(entry)) {
      const shown = typeof raw === "string" ? raw : String(raw);
      const message = `"${shown}" in the ${name} list is not a site: write a host such as example.com or *.example.com, without https://, a path or a port.`;
      throw new AppError(400, message, { code: "vibe64_browser_site_invalid", details: { list: name, entry: shown } });
    }
    if (!sites.includes(entry)) sites.push(entry);
  }
  if (sites.length > MAX_SITES) {
    const message = `The ${name} list holds at most ${MAX_SITES} sites.`;
    throw new AppError(400, message, { code: "vibe64_browser_site_lists_too_long", details: { list: name } });
  }
  return sites;
}

/** Whether to ask before each new site: a write says it, as it gives both lists, so a write never changes it unasked. */
function normalizeAsking(askBeforeNewSites) {
  if (typeof askBeforeNewSites !== "boolean") {
    throw new AppError(400, "Asking before each new site is either on or off.", { code: "vibe64_browser_site_lists_invalid" });
  }
  return askBeforeNewSites;
}

// The person is told what to do. The file and the parse error go in the cause, which the logs keep and a response
// never carries (a response carries the details).
function unreadable(file, reason) {
  return new AppError(500, "Your saved site lists can't be read. Start again with empty lists to replace them.", {
    code: "vibe64_browser_site_lists_unreadable",
    cause: new Error(`${file}: ${reason}`)
  });
}

/**
 * @param {object} dependencies
 * @param {string} dependencies.systemRoot the editor's state root
 * @param {import("./lenderPolicy.js").BrowserLenderPolicy} dependencies.lenderPolicy who may see and change the lists
 * @param {(lists: { allow: string[], block: string[], askBeforeNewSites: boolean }) => void} dependencies.onChange
 *   after each write; the wiring hands the lists to the relay (sendSiteLists)
 */
function createBrowserSiteLists({ systemRoot, lenderPolicy, onChange }) {
  const listsFile = privateStatePath(systemRoot, "browser-loan", "site-lists.json");

  /**
   * The lists in force, for the relay; none saved is two empty lists with asking on, and an unreadable file is an
   * error. A file saved before asking could be switched off asks.
   */
  async function current() {
    let text;
    try {
      text = await readFile(listsFile, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { allow: [], block: [], askBeforeNewSites: true };
      throw unreadable(listsFile, error?.message || String(error));
    }
    let saved;
    try {
      saved = JSON.parse(text);
    } catch (error) {
      throw unreadable(listsFile, error.message);
    }
    const valid = (list) => Array.isArray(list) && list.every((entry) => typeof entry === "string");
    if (!saved || !valid(saved.allow) || !valid(saved.block)) throw unreadable(listsFile, "it does not hold an allow and a block list.");
    const asking = saved.askBeforeNewSites ?? true;
    if (typeof asking !== "boolean") throw unreadable(listsFile, "whether to ask before each new site is not on or off.");
    return { allow: [...saved.allow], block: [...saved.block], askBeforeNewSites: asking };
  }

  /** The lists, with canLend: true, for the person the policy admits; anyone else gets only canLend: false. */
  async function read({ vibe64User } = {}, context = {}) {
    try {
      await admitLender(lenderPolicy, "site-lists", vibe64User, context);
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) return { canLend: false };
      throw error;
    }
    return { ...(await current()), canLend: true };
  }

  async function write({ allow, block, askBeforeNewSites, vibe64User } = {}, context = {}) {
    await admitLender(lenderPolicy, "site-lists", vibe64User, context);
    const lists = {
      allow: normalizeList(allow, "allow"),
      block: normalizeList(block, "block"),
      askBeforeNewSites: normalizeAsking(askBeforeNewSites)
    };
    await writeFileAtomic(listsFile, `${JSON.stringify(lists)}\n`, { fileMode: 0o600, directoryMode: 0o700 });
    onChange({ ...lists, allow: [...lists.allow], block: [...lists.block] });
    return lists;
  }

  return Object.freeze({
    current,
    read,
    write
  });
}

export { createBrowserSiteLists };
