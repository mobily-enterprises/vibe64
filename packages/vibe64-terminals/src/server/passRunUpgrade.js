// 20261226-pass-runs: passes come out of plans (the owner's decision, 26 Dec 2026). Genesis owns a pass's procedure
// and its state, one run in the folder the caller names (the Genesis-Vibe64 pass contract, sections 1 and 2):
// `<state root>/<pass>/run/` for the open run, `<state root>/<pass>/done/<runId>/` for each ended one, and
// `<state root>/queue.json` for the queue a Master pass runs. Vibe64 names its pass ledgers' folder, `passes/` of
// assistantWorkPlan.js's passLedgerDirectory (the Genesis adapter's stateDir, in the editor's private state), so each
// pass ledger an earlier release kept there (passLedger.js until this release: `passes/<pass>/` holding pass.json,
// ledger.tsv and ticks.tsv, with ended.json once its plan completed and plan.json naming the plan it was bound to)
// becomes Genesis's state in the same folder:
// - an open ledger (pass.json, no ended.json) of a pass this Vibe64's Genesis has (genesisHasPass: any other would be a
//   run no Genesis command can end) becomes its open run in `run/`. Its ledger is written again from each path's state,
//   the last whole line for a path winning (Genesis reads every line, so a line a crash cut short or one in no state it
//   knows would stay a path nothing settles, and a cut tail would glue Genesis's next line to it): one line per path,
//   and each left-out line no rule and not the person settled (the AI's own leave-out, which waited for the person)
//   `waiting`, the contract's own state for it. ticks.tsv's lines (`path\tat\tagent\ttranscript`) become the
//   contract's (`path\tat\tby\tblob`): every tick was the editor's own, from its read tracker, so `by` is host:vibe64,
//   and the blob is the file's as the session's source has it now (`git hash-object`, which writes nothing), so no file
//   the run read reads as changed since. steps.jsonl gets `started`, and `read` when every line is ticked or left out
//   and none waits. No findings.jsonl: the contract reads none as none (step 3 accepts zero findings). run.json is
//   written last, from pass.json: a since run keeps its since commit, which is the pass's own since-last commit
//   (passLedgerStart.js's runFrom: the commit Genesis recorded the pass done at), so its finish still records. The
//   ledger's old files, pass.json and plan.json go;
// - the chat's pass started last (whatever became of its ledger: converted by an earlier apply, left alone or
//   converted now) is the one its plan and its routing request were working. When that is a ledger converted now, the
//   chat's request drives its run from here (`passRun`, as passRequests.js reads it), so the person's next message
//   carries the run on (passRequestAdmission.js's carriedPassRun), the plan's part in the request goes, and a request
//   still open ends as its plan does (`planEnd`); the plan bound to it (the current plan whose title plan.json names, or
//   any current plan without one: passLedgerDone.js) is archived, its pair kept in the archive, so nothing records the
//   pass. A request that was a Master pass's whose run-log status (genesis.pass-run.v1, which Genesis writes whole in
//   the session source's Git folder) is running that pass becomes Genesis's queue (genesis.pass-queue.v1, verified at
//   its end): each settled pass finished at the commit it had seen through, the converted one running, the rest
//   queued; a Master pass whose status can't be read is carried as the pass alone, with a warning naming the session;
// - an ended ledger (ended.json) moves whole to `done/<runId>/`, by rename: set aside as `.moving-<pass>-<runId>`
//   beside it, then into place, so a stopped apply finishes the move.
// Every active and closing session's ledgers convert, the Main chat's and each routed conversation's, as
// 20261225-pass-ledgers-private moved them. A closing session's source is never read (it never runs again): its ticks
// keep no blob, and its Master pass is carried as the pass alone. Every changed file is backed up and published by the
// verified backup publisher (stateUpgradeFiles.js), run.json last, and the check's preparation is what the apply
// publishes while nothing it read has changed (its `inputs`); the moves to done/ are renames after it. A converted run
// (run.json in run/) is never touched again, so a retry finishes the rest and a second run changes nothing. The ledger
// and request formats are frozen here, as this published upgrade read them.
import { lstat, mkdir, readdir, rename } from "node:fs/promises";
import path from "node:path";
import { listProjectRuntimeRoots } from "@local/vibe64-core/server/projectState";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sha256Hex } from "@local/vibe64-core/server/sha256Hex";
import { publishStateUpgradeFiles, readUpgradeFile } from "@local/vibe64-core/server/stateUpgradeFiles";
import { trustedConversationFolder, trustedConversationRecordPath } from "@local/vibe64-core/server/trustedSessionRecords";
import { genesisHasPass } from "@local/vibe64-genesis/server/passCatalog";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { isValidVibe64SessionId } from "@local/vibe64-runtime/server/sessionRecordRules";
import { moveRequest, requestIsOpen } from "@local/vibe64-runtime/shared/assistantRequestState";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";
import { PLAN_LIMIT, planTitle } from "./assistantWorkPlanFiles.js";
import { PASS_QUEUE_SCHEMA, PASS_RUN_SCHEMA } from "./genesisPassSchemas.js";
import { lineOf, unescapeField } from "./passLedgerFields.js";
import { sourceGit } from "./readCoverage/sourceGit.js";

