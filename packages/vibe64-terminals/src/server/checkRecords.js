// The project's check records: what each check a host ran checked and how it ended, one record per run, kept for the
// whole project (a workspace's sessions are not walled off from one another), under ONE key of exactly what a check
// checks. Three rules read them, for every check a host runs, whichever session or plan asks:
// - a check that passed is never run again on exactly what it checked: a check with the same key answers that pass
//   and runs nothing, as `jskit verify` runs a check once per tree (the owner, 9 Dec 2026: "if a test has passed, and
//   the code hasn't changed, it must NOT run again");
// - a check that failed, asked again from the same folder of the same checkout with the same command, runs only what
//   failed, as its runner named it (testFileFailures.js in @local/vibe64-genesis; the owner, 9 Dec 2026: "it should only
//   ever redo the test that failed. The full pass will then catch any cross-breakage."). Such a run keeps no pass and
//   is no whole run toward the full test suite, so the check asked again after it passes runs whole once. A report that
//   doesn't name every failure runs whole;
// - a check that takes noticeably longer than its last pass of the same command says so, naming both times (warn only).
//
// The key: the check's command as asked, its files included; its folder in its checkout (the session's source, or a
// checkout inside it the check runs from); that checkout's and each connected copy's content (treeIdentityOf: HEAD's
// tree, and every file Git reports changed or untracked by its content and mode, a link as its target, a repository
// inside it as its own content) and installed dependencies (npm's own record, node_modules/.package-lock.json); and a
// digest of the session's Development Env values, never kept. Where `jskit verify` keys only a checkout with no working
// changes, a check keys them by their content, since a session's checks run on its working tree. The tree's part of
// the key is the plan's "same tree" too (planItemChecks.js's treeIdentity). A folder outside its checkout, or a checkout
// Git can't read, has no key: its check runs and keeps no pass.
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { failedOnly, failedOnlyRun } from "@local/vibe64-genesis/server";
import { serializeByKey, writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";

const SCHEMA = "vibe64.check-key.v1";
// The newest records kept: a project's checks of a few days.
const RECORDS_KEPT = 2000;
// Paths per Git call, well under any command line's limit.
const PATHS_PER_CALL = 200;
const GIT_TIMEOUT_MS = 60_000;
const STATUS_BUFFER_BYTES = 64 * 1024 * 1024;
// A run is noticeably longer than its last pass when it took over half as long again and over 30 s more. The same
// suite in the same place varies by well under half its time from run to run (a busy machine, cold caches); under 30 s
// of difference, a container's start or a cold cache alone can make a short check half as long again with nothing grown.
const GROWTH_RATIO = 1.5;
const GROWTH_MS = 30_000;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const recordsUpdates = new Map();

function git(root, args) {
  // No optional locks: reading the status never rewrites the checkout's index.
  return runSourceCommand("git", ["--no-optional-locks", "-C", root, ...args], {
    cwd: root, gitSafeDirectories: [root], maxBuffer: STATUS_BUFFER_BYTES, runtimes: ["git"], timeout: GIT_TIMEOUT_MS
  });
}

async function gitText(root, args) {
  const result = await git(root, args);
  if (!result.ok) throw new Error(`Git could not read ${root}.`);
  return result.stdout;
}

/** Each path `git status --porcelain=v2 -z --no-renames` reports changed, unmerged or untracked, sorted. */
function reportedPaths(status) {
  const paths = [];
  for (const field of status.split("\0")) {
    if (field.startsWith("1 ")) paths.push(field.split(" ").slice(8).join(" "));
    else if (field.startsWith("u ")) paths.push(field.split(" ").slice(10).join(" "));
    else if (field.startsWith("? ")) paths.push(field.slice(2));
  }
  return [...new Set(paths)].sort();
}

/**
 * What a checkout holds now: its HEAD's tree, and each changed or untracked file by its content and mode ("deleted" for
 * one that is gone, a link as its target, a repository inside it as its own content).
 * @param {string} root
 */
async function checkoutContent(root) {
  const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"])).stdout?.trim() || "";
  const paths = reportedPaths(await gitText(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"]));
  const changes = {};
  const files = [];
  for (const file of paths) {
    const where = path.join(root, file);
    const info = await lstat(where).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error)));
    if (!info) {
      changes[file] = "deleted";
    } else if (info.isSymbolicLink()) {
      changes[file] = `link ${await readlink(where)}`;
    } else if (info.isDirectory()) {
      changes[file] = await checkoutContent(where);
    } else {
      files.push(file);
      changes[file] = info.mode & 0o111 ? " executable" : "";
    }
  }
  for (let index = 0; index < files.length; index += PATHS_PER_CALL) {
    const group = files.slice(index, index + PATHS_PER_CALL);
    const ids = (await gitText(root, ["hash-object", "--no-filters", "--", ...group])).trim().split("\n");
    group.forEach((file, at) => {
      changes[file] = `${ids[at]}${changes[file]}`;
    });
  }
  return { head, changes };
}

