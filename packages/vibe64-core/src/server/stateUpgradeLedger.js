// Where the state upgrade ledger lives, and how it is read, written and moved; stateUpgrades.js checks what it says
// against the registry.
//
// The ledger, and the lock that lets one apply run at a time, are in the editor's private state (editor-private below
// the state root, editorPrivateState.js), which every session, agent and Preview has hidden though each runs as the
// editor's own account: none removes or forges the ledger to make an upgrade run again or be skipped, or leaves a lock
// that stops every apply. Each upgrade's backups are beside them, in editor-private/upgrades/backups, since
// 20261201-private-secret-stores moved them there (the upgrades before it keep theirs in upgrades/backups until it has
// run, stateUpgrades.js). Editors before
// 1 Dec 2026 kept the ledger and lock in upgrades/, where every session writes. Since the release after the one that
// converted every receiver, the ledger is read only in the private state: every place that takes in state such an
// editor wrote (a start, a restore of an archive or backup, a dev machine's state, a local installation's next editor
// start, the upgrade command's apply) converts it first with convertFormerLedger, which stays for good, since state
// that old can come back from an archive at any time; until then such state is refused, never read
// (refuseUnconvertedLedger). Neither place is read or written through a link, and the ledger only as a plain file.

import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { EDITOR_PRIVATE_STATE_FOLDER } from "@local/vibe64-execution/server/editorPrivateState";
import { writeFileAtomic, writeJsonFileAtomic } from "./atomicFile.js";

const LEDGER_FILE = "applied.json";

function ledgerFolders(systemRoot) {
  return [path.join(systemRoot, EDITOR_PRIVATE_STATE_FOLDER), path.join(systemRoot, EDITOR_PRIVATE_STATE_FOLDER, "upgrades")];
}

// Where editors before 1 Dec 2026 kept the ledger: read only to convert it (convertFormerLedger).
function formerLedgerFolders(systemRoot) {
  return [path.join(systemRoot, "upgrades")];
}

/**
 * The private folder that holds the ledger and the lock.
 * @param {string} systemRoot
 */
function ledgerFolder(systemRoot) {
  return ledgerFolders(systemRoot).at(-1);
}

/**
 * Whether every folder is there, each a folder and none a link: false when one is missing. Refuses, naming it, the
 * first that is a link or another kind of file.
 * @param {string[]} folders
 */
async function folderChain(folders) {
  for (const folder of folders) {
    let info;
    try {
      info = await lstat(folder);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    if (!info.isDirectory()) {
      throw new Error(`${folder} is not a folder (a link, or another kind of file); refusing to read or write the ` +
        "state upgrade ledger through it. Inspect it: no session should change it.");
    }
  }
  return true;
}

/**
 * The ledger's text in the last of `folders`, or null where there is none: read through folders only, and opened as a
 * plain file there, never through a link (O_NOFOLLOW) or waiting on a FIFO (O_NONBLOCK).
 * @param {string[]} folders
 */
async function readLedgerText(folders) {
  if (!await folderChain(folders)) return null;
  const file = path.join(folders.at(-1), LEDGER_FILE);
  const notPlain = () => new Error(`${file} is not a plain file; refusing to read it as the state upgrade ledger. ` +
    "Inspect it: no session should change it.");
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error.code === "ELOOP") throw notPlain();
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw notPlain();
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The private ledger's text, `{ text }`, or null when there is none.
 * @param {string} systemRoot
 */
async function readLedgerSource(systemRoot) {
  const text = await readLedgerText(ledgerFolders(systemRoot));
  return text === null ? null : { text };
}

/** Whether anything is at `file`, whatever it is: false when it, or a folder on its way, is missing. */
function somethingAt(file) {
  return lstat(file).then(() => true, error => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  });
}

/**
 * Whether there is a ledger in the private state, whatever it is.
 * @param {string} systemRoot
 */