const ID = "20261226-pass-runs";
const HOST = "host:vibe64";
const MASTER_PASS = "master-pass";
// The chat's routing request, as this release keeps it: Main chat's in the session's trusted records, a routed chat's
// in its record there (`routingMetadata`), schema 8 (assistantRoutingRequests.js).
const REQUEST_KEY = "assistant_routing_request";
const REQUEST_SCHEMA = 8;
// What a request kept for the plan step it ran, which a pass request never has.
const PLAN_STEP_FIELDS = Object.freeze(["planReview", "checkAfterAnswer", "planVerification"]);
// A Master pass's run-log status as Genesis wrote it whole at its every event (genesis.pass-run.v1, `<pass>.json` of
// genesis/passes in the source's Git folder), and its states while it still runs its passes.
const MASTER_STATUS_SCHEMA = "genesis.pass-run.v1";
const MASTER_RUNNING = Object.freeze(["running", "waiting-for-person"]);
const PASS_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const SET_ASIDE = /^\.moving-([a-z0-9][a-z0-9_-]{0,63})-(\d{8}T\d{6}Z)$/u;
const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,128}$/u;
const REVISION = /^[a-f0-9]{64}$/u;
const COMMIT = /^[0-9a-f]{40,64}$/u;
const RECORD_LIMIT = 1024 * 1024;
const LEDGER_LIMIT = 256 * 1024 * 1024;
const LSTAT_BATCH = 64;
// passLedger.js's rules as this release last wrote them: the rules that settle a left-out line without anyone, and the
// mark of the person's own decision on the pass's page (its fields' escaping is passLedgerFields.js's).
const RULES = new Set(["deleted", "link", "not-a-file", "lockfile", "genesis", "pass", "generated", "empty", "binary"]);
const PERSON_MARK = " (the person, on the pass's page)";
// Each pass's title as Genesis 1.10.67 words it, for its run.json; a pass Genesis has that is not among them is titled
// by its id. Which passes Genesis has is its own answer (genesisHasPass), never this list.
const TITLES = Object.freeze({
  deslop: "Deslop",
  "ui-pass": "UI pass",
  "identity-pass": "Visual identity",
  "quality-pass": "Quality pass",
  "data-pass": "Data pass",
  "security-pass": "Security pass",
  "ux-pass": "User experience pass",
  "speed-pass": "Speed pass",
  review: "Review",
  "test-pass": "Test pass",
  "ui-masterclass-pass": "UI masterclass pass"
});
// What a plan keeps beside it for the current plan only, which its archive drops (assistantWorkPlan.js's
// publishWorkPlanChange): the mark, the item checks, the plan's state, where it was queued from and its first page.
const CURRENT_PLAN_RECORDS = Object.freeze(["updated.json", "item-checks.json", "state.json", "queued-origin.json", "first-page.json"]);

const validTime = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
/** The start a record's text gives (its `field`, a time), or null: a ledger left alone still counts by it. */
function startOf(text, field) {
  try {
    const value = JSON.parse(text ?? "null")?.[field];
    return validTime(value) ? value : null;
  } catch {
    return null;
  }
}
const settled = (info) => RULES.has(info) || info.endsWith(PERSON_MARK);