/** A checkout's installed dependencies: npm's record of what it installed there, or "none". */
async function installedDependencies(root) {
  const record = await readFile(path.join(root, "node_modules", ".package-lock.json")).catch(() => null);
  return record ? sha256(record) : "none";
}

/**
 * A checkout and the session's connected copies as one id: each one's content and installed dependencies. Null when one
 * can't be read.
 * @param {{ root: string, copies?: { name: string, path?: string, root?: string }[] }} tree
 * @returns {Promise<string | null>}
 */
async function treeIdentityOf({ root, copies = [] }) {
  if (!root) return null;
  try {
    const roots = [{ name: "", root }, ...copies.map((copy) => ({ name: copy.name, root: copy.root || copy.path }))];
    const checkouts = await Promise.all(roots.map(async ({ name, root: checkout }) => ({
      name,
      ...await checkoutContent(checkout),
      dependencies: await installedDependencies(checkout)
    })));
    return sha256(JSON.stringify({ schema: SCHEMA, checkouts }));
  } catch {
    return null;
  }
}

/** The Development Env values as a digest: what a check sees of them, never the values. */
function environmentDigest(values = {}) {
  const settings = Object.entries(values).map(([name, value]) => [name, String(value)]).sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(settings));
}

/**
 * The key of exactly what a check checks, from its command as asked, its folder, its tree's id and the Development Env
 * values; null without a tree or values.
 */
function keyOf({ argv, folder, tree, values }) {
  if (!tree || !values || folder === null) return null;
  return sha256(JSON.stringify({ schema: SCHEMA, argv: argv.map(String), folder, tree, development: environmentDigest(values) }));
}

/** The check's folder in its checkout, POSIX, or null when it is outside it. */
async function folderIn(treeRoot, cwd) {
  try {
    const folder = path.relative(await realpath(treeRoot), await realpath(cwd));
    if (folder === ".." || folder.startsWith(`..${path.sep}`) || path.isAbsolute(folder)) return null;
    return folder.split(path.sep).join("/") || ".";
  } catch {
    return null;
  }
}

const seconds = (ms) => (ms >= 120_000 ? `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s` : `${(ms / 1000).toFixed(1)} s`);

/** The growth warning for a run of `durationMs` against its command's last pass, or "". */
function growthWarning(durationMs, pass) {
  if (!Number.isFinite(durationMs) || !Number.isFinite(pass?.durationMs) || pass.durationMs <= 0) return "";
  if (durationMs <= pass.durationMs * GROWTH_RATIO || durationMs - pass.durationMs <= GROWTH_MS) return "";
  const where = pass.where ? ` on ${pass.where}` : "";
  return `this run took ${seconds(durationMs)}, over half as long again as its last pass (${seconds(pass.durationMs)}${where}, check ` +
    `${pass.runId}, ${pass.at}): something it runs may have grown slow.`;
}

const which = (count, noun) => (count === 1 ? `the 1 ${noun}` : `the ${count} ${noun}s`);

/**
 * The project's check records over its state root, and the session facts a key needs.
 * @param {{ stateRoot: () => Promise<string>, environment: (session: object) => Promise<Record<string, string>>,
 *   copiesOf: (session: object) => { name: string, path: string }[] }} dependencies
 */