function ledgerExists(systemRoot) {
  return somethingAt(path.join(ledgerFolder(systemRoot), LEDGER_FILE));
}

/**
 * Refuses state with no ledger in the private state and something where editors before 1 Dec 2026 kept it, which is
 * converted (convertFormerLedger), never read: it only looks whether anything is there. A link or another kind of file
 * where that folder should be is refused as the conversion refuses it.
 * @param {string} systemRoot
 */
async function refuseUnconvertedLedger(systemRoot) {
  const folders = formerLedgerFolders(systemRoot);
  const file = path.join(folders.at(-1), LEDGER_FILE);
  if (await ledgerExists(systemRoot) || !await folderChain(folders) || !await somethingAt(file)) return;
  throw new Error(`${file} holds a state upgrade ledger an editor before 1 Dec 2026 left where every session writes, ` +
    "and this state has none in the editor's private state, the only place this release reads it. Convert it first " +
    "(convertFormerLedger: the upgrade command's --apply and the editor's start do), then retry.");
}

/**
 * Makes the private ledger's folder where it is missing, refusing a link or another kind of file on its way before
 * anything is made through it. Returns the folder.
 * @param {string} systemRoot
 */
async function makeLedgerFolder(systemRoot) {
  const folders = ledgerFolders(systemRoot);
  await folderChain(folders);
  await mkdir(folders.at(-1), { recursive: true, mode: 0o700 });
  await folderChain(folders);
  return folders.at(-1);
}

/**
 * Writes the ledger in the private state, atomically, durably and privately.
 * @param {string} systemRoot
 * @param {object} ledger
 */
function writeLedger(systemRoot, ledger) {
  return writeJsonFileAtomic(path.join(ledgerFolder(systemRoot), LEDGER_FILE), ledger, { fileMode: 0o600 });
}

/**
 * Converts state an editor before 1 Dec 2026 wrote: its ledger, in upgrades/ where every session writes, goes byte for
 * byte into the private state, the editor's account's alone (0600 in a 0700 folder), and leaves the old place, while the
 * backups in upgrades/backups stay. One way and once: a ledger in the private state is never replaced (one put there
 * meanwhile included: the ledger is linked into place, never renamed over one), and one left in the old place beside it
 * stays there, unread. Nothing is read through a link or as anything but a plain file, and the old ledger moves only as
 * a ledger (a JSON object with its applied list); whatever is refused is named, and nothing changes. Run as the
 * editor's account with no apply running: "moved", "current" (the private one is there) or "none" (neither is).
 * @param {string} systemRoot
 * @returns {Promise<"moved" | "current" | "none">}
 */
async function convertFormerLedger(systemRoot) {
  if (await readLedgerText(ledgerFolders(systemRoot)) !== null) return "current";
  const formerFile = path.join(formerLedgerFolders(systemRoot).at(-1), LEDGER_FILE);
  const text = await readLedgerText(formerLedgerFolders(systemRoot));
  if (text === null) return "none";
  let ledger = null;
  try {
    ledger = JSON.parse(text);
  } catch {
    // refused below
  }
  if (ledger === null || typeof ledger !== "object" || Array.isArray(ledger) || !Array.isArray(ledger.applied)) {
    throw new Error(`${formerFile} is not a state upgrade ledger (a JSON object with its applied list); refusing to move ` +
      "it. Inspect it: no session should change it.");
  }
  const folder = await makeLedgerFolder(systemRoot);
  try {
    await writeFileAtomic(path.join(folder, LEDGER_FILE), text, { createDirectory: false, exclusive: true, fileMode: 0o600 });
  } catch (error) {
    if (error.code === "EEXIST") return "current";
    throw error;
  }
  await rm(formerFile, { force: true });
  return "moved";
}

export { convertFormerLedger, ledgerExists, ledgerFolder, makeLedgerFolder, readLedgerSource, refuseUnconvertedLedger, writeLedger };