/** A run's id: `<pass>-<UTC yyyymmddThhmmssZ of its start>`. */
const runIdOf = (pass, start) => `${pass}-${new Date(start).toISOString().replace(/\.\d{3}Z$/u, "Z").replace(/[-:]/gu, "")}`;

/** What is at a path: "missing", "file" (regular, one name), "folder", or "other" (a link, a special file, a second name). */
async function kindOf(filePath) {
  const info = await lstat(filePath).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!info) return "missing";
  if (info.isFile() && info.nlink === 1) return "file";
  return info.isDirectory() ? "folder" : "other";
}

/** A folder's sub-folders by name, [] when it is missing; a link is never followed. */
async function folders(root) {
  if (await kindOf(root) !== "folder") return [];
  return (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** A small regular file's text, or null when it is missing; anything else refuses, naming it. */
async function readSmall(filePath, limit) {
  const info = await lstat(filePath).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!info) return null;
  if (!info.isFile() || info.size > limit) throw new Error(`${filePath} is not a regular file under ${limit} bytes. Inspect it before upgrading.`);
  return readUpgradeFile(filePath);
}

/** A file's whole lines' fields (a line a crash cut short is no line), each field unescaped. */
const rows = (text) => text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => line.split("\t").map(unescapeField));

/** A pass.json as passLedger.js wrote it, or null for one this upgrade can't take. */
function passRecord(text, pass) {
  try {
    const record = JSON.parse(text);
    const run = record?.run;
    if (!isRecord(record) || record.pass !== pass || !validTime(record.start) || !COMMIT.test(record.base || "") ||
      !["first", "since"].includes(run) || (run === "since" && !COMMIT.test(record.since || ""))) return null;
    return record;
  } catch {
    return null;
  }
}

/**
 * The current plan of a plans folder (assistantWorkPlan.js's readPair): its pair record, its text and its archive
 * identity; null without one. A record or document it can't read stops the upgrade before anything is written.
 */
async function currentPlan(plansRoot) {
  const recordPath = path.join(plansRoot, "current.json");
  const recordText = await readSmall(recordPath, RECORD_LIMIT);
  if (recordText === null) return null;
  let record = null;
  try {
    record = JSON.parse(recordText);
  } catch {
    // Refused below.
  }
  if (!isRecord(record) || record.schemaVersion !== 1 || !REVISION.test(record.planRevision) ||
    !(record.progressRevision === null || REVISION.test(record.progressRevision))) {
    throw new Error(`The plan file ${recordPath} is not a plan's pair record. Inspect it before upgrading.`);
  }
  const planPath = path.join(plansRoot, "plan", `${record.planRevision}.md`);
  const text = await readSmall(planPath, PLAN_LIMIT);
  if (text === null || sha256Hex(text) !== record.planRevision) throw new Error(`The plan file ${planPath} is missing or changed. Inspect it before upgrading.`);
  // The archive identity the plan store gives the pair (assistantWorkPlan.js's pairIdentity).
  const id = sha256Hex("vibe64-plan-progress-v1\0" + JSON.stringify([record.planRevision, record.progressRevision]));
  return { recordPath, recordText, record, title: planTitle(text), id };
}

/**
 * One chat's ledgers, read and judged before anything changes: each open one to convert, each ended one to move, each
 * move set aside and not finished, and the one the chat's plan and request were working (`bound`), with its plan; a
 * ledger in a state this upgrade can't take stays, with a warning naming it.
 */
