// A pass's ledger as Vibe64 kept it itself from 24 to 26 Dec 2026, before Genesis took over a pass's state: the format
// the published 20261224-pass-ledgers upgrade still writes (passLedgerMoveUpgrade.js oldLedgerFiles), read back for
// passLedgerMove.unit.test.js. `passes/<pass>/` beside the plan holds `pass.json` (the run's record), `ledger.tsv`
// (`path\tstate\tinfo`, a path's last line its state) and `ticks.tsv` (`path\tat\tagent\ttranscript`, a path's first
// tick wins), every field escaped. A left-out line is settled by a rule key or the person's mark; any other waits for
// the person.
import { readFile } from "node:fs/promises";
import path from "node:path";

const RULES = new Set(["deleted", "link", "not-a-file", "lockfile", "genesis", "pass", "generated", "empty", "binary"]);
const PERSON_MARK = " (the person, on the pass's page)";
const UNESCAPES = Object.freeze({ t: "\t", n: "\n", r: "\r" });

const fieldsOf = (text) => text.split("\n").filter(Boolean)
  .map((line) => line.split("\t").map((value) => value.replace(/\\(.)/gu, (_, character) => UNESCAPES[character] ?? character)));
const countOf = (file) => file.state === "left-out"
  ? (RULES.has(file.info) || file.info.endsWith(PERSON_MARK) ? "leftOut" : "waiting")
  : file.tick ? "read" : "unread";

/**
 * An old-format ledger's record, files (listing order, each with its state, info and first tick), counts and unread and
 * waiting paths; null when the pass has none.
 * @param {string} planFolder the session's (or conversation's) plans folder
 * @param {string} pass
 */
async function readOldPassLedger(planFolder, pass) {
  const folder = path.join(planFolder, "passes", pass);
  let record;
  try {
    record = JSON.parse(await readFile(path.join(folder, "pass.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const files = new Map();
  for (const [file, state, info] of fieldsOf(await readFile(path.join(folder, "ledger.tsv"), "utf8"))) {
    const known = files.get(file);
    if (known) Object.assign(known, { state, info });
    else files.set(file, { state, info, tick: null });
  }
  for (const [file, at, agent, transcript] of fieldsOf(await readFile(path.join(folder, "ticks.tsv"), "utf8"))) {
    const known = files.get(file);
    if (known && !known.tick) known.tick = { at, agent, transcript };
  }
  const ledger = { record, files, read: 0, unread: 0, leftOut: 0, waiting: 0, unreadPaths: [], waitingPaths: [] };
  for (const [file, entry] of files) {
    const count = countOf(entry);
    ledger[count] += 1;
    if (count === "unread") ledger.unreadPaths.push(file);
    if (count === "waiting") ledger.waitingPaths.push(file);
  }
  return ledger;
}

export { readOldPassLedger };