function createCheckRecords({ stateRoot, environment, copiesOf }) {
  async function recordsPath() {
    return path.join(await stateRoot(), "checks", "check-runs.json");
  }

  async function readRecords() {
    try {
      const parsed = JSON.parse(await readFile(await recordsPath(), "utf8"));
      return Array.isArray(parsed?.records) ? parsed.records.filter((record) => record?.kind === "check-run") : [];
    } catch {
      return [];
    }
  }

  async function saveRecord(record) {
    const filePath = await recordsPath();
    return serializeByKey(recordsUpdates, filePath, async () => {
      const records = [record, ...await readRecords()].slice(0, RECORDS_KEPT);
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await writeFileAtomic(filePath, JSON.stringify({ schemaVersion: 1, records }) + "\n");
      return record;
    });
  }

  /**
   * What identifies a check: its key (null when it has none), its rerun identity (the same command from the same folder
   * of the same checkout, whatever it holds), the identity of its command (any tree) and its tree's id.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string }} check
   */
  async function inputsOf({ session, argv, cwd, treeRoot }) {
    const folder = await folderIn(treeRoot, cwd);
    const command = argv.map(String);
    const rerun = sha256(JSON.stringify({ schema: SCHEMA, tree: await realpath(treeRoot).catch(() => treeRoot), folder, argv: command }));
    const named = sha256(JSON.stringify({ schema: SCHEMA, folder, argv: command }));
    if (folder === null) return { key: null, rerun, named, tree: null };
    const [tree, values] = await Promise.all([
      treeIdentityOf({ root: treeRoot, copies: copiesOf(session) }),
      environment(session).catch(() => null)
    ]);
    return { key: keyOf({ argv: command, folder, tree, values }), rerun, named, tree, values };
  }

  /** The pass of exactly what `key` checks, or null. */
  async function passOf(key) {
    if (!key) return null;
    return (await readRecords()).find((record) => record.key === key && record.exit === 0 && !record.narrowed) || null;
  }

  /** The failing files whose content changed since the run that failed (a location's line may have moved). */
  async function changedSince(failing, cwd) {
    const files = Object.keys(failing.ids || {});
    if (files.length === 0) return [];
    const now = await fileIds(cwd, files);
    return files.filter((file) => now[file] !== failing.ids[file]);
  }

  /**
   * Before a check runs: its pass (`answer`), or what it runs instead of its whole self because its last run failed
   * (`narrow`: `runArgv`, the command that runs only what failed, and the line that says so), else `run`. `key` goes back
   * with the run's record, which keeps a pass only when its inputs are still what they were.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string, narrowable?: boolean, command?: string[],
   *   filter?: string[], files?: string[] }} check narrowable: whether its runner may run only what failed (never the
   *   plan's final check, nor a run before a plan item's change); command: its runner's command before any files
   */
  async function consult(check) {
    const inputs = await inputsOf(check);
    const pass = await passOf(inputs.key);
    if (pass) return { answer: pass, key: inputs.key };
    const narrow = check.narrowable && Array.isArray(check.command) ? await narrowing(check, inputs) : null;
    return narrow ? { narrow, key: inputs.key } : { run: true, key: inputs.key };
  }

  async function narrowing({ cwd, command, filter = [], files = [] }, inputs) {
    const last = (await readRecords()).find((record) => record.rerun === inputs.rerun);
    if (!last || last.exit === 0 || !last.failing) return null;
    const failing = { ...last.failing };
    const named = files.map(String);
    // A check of named files reruns only those of them that failed; one whose every named file failed runs as asked.
    if (!failing.tests && named.length > 0) {
      failing.files = failing.files.filter((file) => named.some((name) => samePath(name, file)));
      if (failing.files.length === 0 || failing.files.length >= named.length) return null;
    }
    const scripts = await packageScripts(cwd);
    const plan = failedOnlyRun({ argv: command, scripts, failing, changed: await changedSince(failing, cwd), filter });
    if (!plan) return null;
    const shown = failing.tests || failing.files;
    const end = "the plan's final check, or this check asked again once this run passes.";
    const line = failing.tests
      ? `rerunning only ${which(shown.length, "test")} that failed last time (check ${last.runId}): ${shown.join(" ")}. All of its tests run once at the end: ${end}`
      : named.length > 0
        ? `rerunning only ${which(shown.length, "test file")} of ${named.length} that failed last time (check ${last.runId}): ${shown.join(" ")}. The whole set runs once at the end: ${end}`
        : `rerunning only ${which(shown.length, "test file")} that failed last time (check ${last.runId}): ${shown.join(" ")}. The whole check runs once at the end: ${end}`;
    return { runArgv: plan.runArgv, after: last.runId, ...(failing.tests ? { tests: failing.tests } : {}), files: failing.files, line };
  }

  /**
   * After a check ran to its exit: its record, a pass when it passed on inputs still as they were at `key`, with what
   * failed when it failed (from its output, or `failing` given), and a warning when it took noticeably longer than its
   * command's last pass in the same place.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string, key?: string | null }} check
   * @param {{ command: string, counts?: object | null, exit: number, runId: string, output?: string, durationMs?: number,
   *   where?: string, narrowed?: object | null, runnerCommand?: string[], failing?: object | null, entry?: string[] }} run
   *   entry: the Verification entry a whole run is of, as declared, when it was asked otherwise (through a managed runner)
   */
  async function record(check, run) {
    const inputs = await inputsOf(check);
    // Inputs that changed while it ran (an edit during the run) are not what passed.
    const key = check.key === undefined || check.key === inputs.key ? inputs.key : null;
    let failing = run.failing ?? null;
    if (!failing && run.exit !== 0 && typeof run.output === "string" && Array.isArray(run.runnerCommand)) {
      const scripts = await packageScripts(check.cwd);
      failing = failedOnly({ argv: run.runnerCommand, scripts, output: run.output, cwd: check.cwd, exit: run.exit, asked: check.argv });
    }
    if (failing) failing = { ...failing, ids: await fileIds(check.cwd, failing.files || []) };
    const narrowed = run.narrowed ? {
      after: run.narrowed.after,
      ...(run.narrowed.tests ? { tests: run.narrowed.tests } : {}),
      files: run.narrowed.files || []
    } : null;
    const records = await readRecords();
    const lastPass = records.find((kept) => kept.named === inputs.named && kept.exit === 0 && !kept.narrowed &&
      Number.isFinite(kept.durationMs) && (kept.where || "") === (run.where || ""));
    const saved = await saveRecord({
      kind: "check-run",
      key,
      rerun: inputs.rerun,
      named: inputs.named,
      tree: inputs.tree,
      ...(Array.isArray(run.entry) && key ? { entryKey: keyOf({ argv: run.entry, folder: ".", tree: inputs.tree, values: inputs.values }) } : {}),
      command: run.command,
      counts: run.counts ?? null,
      exit: run.exit,
      runId: run.runId,
      at: new Date().toISOString(),
      ...(Number.isFinite(run.durationMs) ? { durationMs: run.durationMs } : {}),
      ...(run.where ? { where: run.where } : {}),
      ...(narrowed ? { narrowed } : {}),
      ...(failing ? { failing } : {})
    });
    const warning = narrowed ? "" : growthWarning(run.durationMs, lastPass);
    return warning ? { ...saved, warning } : saved;
  }

  /** Whether each of `argv`s (whole Verification entries, as declared) passed on `tree` with `values`, from the check's root. */
  async function entriesPassed(tree, values, entries) {
    const records = await readRecords();
    return entries.every((argv) => {
      const key = keyOf({ argv, folder: ".", tree, values });
      return key && records.some((kept) => (kept.key === key || kept.entryKey === key) && kept.exit === 0 && !kept.narrowed);
    });
  }

  return Object.freeze({
    consult,
    entriesPassed,
    inputsOf,
    passOf,
    readRecords,
    record
  });
}

const samePath = (a, b) => path.posix.normalize(String(a).replaceAll("\\", "/")).replace(/^\.\//u, "") ===
  path.posix.normalize(String(b).replaceAll("\\", "/")).replace(/^\.\//u, "");

/** Each file's content id in `cwd`, "" for one Git can't read. */
async function fileIds(cwd, files) {
  const ids = {};
  for (const file of files) {
    const result = await git(cwd, ["hash-object", "--no-filters", "--", file]).catch(() => ({ ok: false }));
    ids[file] = result.ok ? result.stdout.trim() : "";
  }
  return ids;
}

/** The scripts of package.json in the check's folder, for a runner's command that is a package manager's script. */
async function packageScripts(cwd) {
  try {
    const { scripts } = JSON.parse(await readFile(path.join(cwd, "package.json"), "utf8"));
    return scripts && typeof scripts === "object" ? scripts : {};
  } catch {
    return {};
  }
}

export { createCheckRecords, environmentDigest, growthWarning, keyOf, treeIdentityOf };