async function chatLedgers({ plansRoot, ledgersRoot, label, warn }) {
  const found = { open: [], ended: [], setAside: [], bound: null };
  const kind = await kindOf(ledgersRoot);
  if (kind === "missing") return found;
  if (kind !== "folder") {
    warn(`${label}: ${ledgersRoot} is not a folder, so its ledgers stay as they are`);
    return found;
  }
  // Every pass the chat started, whatever became of its ledger, by its start: the latest is the one its plan worked.
  const started = [];
  for (const entry of await readdir(ledgersRoot, { withFileTypes: true })) {
    const folder = path.join(ledgersRoot, entry.name);
    const aside = SET_ASIDE.exec(entry.name);
    if (aside && entry.isDirectory()) {
      found.setAside.push({ pass: aside[1], runId: `${aside[1]}-${aside[2]}`, from: folder, folder: path.join(ledgersRoot, aside[1]) });
      continue;
    }
    if (!PASS_ID.test(entry.name)) continue;
    const pass = entry.name;
    if (!entry.isDirectory()) {
      warn(`${label}: the ${pass} pass's ledger is not a folder, so it stays as it is`);
      continue;
    }
    const at = (...names) => path.join(folder, ...names);
    if (await kindOf(at("run", "run.json")) === "file") {
      const start = startOf(await readSmall(at("run", "run.json"), RECORD_LIMIT), "startedAt");
      if (start) started.push({ pass, start });
      continue;
    }
    const names = ["pass.json", "ended.json", "plan.json", "ledger.tsv", "ticks.tsv", "run", "done"];
    const kinds = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await kindOf(at(name))])));
    if (kinds["pass.json"] === "missing") continue;
    const passText = kinds["pass.json"] === "file" ? await readSmall(at("pass.json"), RECORD_LIMIT) : null;
    const leave = (why, start = startOf(passText, "start")) => {
      warn(`${label}: the ${pass} pass's ledger stays as it is: ${why}`);
      if (start) started.push({ pass, start });
    };
    const odd = names.filter((name) => kinds[name] === "other" || (["run", "done"].includes(name) ? kinds[name] === "file" : kinds[name] === "folder"));
    if (odd.length) {
      leave(`${odd.join(", ")} ${odd.length === 1 ? "is" : "are"} a link, a special file, a file with a second name or in a file's place`);
      continue;
    }
    const record = passRecord(passText, pass);
    if (!record) {
      leave("its pass.json is not a pass's record");
      continue;
    }
    if (kinds["ended.json"] === "file") {
      started.push(record);
      found.ended.push({ pass, folder, runId: runIdOf(pass, record.start) });
      continue;
    }
    if (!await genesisHasPass(pass)) {
      leave("this Vibe64's Genesis has no such pass, so no Genesis command could end its run");
      continue;
    }
    if (kinds["ledger.tsv"] !== "file" || kinds["ticks.tsv"] !== "file") {
      leave("its ledger.tsv and ticks.tsv must both be beside its pass.json");
      continue;
    }
    started.push(record);
    const planJson = kinds["plan.json"] === "file" ? await readSmall(at("plan.json"), RECORD_LIMIT) : null;
    let bound = "";
    try {
      bound = planJson === null ? "" : String(JSON.parse(planJson)?.title || "");
    } catch {
      // An unreadable binding binds the plan whatever its title, as passLedgerDone.js read it.
    }
    found.open.push({ pass, folder, record, passText, planJson, bound });
  }
  // The chat's pass started last, while no completed plan ended it, is bound to its plan (passLedgerDone.js).
  const current = started.sort((a, b) => String(b.start).localeCompare(String(a.start)) || b.pass.localeCompare(a.pass))[0];
  found.bound = found.open.find((ledger) => ledger.record === current) || null;
  if (found.bound) {
    const plan = await currentPlan(plansRoot);
    if (plan && [plan.title, ""].includes(found.bound.bound)) found.bound.plan = { ...plan, plansRoot };
  }
  return found;
}

/** Each existing file's blob as `git hash-object` gives it in the source (the blob it would have, written nowhere). */
async function blobs(sourceRoot, files, warn, label) {
  const found = new Map();
  if (!sourceRoot) return found;
  const regular = [];
  const candidates = files.filter((file) => !file.includes("\n") && !path.isAbsolute(file) && !file.split("/").includes(".."));
  for (let index = 0; index < candidates.length; index += LSTAT_BATCH) {
    const batch = candidates.slice(index, index + LSTAT_BATCH);
    const kinds = await Promise.all(batch.map((file) => kindOf(path.join(sourceRoot, file))));
    batch.forEach((file, at) => kinds[at] === "file" && regular.push(file));
  }
  if (!regular.length) return found;
  try {
    const out = (await sourceGit(sourceRoot, ["hash-object", "--stdin-paths"], { input: regular.join("\n") + "\n" })).trim().split("\n");
    regular.forEach((file, at) => COMMIT.test(out[at] || "") && found.set(file, out[at]));
  } catch (error) {
    warn(`${label}: Git could not give the ticked files' blobs (${error.message}), so its ticks keep none`);
  }
  return found;
}

