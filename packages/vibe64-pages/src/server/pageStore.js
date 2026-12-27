// A project's pages in its Vibe64 state, never in the repository:
//
//   <project state>/pages/<page id>/page.json        title, who made it, its session, times, archived
//   <project state>/pages/<page id>/versions/<n>/    the files of version n: the last ten layout versions and the
//                                                    last five data-only ones are kept
//
// A version's folder is written beside the others and renamed into place,
// and page.json is replaced in one step after it, so a reader sees the
// previous version or the new one, never half of one. A version's files are never changed once written, so a data-only
// version links its unchanged files to the version before it and writes only its data.json.
import { randomBytes } from "node:crypto";
import { copyFile, link, lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { serializeByKey, writeJsonFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { vibe64Error } from "@local/vibe64-core/server/core";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";

import { isPageId } from "../shared/pageLinks.js";
import { PAGE_LIMITS } from "../shared/pageLimits.js";
import { refreshFolder } from "./pageRefreshRecords.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("./pageFiles.js").PageFile} PageFile */
/** @typedef {import("./types.js").PageAuthor} PageAuthor */
/** @typedef {import("./types.js").PageRecord} PageRecord */

const PAGE_CONTRACT = "vibe64.page.v1";
const PAGE_RECORD_FILE = "page.json";
const VERSIONS_DIR = "versions";
const PAGES_DIR = "pages";

function pageNotFound(pageId) {
  return vibe64Error(`No page ${pageId} exists in this project.`, "vibe64_pages_not_found", { status: 404, params: { pageId } });
}

/**
 * The folder holding a project's pages.
 * @param {string} projectRuntimeRoot
 */
function projectPagesRoot(projectRuntimeRoot) {
  const root = String(projectRuntimeRoot || "").trim();
  if (!path.isAbsolute(root)) {
    throw vibe64Error("Pages need this project's Vibe64 state folder.", "vibe64_pages_state_unavailable", { status: 409 });
  }
  return path.join(root, PAGES_DIR);
}

/**
 * The pages folder and slug of the project the current request runs in.
 * @returns {{ pagesRoot: string, slug: string }}
 */
function currentProjectPages() {
  const context = currentProjectRequestContext();
  return { pagesRoot: projectPagesRoot(context?.projectRuntimeRoot), slug: String(context?.slug || "").trim() };
}

function pageFolder(pagesRoot, pageId) {
  if (!isPageId(pageId)) throw pageNotFound(String(pageId || "").slice(0, 64));
  return path.join(pagesRoot, pageId);
}

/**
 * A readable page id for a title: its words, then six random hex digits.
 * @param {string} title
 */
function pageIdForTitle(title) {
  const words = title.normalize("NFKD").replace(/[̀-ͯ]/gu, "").toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40).replace(/-+$/u, "");
  return `${words || "page"}-${randomBytes(3).toString("hex")}`;
}

function author(value) {
  return { id: String(value?.id || "").slice(0, 200), name: String(value?.name || value?.id || "").slice(0, 200) };
}

/**
 * The stored record, or null when the folder holds no page (a creation that
 * never finished, or something else).
 * @param {string} folder
 * @param {string} pageId
 * @returns {Promise<PageRecord | null>}
 */
async function readPageRecord(folder, pageId) {
  let record;
  try {
    record = JSON.parse(await readFile(path.join(folder, PAGE_RECORD_FILE), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error instanceof SyntaxError) return null;
    throw error;
  }
  if (record?.contract !== PAGE_CONTRACT || record.id !== pageId || !Number.isInteger(record.version)) return null;
  return record;
}

// A filesystem that refuses a hard link gets a copy instead.
const LINK_REFUSED = new Set(["EPERM", "EMLINK", "ENOTSUP", "EOPNOTSUPP", "EXDEV"]);

/**
 * Writes a version's files into a new folder beside the kept versions and
 * renames it to its number. A file with a `source` (an earlier version's
 * unchanged file) is linked to it rather than written.
 * @param {string} folder
 * @param {number} number
 * @param {(PageFile | { path: string, source: string, bytes: number })[]} files
 */
async function writeVersion(folder, number, files) {
  const versions = path.join(folder, VERSIONS_DIR);
  await mkdir(versions, { recursive: true });
  const incoming = path.join(versions, `.incoming-${randomBytes(8).toString("hex")}`);
  try {
    for (const file of files) {
      const target = path.join(incoming, ...file.path.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      if (!("source" in file)) {
        await writeFile(target, file.content, { flag: "wx" });
      } else {
        await link(file.source, target).catch((error) => {
          if (!LINK_REFUSED.has(error?.code)) throw error;
          return copyFile(file.source, target);
        });
      }
    }
    // The caller holds the page, and its record names no version this number yet: a folder already there is one whose
    // write stopped before page.json named it, which would refuse this rename, and every later one, for good.
    await removeTree(path.join(versions, String(number)));
    await rename(incoming, path.join(versions, String(number)));
  } finally {
    await removeTree(incoming);
  }
}

function versionEntry({ number, title, files, by, sessionId, at, restoredFrom = 0, dataOnly = false }) {
  return {
    number,
    title,
    createdAt: at,
    createdBy: by,
    sessionId,
    files: files.length,
    bytes: files.reduce((total, file) => total + ("source" in file ? file.bytes : file.content.length), 0),
    ...(restoredFrom ? { restoredFrom } : {}),
    ...(dataOnly ? { dataOnly: true } : {})
  };
}

/**
 * Every file of a kept version, by its path and size, without its content.
 * @param {string} versionFolder
 * @returns {Promise<{ path: string, source: string, bytes: number }[]>}
 */
async function listVersionFiles(versionFolder) {
  const files = [];
  async function walk(folder, prefix) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const source = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(source, relative);
      else if (entry.isFile()) files.push({ path: relative, source, bytes: (await lstat(source)).size });
    }
  }
  await walk(versionFolder, "");
  return files;
}

/**
 * Every file of a kept version, as it was published.
 * @param {string} versionFolder
 * @returns {Promise<PageFile[]>}
 */
async function readVersionFiles(versionFolder) {
  const files = [];
  async function walk(folder, prefix) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), relative);
      else if (entry.isFile()) files.push({ path: relative, content: await readFile(path.join(folder, entry.name)) });
    }
  }
  await walk(versionFolder, "");
  return files;
}

