// A deep run's plan, as Vibe64 reads it: the run its `Deep run:` line names, and its parts, the checklist items with an
// indented `Files:` line. Each part names files of the run's inventory: a path, or a folder ending in `/` for every
// inventory file below it. A file belongs to the part that names it most specifically (a path beats a folder, a deeper
// folder a shallower one), so a big file can be split out of its folder's part. Items without a `Files:` line, such as
// a pass's lens items, are not parts.
import { parseWorkPlanLines } from "../shared/assistantWorkPlan.js";

const DEEP_RUN_LINE = /^\s*Deep run:\s*(.+?)\s*$/u;
const FILES_LINE = /^\s+Files:\s*(.*)$/u;
// Genesis's deep requests: a pass's whole app and the changes since a commit. Since Genesis 1.10.63 they say no
// "deeply" ("Review the whole app.", "Review: the changes since commit <c>, judged against the whole app."); the
// earlier wording ("<pass request> deeply.", "<Pass> deeply: the changes since (base) commit <c>, …") still reads.
const SINCE_REQUEST = /(?:\bdeeply)?: the changes since (?:base )?commit ([0-9a-f]{7,64}), judged against the whole app\.?$/iu;
const WHOLE_REQUEST = /(?:\bdeeply|\bthe whole app)\.$/iu;
// Wording only a deep run's plan carries: Genesis starts its checklist with the run's request.
const DEEP_WORDING = /\bdeeply[.:]|: the changes since (?:base )?commit [0-9a-f]{7,64}, judged against the whole app/iu;
const MARKS = Object.freeze({ " ": 0, "~": 1, x: 2, X: 2 });
const ITEM_MARK = /^\s*(?:[-*+]|\d+[.)]) \[([ xX~])\] /u;

/**
 * The run a plan's `Deep run:` line names, its scope read from Genesis's request, and its parts; null for a plan with
 * no `Deep run:` line. `deepWording` says whether a plan without one still reads like a deep run's.
 * @param {string} text the Plan
 * @returns {{ request: string, scope: { kind: "whole" } | { kind: "since", commit: string } | null,
 *   parts: { item: number, title: string, mark: number, names: string[] }[] } | { deepWording: boolean }}
 */
function parseDeepRunPlan(text) {
  const lines = String(text || "").split("\n");
  const parsed = parseWorkPlanLines(lines.join("\n"));
  let request = "";
  const parts = [];
  let item = -1;
  let current = null;
  parsed.forEach((entry, index) => {
    const line = lines[index];
    if (entry.checked !== undefined) {
      item += 1;
      current = { item, title: entry.text.trim(), mark: MARKS[ITEM_MARK.exec(line)[1]], names: [] };
      return;
    }
    if (/^#/u.test(line)) current = null;
    const deepRun = !request && DEEP_RUN_LINE.exec(line);
    if (deepRun) {
      request = deepRun[1];
      return;
    }
    const files = current && FILES_LINE.exec(line);
    if (!files) return;
    if (!parts.includes(current)) parts.push(current);
    for (const [, name] of files[1].matchAll(/`([^`]+)`/gu)) current.names.push(name.trim().replace(/^\.\//u, ""));
  });
  if (!request) return { deepWording: DEEP_WORDING.test(String(text || "")) };
  const since = SINCE_REQUEST.exec(request);
  const scope = since ? { kind: "since", commit: since[1].toLowerCase() } : WHOLE_REQUEST.test(request) ? { kind: "whole" } : null;
  return { request, scope, parts };
}

/** A part's identity across writes: its names, sorted. @param {{ names: string[] }} part */
function partKey(part) {
  return [...new Set(part.names)].sort().join("\n");
}

/**
 * Which inventory files each part covers, and what keeps the parts from covering the inventory exactly: inventory
 * files no part names (`missing`), names that are no inventory file nor folder (`invented`), files two parts name
 * equally specifically (`doubled`) and parts left with no file (`empty`). `allowed(name)` admits an exact name outside
 * the inventory: a run since a commit may also read the files its changes call.
 * @param {{ item: number, title: string, names: string[] }[]} parts
 * @param {string[]} inventory
 * @param {{ allowed?: (name: string) => boolean }} [options]
 */
function assignPartFiles(parts, inventory, { allowed = () => false } = {}) {
  const inInventory = new Set(inventory);
  const claims = new Map();
  const invented = [];
  const doubled = new Set();
  const claim = (file, part, specificity) => {
    const best = claims.get(file);
    if (!best || specificity > best.specificity) {
      claims.set(file, { part, specificity, tied: false });
    } else if (specificity === best.specificity && best.part !== part) {
      best.tied = true;
      doubled.add(file);
    }
  };
  for (const part of parts) {
    if (!part.names.length) invented.push(`(${part.title}: a Files line naming no file)`);
    for (const name of part.names) {
      if (name.endsWith("/")) {
        const below = inventory.filter((file) => file.startsWith(name));
        if (!below.length) invented.push(name);
        for (const file of below) claim(file, part, name.length);
      } else if (inInventory.has(name) || allowed(name)) {
        claim(name, part, Infinity);
      } else {
        invented.push(name);
      }
    }
  }
  const files = new Map(parts.map((part) => [part, []]));
  for (const [file, { part, tied }] of claims) if (!tied) files.get(part).push(file);
  for (const list of files.values()) list.sort();
  return {
    files,
    missing: inventory.filter((file) => !claims.has(file)),
    invented: [...new Set(invented)],
    doubled: [...doubled].sort(),
    empty: parts.filter((part) => part.names.length && !files.get(part).length).map((part) => part.title)
  };
}

export { assignPartFiles, parseDeepRunPlan, partKey };