/**
 * One open ledger's changes, as the publisher takes them: its ledger written again in `run/`, one line per path, with
 * each leave-out that waits for the person waiting, its ticks in the contract's format, its steps, its old files,
 * pass.json and plan.json removed; and its run (run.json's record), which the caller completes and publishes last.
 */
async function ledgerChanges(ledger, { sourceRoot, warn, info, label }) {
  const { pass, folder, record, passText } = ledger;
  const at = (...names) => path.join(folder, ...names);
  const listed = await readSmall(at("ledger.tsv"), LEDGER_LIMIT);
  const ticked = await readSmall(at("ticks.tsv"), LEDGER_LIMIT);
  const states = new Map();
  const listedRows = rows(listed);
  for (const fields of listedRows) {
    if (fields.length === 3 && fields[0] && ["unread", "left-out", "waiting"].includes(fields[1])) states.set(fields[0], { state: fields[1], info: fields[2] });
  }
  const tickRows = rows(ticked).filter((fields) => fields.length === 4 && fields[0] && fields[1]);
  const firstTicks = new Map();
  for (const [file, when] of tickRows) if (!firstTicks.has(file)) firstTicks.set(file, when);
  const counts = { files: states.size, ticked: 0, leftOut: 0, waiting: 0, unread: 0 };
  let nowWaiting = 0;
  const ledgerLines = [];
  for (const [file, line] of states) {
    const waits = line.state === "waiting" || (line.state === "left-out" && !settled(line.info));
    if (waits && line.state === "left-out") nowWaiting += 1;
    counts[waits ? "waiting" : line.state === "left-out" ? "leftOut" : firstTicks.has(file) ? "ticked" : "unread"] += 1;
    ledgerLines.push(lineOf([file, waits ? "waiting" : line.state, line.info]));
  }
  const blobOf = await blobs(sourceRoot, [...new Set(tickRows.map(([file]) => file))], warn, label);
  const ticksText = tickRows.map(([file, when]) => lineOf([file, when, HOST, blobOf.get(file) || ""])).join("");
  const steps = [{ step: "started", at: record.start, by: HOST, evidence: { migrated: ID, files: counts.files } }];
  if (!counts.unread && !counts.waiting) {
    const last = [...firstTicks.values()].filter(validTime).sort().at(-1) || record.start;
    steps.push({ step: "read", at: last, by: HOST, evidence: { migrated: ID, files: counts.files, ticked: counts.ticked, leftOut: counts.leftOut } });
  }
  const run = {
    schema: PASS_RUN_SCHEMA,
    runId: runIdOf(pass, record.start),
    pass,
    title: TITLES[pass] || pass,
    scope: record.run === "since" ? { kind: "since", since: record.since } : { kind: "whole" },
    startCommit: record.base,
    startedAt: record.start,
    request: String(record.request || ""),
    queueId: null
  };
  if (!TITLES[pass]) warn(`${label}: the ${pass} pass has no title Vibe64 knows, so its run is titled by its id`);
  const cut = listed && !listed.endsWith("\n") ? 1 : 0;
  const unread = listedRows.length + cut - ledgerLines.length;
  if (unread) warn(`${label}: ${unread} line(s) of the ${pass} pass's ledger were cut short, in no state or written again, and its run keeps each path's last whole line`);
  const dropped = rows(ticked).length - tickRows.length;
  if (dropped) warn(`${label}: ${dropped} line(s) of the ${pass} pass's ticks were no tick, and are left out of its run`);
  info(`${label}: the ${pass} pass's ledger becomes its open run (${counts.files} file(s): ${counts.ticked} ticked, ` +
    `${counts.leftOut} left out, ${counts.waiting} waiting for the person, ${counts.unread} unread; ` +
    `${steps.map((step) => step.step).join(" and ")}${nowWaiting ? `; ${nowWaiting} leave-out(s) now waiting` : ""}).`);
  const written = async (name, contents) => ({ filePath: at("run", name), original: await readSmall(at("run", name), LEDGER_LIMIT), contents });
  return {
    updates: [
      await written("ledger.tsv", ledgerLines.join("")),
      await written("ticks.tsv", ticksText),
      await written("steps.jsonl", steps.map((step) => JSON.stringify(step) + "\n").join("")),
      { filePath: at("ledger.tsv"), original: listed, contents: null },
      { filePath: at("ticks.tsv"), original: ticked, contents: null },
      { filePath: at("pass.json"), original: passText, contents: null },
      ...ledger.planJson === null ? [] : [{ filePath: at("plan.json"), original: ledger.planJson, contents: null }]
    ],
    run,
    runPath: at("run", "run.json")
  };
}