/**
 * The store of every project's pages; each operation names the project's
 * pages folder (projectPagesRoot), and one page changes one step at a time.
 * @param {object} [options]
 * @param {() => string} [options.now]
 */
function createPageStore({ now = () => new Date().toISOString() } = {}) {
  const pending = new Map();
  const exclusive = (folder, operation) => serializeByKey(pending, folder, operation);

  /**
   * @param {string} pagesRoot
   * @returns {Promise<PageRecord[]>} newest update first
   */
  async function list(pagesRoot) {
    let entries;
    try {
      entries = await readdir(pagesRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    const records = await Promise.all(entries
      .filter((entry) => entry.isDirectory() && isPageId(entry.name))
      .map((entry) => readPageRecord(path.join(pagesRoot, entry.name), entry.name)));
    return records.filter(Boolean).sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  }

  /**
   * @param {string} pagesRoot
   * @param {string} pageId
   */
  async function read(pagesRoot, pageId) {
    const record = await readPageRecord(pageFolder(pagesRoot, pageId), pageId);
    if (!record) throw pageNotFound(pageId);
    return record;
  }

  /**
   * A new page holding version 1.
   * @param {string} pagesRoot
   * @param {{ title: string, files: PageFile[], by: PageAuthor, sessionId: string }} input
   */
  async function create(pagesRoot, { title, files, by, sessionId }) {
    await mkdir(pagesRoot, { recursive: true });
    let pageId = "";
    let folder = "";
    for (let attempt = 0; !folder; attempt += 1) {
      pageId = pageIdForTitle(title);
      try {
        await mkdir(path.join(pagesRoot, pageId));
        folder = path.join(pagesRoot, pageId);
      } catch (error) {
        if (error?.code !== "EEXIST" || attempt === 4) throw error;
      }
    }
    return exclusive(folder, async () => {
      const at = now();
      const maker = author(by);
      await writeVersion(folder, 1, files);
      const record = {
        contract: PAGE_CONTRACT,
        id: pageId,
        title,
        createdBy: maker,
        sessionId,
        createdAt: at,
        updatedAt: at,
        updatedBy: maker,
        archived: false,
        archivedAt: null,
        version: 1,
        versions: [versionEntry({ number: 1, title, files, by: maker, sessionId, at })]
      };
      await writeJsonFileAtomic(path.join(folder, PAGE_RECORD_FILE), record);
      return record;
    });
  }

  /**
   * Appends a version to a current page, keeping its last ten layout versions and its last five data-only ones
   * (PAGE_LIMITS); the caller holds the page.
   * @param {string} folder
   * @param {PageRecord} current
   * @param {{ title?: string, files: (PageFile | { path: string, source: string, bytes: number })[], by: PageAuthor,
   *   sessionId: string, restoredFrom?: number, dataOnly?: boolean }} input
   */
  async function appendVersion(folder, current, { title, files, by, sessionId, restoredFrom = 0, dataOnly = false }) {
    if (current.archived) {
      throw vibe64Error(
        `Page ${current.id} is archived. Restore it from the Pages list before changing it.`,
        "vibe64_pages_archived",
        { status: 409, params: { pageId: current.id } }
      );
    }
    const at = now();
    const maker = author(by);
    const number = current.version + 1;
    await writeVersion(folder, number, files);
    const versionTitle = title || current.title;
    const added = versionEntry({ number, title: versionTitle, files, by: maker, sessionId, at, restoredFrom, dataOnly });
    const every = [...current.versions, added];
    const keep = new Set([
      ...every.filter((version) => !version.dataOnly).slice(-PAGE_LIMITS.versionsKept),
      ...every.filter((version) => version.dataOnly).slice(-PAGE_LIMITS.dataVersionsKept)
    ]);
    const versions = every.filter((version) => keep.has(version));
    const record = { ...current, title: versionTitle, updatedAt: at, updatedBy: maker, version: number, versions };
    await writeJsonFileAtomic(path.join(folder, PAGE_RECORD_FILE), record);
    const kept = new Set(versions.map((version) => String(version.number)));
    const stored = await readdir(path.join(folder, VERSIONS_DIR));
    await Promise.all(stored
      .filter((name) => /^\d+$/u.test(name) && !kept.has(name))
      .map((name) => removeTree(path.join(folder, VERSIONS_DIR, name))));
    return record;
  }

  /**
   * A new version of a current page.
   * @param {string} pagesRoot
   * @param {string} pageId
   * @param {{ title?: string, files: PageFile[], by: PageAuthor, sessionId: string }} input
   */
  async function addVersion(pagesRoot, pageId, input) {
    const folder = pageFolder(pagesRoot, pageId);
    return exclusive(folder, async () => appendVersion(folder, await read(pagesRoot, pageId), input));
  }

  /**
   * A new data-only version of a current page that keeps every file of the current one but its
   * data.json, which `data` replaces: a refresh changes the numbers, never the layout. The kept
   * files are linked to the current version's, so only data.json is written.
   * @param {string} pagesRoot
   * @param {string} pageId
   * @param {{ data: Buffer, by: PageAuthor, sessionId: string }} input
   */
  async function addDataVersion(pagesRoot, pageId, { data, by, sessionId }) {
    const folder = pageFolder(pagesRoot, pageId);
    return exclusive(folder, async () => {
      const current = await read(pagesRoot, pageId);
      const kept = await listVersionFiles(path.join(folder, VERSIONS_DIR, String(current.version)));
      const files = [...kept.filter((file) => file.path !== "data.json"), { path: "data.json", content: data }];
      const bytes = files.reduce((total, file) => total + ("source" in file ? file.bytes : file.content.length), 0);
      if (bytes > PAGE_LIMITS.maxTotalBytes) {
        throw vibe64Error("A page holds at most 20 MiB.", "vibe64_pages_files_invalid", { status: 400, params: { pageId } });
      }
      return appendVersion(folder, current, { files, by, sessionId, dataOnly: true });
    });
  }

  /**
   * Brings back an earlier kept version as the page's newest one, so nothing
   * it replaces is lost.
   * @param {string} pagesRoot
   * @param {string} pageId
   * @param {number} number
   * @param {{ by: PageAuthor, sessionId?: string }} input
   */
  async function restoreVersion(pagesRoot, pageId, number, { by, sessionId = "" }) {
    const folder = pageFolder(pagesRoot, pageId);
    return exclusive(folder, async () => {
      const current = await read(pagesRoot, pageId);
      if (number === current.version) return current;
      const kept = current.versions.find((version) => version.number === number);
      if (!kept) {
        throw vibe64Error(
          `Page ${pageId} keeps no version ${number}; it keeps versions ${current.versions.map((version) => version.number).join(", ")}.`,
          "vibe64_pages_version_not_found",
          { status: 404, params: { pageId, version: number } }
        );
      }
      const files = await readVersionFiles(path.join(folder, VERSIONS_DIR, String(number)));
      // A version brought back comes back with the title it had.
      return appendVersion(folder, current, { title: kept.title, files, by, sessionId, restoredFrom: number });
    });
  }

  /**
   * Archives or restores a page.
   * @param {string} pagesRoot
   * @param {string} pageId
   * @param {boolean} archived
   */
  async function changeArchived(pagesRoot, pageId, archived) {
    const folder = pageFolder(pagesRoot, pageId);
    return exclusive(folder, async () => {
      const current = await read(pagesRoot, pageId);
      if (current.archived === archived) return current;
      const record = { ...current, archived, archivedAt: archived ? now() : null };
      await writeJsonFileAtomic(path.join(folder, PAGE_RECORD_FILE), record);
      return record;
    });
  }

  /**
   * Deletes an archived page and every version it kept.
   * @param {string} pagesRoot
   * @param {string} pageId
   */
  async function remove(pagesRoot, pageId) {
    const folder = pageFolder(pagesRoot, pageId);
    return exclusive(folder, async () => {
      const current = await read(pagesRoot, pageId);
      if (!current.archived) {
        throw vibe64Error(`Archive page ${pageId} before deleting it.`, "vibe64_pages_delete_requires_archive", { status: 409, params: { pageId } });
      }
      const doomed = path.join(pagesRoot, `.deleting-${pageId}-${randomBytes(4).toString("hex")}`);
      await rename(folder, doomed);
      await removeTree(doomed);
      // Its refresh, kept in the project's private folder (pageRefreshRecords.js), goes with it.
      await removeTree(refreshFolder(folder));
      return current;
    });
  }

  /**
   * The folder of a page's current version and the page's record, or null.
   * @param {string} pagesRoot
   * @param {string} pageId
   */
  async function currentVersion(pagesRoot, pageId) {
    if (!isPageId(pageId)) return null;
    const folder = path.join(pagesRoot, pageId);
    const record = await readPageRecord(folder, pageId);
    if (!record) return null;
    const versionFolder = path.join(folder, VERSIONS_DIR, String(record.version));
    try {
      if (!(await lstat(versionFolder)).isDirectory()) return null;
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    return { record, versionFolder };
  }

  return Object.freeze({
    addDataVersion,
    addVersion,
    changeArchived,
    create,
    currentVersion,
    list,
    read,
    remove,
    restoreVersion
  });
}

export { createPageStore, currentProjectPages, pageFolder, projectPagesRoot };
