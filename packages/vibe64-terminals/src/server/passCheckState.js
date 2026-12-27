// A pass's final check, Vibe64's own record of it (26 Dec 2026: passes came out of plans, so a pass's check is no
// plan's Checking): the same shape a plan keeps in its state (`{ on, phase, part?, waiting?, automaticFix?, at }`), with
// the run it checks (`passRun`, the request's), so the check's end, its one automatic fix, its wait for the person and a
// restart's reconcile read it as the plan's are read (assistantRoutingPlanChecks.js). Genesis's run holds where the pass
// got; this holds only what Vibe64's check is doing. One file, `pass-check.json`, in the session's editor-private pass
// folder (passLedgerDirectory), written atomically, mode 0o600, so the AI never writes it.
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { passLedgerDirectory } from "./assistantWorkPlan.js";

const PASS_CHECK_FILE = "pass-check.json";
const PHASES = Object.freeze(["building", "checking"]);

const passCheckPath = (context) => path.join(passLedgerDirectory(context), PASS_CHECK_FILE);

/** Whether a record read from the file is one this release reads: schemaVersion 1, its flag, phase and run. */
function validPassCheck(record) {
  return record?.schemaVersion === 1 && typeof record.on === "boolean" && PHASES.includes(record.phase) &&
    typeof record.passRun?.pass === "string" && Boolean(record.passRun.pass) &&
    (record.waiting === undefined || typeof record.waiting?.kind === "string") &&
    (record.automaticFix === undefined || record.automaticFix === "used");
}

/**
 * The pass's check record, or null: none, or one this release doesn't read.
 * @param {object} context the session's
 * @returns {Promise<{ on: boolean, phase: "building" | "checking", passRun: object, part?: object, waiting?: object,
 *   automaticFix?: "used", at?: string } | null>}
 */
async function readPassCheck(context) {
  let record;
  try {
    record = JSON.parse(await readFile(passCheckPath(context), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
  if (!validPassCheck(record)) return null;
  const { schemaVersion: _version, ...check } = record;
  return check;
}

/**
 * Writes the pass's check record, or removes it (null: no pass check is under way).
 * @param {object} context the session's
 * @param {object | null} record
 */
async function writePassCheck(context, record) {
  const file = passCheckPath(context);
  if (!record) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(file, JSON.stringify({ schemaVersion: 1, ...record }) + "\n", { fileMode: 0o600 });
}

/**
 * Whether the session's pass's final check is Checking: in its check and not waiting for the person, as planChecking
 * reads a plan's. A record that can't be read is not Checking. Context: `{ runtime: { store }, session: { sessionId } }`.
 * @param {object} context
 */
async function passChecking(context) {
  const record = await readPassCheck(context).catch(() => null);
  return record?.phase === "checking" && !record.waiting;
}

export { passChecking, readPassCheck, writePassCheck };