/**
 * The bound plan archived: its pair kept in the archive (once for its content), its current record and the records of
 * a current plan removed.
 */
async function archiveChanges(plan, now) {
  const pairPath = path.join(plan.plansRoot, "archive", `${plan.id}.json`);
  const { planRevision, progressRevision } = plan.record;
  const updates = [];
  if (await readSmall(pairPath, RECORD_LIMIT) === null) {
    updates.push({ filePath: pairPath, original: null, contents: JSON.stringify({ schemaVersion: 1, planRevision, progressRevision, archivedAt: now }) + "\n" });
  }
  for (const name of CURRENT_PLAN_RECORDS) {
    const filePath = path.join(plan.plansRoot, name);
    const text = await readSmall(filePath, PLAN_LIMIT);
    if (text !== null) updates.push({ filePath, original: text, contents: null });
  }
  updates.push({ filePath: plan.recordPath, original: plan.recordText, contents: null });
  return updates;
}

/**
 * The chat's routing request, as its file keeps it, and how to write it again; null when it has none, and with a
 * warning when it is one this upgrade can't read.
 */
async function chatRequest({ requestPath, inRecord, label }, warn) {
  const text = await readSmall(requestPath, RECORD_LIMIT);
  if (text === null) return null;
  const refused = (why) => {
    warn(`${label}: its routing request ${why}, so no message carries the pass's run on by itself`);
    return null;
  };
  let record = null;
  let request = null;
  try {
    record = inRecord ? JSON.parse(text) : null;
    const raw = inRecord ? record?.routingMetadata?.[REQUEST_KEY] : text;
    if (!raw) return null;
    request = JSON.parse(raw);
  } catch {
    return refused("is unreadable");
  }
  if (!isRecord(request) || request.schemaVersion !== REQUEST_SCHEMA || (inRecord && !isRecord(record))) return refused("is not one this release reads");
  const write = (next) => ({
    filePath: requestPath,
    original: text,
    contents: inRecord ? JSON.stringify({ ...record, routingMetadata: { ...record.routingMetadata, [REQUEST_KEY]: JSON.stringify(next) } }) + "\n"
      : JSON.stringify(next) + "\n"
  });
  return { request, write };
}

/** The request driving the run (passRequests.js's `passRun`): the plan's part in it gone, ended if still open. */
function carriedRequest(request, passRun) {
  const next = { ...request, task: passRun.pass, passRun, workPlan: null, planInvolved: false, reviewsPlan: false };
  for (const field of PLAN_STEP_FIELDS) delete next[field];
  if (requestIsOpen(next)) moveRequest(next, "planEnd");
  return next;
}

/**
 * The queue a Master pass in progress becomes (pass-queue.js's format), its write, or null, with a warning, when its
 * run log can't say: no source to read, no log running this pass, or a queue already there.
 */
async function masterQueue({ ledgersRoot, label }, ledger, run, { sourceRoot, warn }) {
  const alone = (why) => {
    warn(`${label}: its Master pass's state can't be read (${why}), so the ${ledger.pass} pass's run is carried as a pass of its own`);
    return null;
  };
  if (!sourceRoot) return alone("its source is not read");
  let status;
  try {
    const folder = (await sourceGit(sourceRoot, ["rev-parse", "--git-path", "genesis/passes"])).trim();
    status = JSON.parse(await readSmall(path.resolve(sourceRoot, folder, `${MASTER_PASS}.json`), RECORD_LIMIT) ?? "null");
  } catch (error) {
    return alone(error.message);
  }
  if (status?.schema !== MASTER_STATUS_SCHEMA || !MASTER_RUNNING.includes(status.state) || !Array.isArray(status.passes) ||
    !status.passes.some((entry) => entry?.id === ledger.pass)) {
    return alone(!status ? "it logged none" : `its run log is ${status.state || "unreadable"}, not running this pass`);
  }
  const queuePath = path.join(ledgersRoot, "queue.json");
  if (await readSmall(queuePath, RECORD_LIMIT) !== null) return alone("a queue is already there");
  const since = ledger.record.run === "since" || status.passes.some(({ runs }) => Array.isArray(runs) && runs.some(({ kind }) => kind === "since"));
  const startedAt = validTime(status.startedAt) ? status.startedAt : ledger.record.start;
  const queue = {
    schema: PASS_QUEUE_SCHEMA,
    // Genesis's queue id: `queue-`, the UTC time to the second and 4 hex digits (here from the run, so a retry agrees).
    id: `queue-${new Date(startedAt).toISOString().replace(/[-:]|\.\d+/gu, "")}${sha256Hex(`${label}\0${startedAt}`).slice(0, 4)}`,
    request: String(status.request || ""),
    scope: since ? "since-last" : "whole",
    verify: "end",
    items: status.passes.map(({ id, state, seenThrough }) => id === ledger.pass ? { pass: id, state: "running", runId: run.runId }
      : state === "settled" ? { pass: id, state: "finished", runId: null, recordCommit: seenThrough?.id || null }
        : state === "skipped" ? { pass: id, state: "abandoned", runId: null } : { pass: id, state: "queued", runId: null })
  };
  return { queue, update: { filePath: queuePath, original: null, contents: JSON.stringify(queue, null, 2) + "\n" } };
}

/**
 * One chat's changes: each open ledger's, and for the one its plan and request were working, the request driving its
 * run (with its Master pass's queue) and the plan archived; the runs' records apart, for the caller to publish last.
 */
async function chatChanges(chat, { sourceRoot, warn, info, now }) {
  const updates = [];
  const runs = [];
  for (const open of chat.ledgers.open) {
    const changes = await ledgerChanges(open, { sourceRoot, warn, info, label: chat.label });
    updates.push(...changes.updates);
    if (open === chat.ledgers.bound) {
      if (open.plan) updates.push(...await archiveChanges(open.plan, now));
      const saved = await chatRequest(chat, warn);
      const master = saved?.request.task === MASTER_PASS ? await masterQueue(chat, open, changes.run, { sourceRoot, warn }) : null;
      if (master) {
        changes.run.queueId = master.queue.id;
        updates.push(master.update);
      }
      const { pass, title, runId, startCommit, queueId } = changes.run;
      const passRun = { pass, title, runId, startCommit, queueId, master: Boolean(master) };
      if (saved) updates.push(saved.write(carriedRequest(saved.request, passRun)));
      else warn(`${chat.label}: it has no routing request to drive the ${pass} pass's run, so no message carries it on by itself`);
    }
    runs.push({ filePath: changes.runPath, original: null, contents: JSON.stringify(changes.run) + "\n" });
  }
  return { updates, runs };
}

/**
 * Every active and closing session's chats: each one's plans folder, ledgers' folder, routing request's file, label,
 * source, and the state folders its conversion reads (`inputs`).
 */
async function sessionChats(systemRoot) {
  const chats = [];
  for (const projectRuntimeRoot of await listProjectRuntimeRoots(systemRoot)) {
    const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
    const project = path.basename(projectRuntimeRoot);
    for (const [group, root] of [["active", store.paths().activeSessionsRoot], ["closing", store.paths().closingSessionsRoot]]) {
      for (const sessionId of (await folders(root)).filter(isValidVibe64SessionId)) {
        const sessionRoot = path.join(root, sessionId);
        // The ledgers' folder (assistantWorkPlan.js's passLedgerDirectory) and the routing request: in the session's
        // trusted records.
        const trusted = store.paths(sessionId).trustedRecordsRoot;
        const records = trusted || path.join(sessionRoot, "metadata");
        let sourceRoot;
        const source = async () => sourceRoot ??= group !== "active" ? "" : sessionSourcePath({
          sessionId,
          sessionRoot,
          metadata: await store.readMetadataValues(sessionId, ["source_path", "source", "source_path_authority", "source_kind", "source_removed"])
        });
        const label = `${project}/${sessionId}`;
        const plansRoot = path.join(sessionRoot, "plans");
        chats.push({
          label,
          source,
          plansRoot,
          ledgersRoot: path.join(trusted || sessionRoot, "plans", "passes"),
          requestPath: path.join(records, REQUEST_KEY),
          inRecord: false,
          inputs: [records, plansRoot, ...trusted ? [] : [path.join(sessionRoot, "plans", "passes")]]
        });
        if (!trusted) continue;
        for (const id of (await folders(path.join(trusted, "conversations"))).filter((name) => CONVERSATION_ID.test(name))) {
          const chatPlans = path.join(sessionRoot, "conversations", id, "plans");
          chats.push({
            label: `${label} (chat ${id})`,
            source,
            plansRoot: chatPlans,
            ledgersRoot: path.join(trustedConversationFolder(trusted, id), "plans", "passes"),
            requestPath: trustedConversationRecordPath(trusted, id),
            inRecord: true,
            inputs: [trusted, chatPlans]
          });
        }
      }
    }
  }
  return chats;
}

/** Moves an ended ledger's folder, set aside beside it, into its pass's done/ by rename. */
async function finishEndedMove({ from, folder, runId }, warn, label) {
  const done = path.join(folder, "done");
  await mkdir(done, { recursive: true, mode: 0o700 });
  if (await kindOf(done) !== "folder" || await kindOf(path.join(done, runId)) !== "missing") {
    warn(`${label}: ${path.join(done, runId)} is taken, so the ended ledger stays set aside at ${from}`);
    return;
  }
  await rename(from, path.join(done, runId));
}

/**
 * 20261226: each open pass ledger becomes Genesis's open run in its place, driven by its chat's request where that
 * request was working it (a Master pass's as Genesis's queue), its bound plan archived; each ended ledger moves to its
 * pass's done/.
 * @param {object} context the runner's context (systemRoot, apply, backupRoot, report, and its plan for the hand-over)
 */
async function upgradePassRuns(context) {
  const { systemRoot, apply } = context;
  const warn = (message) => context.report("warning", `${message}.`);
  const info = (message) => context.report("info", message);
  const chats = [];
  for (const chat of await sessionChats(systemRoot)) chats.push({ ...chat, ledgers: await chatLedgers({ ...chat, warn }) });
  for (const { label, ledgers } of chats) {
    for (const ended of ledgers.ended) info(`${label}: the ${ended.pass} pass's ended ledger moves to done/${ended.runId}/.`);
    if (ledgers.bound?.plan) info(`${label}: its plan “${ledgers.bound.plan.title}” is archived; the ${ledgers.bound.pass} pass's run goes on without it.`);
  }
  const converting = chats.filter(({ ledgers }) => ledgers.open.length);
  await publishStateUpgradeFiles({
    ...context,
    // What the preparation reads of the state: each converting chat's records, ledgers and plans. The sources it reads
    // (the ticked files' blobs, a Master pass's run log) are outside the state, and every writer is stopped.
    inputs: async () => [...new Set(converting.flatMap(({ inputs }) => inputs))],
    prepareUpdates: async () => {
      const now = new Date().toISOString();
      const updates = [];
      const runs = [];
      for (const chat of converting) {
        const changes = await chatChanges(chat, { sourceRoot: await chat.source(), warn, info, now });
        updates.push(...changes.updates);
        runs.push(...changes.runs);
      }
      // Each run.json last: a run's folder without it is no run (the contract, section 1).
      return [...updates, ...runs];
    }
  });
  if (!apply) return;
  for (const { label, ledgers } of chats) {
    for (const ended of ledgers.ended) {
      const from = path.join(path.dirname(ended.folder), `.moving-${ended.runId}`);
      await rename(ended.folder, from);
      await finishEndedMove({ ...ended, from }, warn, label);
    }
    for (const aside of ledgers.setAside) await finishEndedMove(aside, warn, label);
  }
}

export { upgradePassRuns };
