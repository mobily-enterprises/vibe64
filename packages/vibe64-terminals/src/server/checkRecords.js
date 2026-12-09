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
//   doesn't name every failure, or names one in a file the check didn't name, runs whole;
// - a check that takes noticeably longer than its last pass of the same command says so, naming both times (warn only).
//
// The key: the check's command as asked, its files included; its folder in its checkout (the session's source, or a
// checkout inside it the check runs from); that checkout's and each connected copy's content (treeIdentityOf: HEAD's
// tree, every file Git reports changed or untracked by its content and mode, a link as its target, a repository inside
// it as its own content, and the `.env` files at its root, which Git ignores and the app reads) and installed
// dependencies (npm's own record, node_modules/.package-lock.json; other ecosystems' lockfiles are tracked files, so in
// its content already); the Node.js that runs Vibe64 and the host's tool set where the host names it; and a digest of the
// session's Development Env values, never kept. A pass is the Env's: another session with other values never gets it.
// Where `jskit verify` keys only a checkout with no working changes, a check keys them by their content, since a
// session's checks run on its working tree. The tree's part of the key is the plan's "same tree" too
// (planItemChecks.js's treeIdentity). A folder outside its checkout, a checkout Git can't read, or connected copies
// whose records can't be read have no key: the check runs and keeps no pass. Nor does a run reported without the key it
// was asked under, or whose inputs changed while it ran.
//
// The records file (`checks/check-runs.json` in the project's state) is written under the project's lock across
// processes, by atomic replacement; one that can't be read is moved aside, with a warning, never replaced unseen.
// Records of the checks before these (named-checks.json, and a host's own) are not read: each check runs once more.
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { failedOnly, failedOnlyRun } from "@local/vibe64-genesis/server";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { runProjectOperationExclusive } from "@local/vibe64-project/server/projectSourceMutationLock";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";

const SCHEMA = "vibe64.check-key.v2";
// The newest records kept: a project's checks of a few days.
const RECORDS_KEPT = 2000;
// What a failed run's record keeps of what failed: past FAILING_TESTS_KEPT tests only their files, past
// FAILING_FILES_KEPT files nothing, so the check runs whole (that many failures is no rerun of a few).
const FAILING_TESTS_KEPT = 100;
const FAILING_FILES_KEPT = 50;
// Paths per Git call, well under any command line's limit.
const PATHS_PER_CALL = 200;
const GIT_TIMEOUT_MS = 60_000;
const STATUS_BUFFER_BYTES = 64 * 1024 * 1024;
const RECORDS_LOCK = "check-runs.lock";
// A records file moved aside because it couldn't be read is kept this long, for whoever looks into why.
const UNREADABLE_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
// A run is noticeably longer than its last pass when it took over half as long again and over 30 s more. The same
// suite in the same place varies by well under half its time from run to run (a busy machine, cold caches); under 30 s
// of difference, a container's start or a cold cache alone can make a short check half as long again with nothing grown.
const GROWTH_RATIO = 1.5;
const GROWTH_MS = 30_000;
// The `.env` files at a checkout's root, which an app reads and Git usually ignores.
const ENV_FILE = /^\.env(?:\..+)?$/u;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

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

/** Git's content ids of `files` (paths from `root`, each a file), in Git calls of PATHS_PER_CALL. */
async function contentIds(root, files) {
  const ids = {};
  for (let index = 0; index < files.length; index += PATHS_PER_CALL) {
    const group = files.slice(index, index + PATHS_PER_CALL);
    const found = (await gitText(root, ["hash-object", "--no-filters", "--", ...group])).trim().split("\n");
    group.forEach((file, at) => {
      ids[file] = found[at];
    });
  }
  return ids;
}

/**
 * What a checkout holds now: its HEAD's tree, each changed or untracked file by its content and mode ("deleted" for one
 * that is gone, a link as its target, a repository inside it as its own content), and the `.env` files at `root`. Git
 * reports paths from the repository's top level, which `root` may be inside.
 * @param {string} root
 */
async function checkoutContent(root) {
  const top = (await gitText(root, ["rev-parse", "--show-toplevel"])).trim();
  const head = (await git(top, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"])).stdout?.trim() || "";
  const paths = reportedPaths(await gitText(top, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames"]));
  const changes = {};
  const files = [];
  for (const file of paths) {
    const where = path.join(top, file);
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
  const ids = await contentIds(top, files);
  for (const file of files) changes[file] = `${ids[file]}${changes[file]}`;
  // An .env file that is a link is keyed by what it links to: the app reads that.
  const envFiles = [];
  for (const name of (await readdir(root)).filter((entry) => ENV_FILE.test(entry)).sort()) {
    const where = path.join(root, name);
    const info = await stat(where).catch(() => null);
    if (!info) envFiles.push([name, "unreadable"]);
    else if (info.isFile()) envFiles.push([name, sha256(await readFile(where))]);
  }
  return { head, changes, envFiles };
}

/** A checkout's installed dependencies: npm's record of what it installed there, or "none". */
async function installedDependencies(root) {
  const record = await readFile(path.join(root, "node_modules", ".package-lock.json")).catch(() => null);
  return record ? sha256(record) : "none";
}

/**
 * A checkout and the session's connected copies as one id: each one's content and installed dependencies. Null when one
 * can't be read, or when the copies' records couldn't be (`copies` null).
 * @param {{ root: string, copies?: { name: string, path?: string, root?: string }[] | null }} tree
 * @returns {Promise<string | null>}
 */
async function treeIdentityOf({ root, copies = [] }) {
  if (!root || !Array.isArray(copies)) return null;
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
 * The key of exactly what a check checks, from its command as asked, its folder, its tree's id, the Development Env
 * values, the Node.js that runs Vibe64 and the host's tool set (when the host names it); null without a tree or values.
 */
function keyOf({ argv, folder, tree, values, toolset = "" }) {
  if (!tree || !values || folder === null) return null;
  return sha256(JSON.stringify({
    schema: SCHEMA,
    argv: argv.map(String),
    folder,
    tree,
    development: environmentDigest(values),
    node: process.version,
    toolset: String(toolset || "")
  }));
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
const plainPath = (file) => path.posix.normalize(String(file).replaceAll("\\", "/")).replace(/^\.\//u, "");
// A failing file as its runner printed it is a named file when it is that file, or its end (Playwright prints a file
// from its test folder, a check names it from its own).
const sameFile = (named, failing) => plainPath(named) === plainPath(failing) || plainPath(named).endsWith(`/${plainPath(failing)}`);

// The project's quick check in a checkout, by the checkout's place.
const quickOf = async (treeRoot) => sha256(JSON.stringify({ schema: SCHEMA, quick: await realpath(treeRoot).catch(() => treeRoot) }));

/** What a failed run's record keeps of what failed (FAILING_TESTS_KEPT, FAILING_FILES_KEPT), or null to run it whole. */
function keptFailing(failing) {
  if (!failing || failing.files.length > FAILING_FILES_KEPT) return null;
  if (failing.tests && failing.tests.length > FAILING_TESTS_KEPT) {
    return failing.files.length > 0 ? { runner: failing.runner, files: failing.files } : null;
  }
  return failing;
}

/**
 * The project's check records over its state root, and the session facts a key needs.
 * @param {{ stateRoot: () => Promise<string>, environment: (session: object) => Promise<Record<string, string>>,
 *   copiesOf: (session: object) => { name: string, path: string }[] | null, warn?: (text: string) => void }} dependencies
 *   copiesOf: null (or a throw) when the session's connected copies can't be read; warn: told when the records file
 *   can't be read and is moved aside
 */
function createCheckRecords({ stateRoot, environment, copiesOf, warn = (text) => process.emitWarning(text) }) {
  async function recordsPath() {
    return path.join(await stateRoot(), "checks", "check-runs.json");
  }

  /** The records file as it is: its records, and its text when it can't be read (`unreadable`). */
  async function readRecordsFile() {
    const filePath = await recordsPath();
    let text;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { filePath, records: [], unreadable: null };
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed?.records)) {
        return { filePath, records: parsed.records.filter((record) => record?.kind === "check-run"), unreadable: null };
      }
    } catch {
      // Not JSON: unreadable below.
    }
    return { filePath, records: [], unreadable: text };
  }

  /** The records, none while the file can't be read (the next record, under the lock, moves it aside). */
  async function readRecords() {
    return (await readRecordsFile()).records;
  }

  /**
   * Under the records lock: moves an unreadable records file aside when it still holds the text that couldn't be read,
   * with a warning naming where it went, and removes such files moved aside over UNREADABLE_KEPT_MS ago.
   */
  async function moveAside(filePath, unreadable) {
    if (await readFile(filePath, "utf8").catch(() => null) !== unreadable) return;
    const aside = `${filePath}.unreadable-${Date.now()}`;
    await rename(filePath, aside);
    warn(`Vibe64's check records at ${filePath} could not be read, so they were moved to ${aside} and start again empty.`);
    const folder = path.dirname(filePath);
    const prefix = `${path.basename(filePath)}.unreadable-`;
    for (const name of await readdir(folder)) {
      const at = name.startsWith(prefix) ? Number(name.slice(prefix.length)) : NaN;
      if (Number.isSafeInteger(at) && Date.now() - at > UNREADABLE_KEPT_MS) await rm(path.join(folder, name), { force: true });
    }
  }

  async function saveRecord(record) {
    const root = await stateRoot();
    return runProjectOperationExclusive(root, RECORDS_LOCK, async () => {
      const { filePath, records: kept, unreadable } = await readRecordsFile();
      if (unreadable !== null) await moveAside(filePath, unreadable);
      const records = [record, ...kept].slice(0, RECORDS_KEPT);
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await writeFileAtomic(filePath, JSON.stringify({ schemaVersion: 1, records }) + "\n");
      return record;
    }, {
      operation: "check-records",
      rootErrorCode: "vibe64_check_records_lock_root_invalid",
      rootErrorLabel: "Vibe64's check records",
      timeoutErrorCode: "vibe64_check_records_lock_timeout",
      timeoutErrorMessage: "Vibe64's check records are still being written by another check."
    });
  }

  /**
   * What identifies a check: its key (null when it has none), its rerun identity (the same command from the same folder
   * of the same checkout, whatever it holds), the identity of its command (any tree), its folder, its tree's id and
   * the Development Env values.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string, toolset?: string }} check
   */
  async function inputsOf({ session, argv, cwd, treeRoot, toolset = "" }) {
    const folder = await folderIn(treeRoot, cwd);
    const command = argv.map(String);
    const rerun = sha256(JSON.stringify({ schema: SCHEMA, tree: await realpath(treeRoot).catch(() => treeRoot), folder, argv: command }));
    const named = sha256(JSON.stringify({ schema: SCHEMA, folder, argv: command }));
    if (folder === null) return { key: null, rerun, named, folder, tree: null, values: null };
    const copies = await Promise.resolve().then(() => copiesOf(session)).catch(() => null);
    const [tree, values] = await Promise.all([
      treeIdentityOf({ root: treeRoot, copies }),
      environment(session).catch(() => null)
    ]);
    return { key: keyOf({ argv: command, folder, tree, values, toolset }), rerun, named, folder, tree, values };
  }

  /** The pass of exactly what `key` checks (a run of it, or a whole entry's run asked another way), or null. */
  async function passOf(key) {
    if (!key) return null;
    return (await readRecords()).find((record) => (record.key === key || record.entryKey === key) && record.exit === 0 && !record.narrowed)
      || null;
  }

  /** The failing files whose content changed since the run that failed, or can't be read now or then. */
  async function changedSince(failing, cwd) {
    const files = Object.keys(failing.ids || {});
    if (files.length === 0) return [];
    const now = await fileIds(cwd, files);
    return files.filter((file) => !now[file] || !failing.ids[file] || now[file] !== failing.ids[file]);
  }

  /**
   * Before a check runs: its pass (`answer`), or what it runs instead of its whole self because its last run failed
   * (`narrow`: `runArgv`, the command that runs only what failed, and the line that says so), else `run`. `key` goes back
   * with the run's record, which keeps a pass only when its inputs are still what they were.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string, narrowable?: boolean, command?: string[],
   *   filter?: string[], files?: string[], toolset?: string }} check narrowable: whether its runner may run only what
   *   failed (never the plan's final check, nor a run before a plan item's change); command: its runner's command before
   *   any files (for a whole Verification check, the Stack's Test files entry that runs its tests)
   */
  async function consult(check) {
    const inputs = await inputsOf(check);
    const pass = await passOf(inputs.key);
    if (pass) return { answer: pass, key: inputs.key };
    // Narrowing that fails (a record it can't use) runs the check whole: it never keeps the check from running.
    const narrow = check.narrowable && Array.isArray(check.command) ? await narrowing(check, inputs).catch(() => null) : null;
    return narrow ? { narrow, key: inputs.key } : { run: true, key: inputs.key };
  }

  async function narrowing({ cwd, command, filter = [], files = [] }, inputs) {
    const last = (await readRecords()).find((record) => record.rerun === inputs.rerun);
    if (!last || last.exit === 0 || !last.failing) return null;
    const failing = { ...last.failing };
    const named = files.map(String);
    if (named.length > 0) {
      // A failure in a file the check didn't name (a helper, the code under test) is no file to run alone: it runs whole.
      if (failing.files.some((file) => !named.some((name) => sameFile(name, file)))) return null;
      // A check of files whose every named file failed runs as asked; one whose runner names tests runs only those.
      if (!failing.tests && failing.files.length >= named.length) return null;
    }
    const scripts = await packageScripts(cwd);
    const changed = await changedSince(failing, cwd);
    const plan = failedOnlyRun({ argv: command, scripts, failing, changed, filter, whole: named.length === 0 });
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
   * After a check ran to its exit: its record, a pass when it passed on inputs still as they were at the `key` it was
   * asked under, with what failed when it failed (from its output, or `failing` given), and a warning when it took
   * noticeably longer than its command's last pass in the same place.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string, key?: string | null, toolset?: string }} check
   * @param {{ command: string, counts?: object | null, exit: number, runId: string, output?: string, durationMs?: number,
   *   where?: string, narrowed?: object | null, runnerCommand?: string[], failing?: object | null, entry?: string[],
   *   quick?: { label: string }, failureCap?: number }} run entry: the Verification entry a whole run is of, as declared,
   *   when it was asked otherwise (through a managed runner), counted only for a run from its checkout's root; quick: the
   *   project's quick check, which the next one asks as this one ran; failureCap: the failure limit the host ran it with
   */
  async function record(check, run) {
    const inputs = await inputsOf(check);
    // Without the key it was asked under, or with inputs that changed while it ran (an edit during the run), what passed
    // is not known to be what is there now.
    const key = typeof check.key === "string" && check.key === inputs.key ? inputs.key : null;
    let failing = run.failing ?? null;
    if (!failing && run.exit !== 0 && typeof run.output === "string" && Array.isArray(run.runnerCommand)) {
      const scripts = await packageScripts(check.cwd);
      failing = failedOnly({
        argv: run.runnerCommand,
        scripts,
        output: run.output,
        cwd: check.cwd,
        exit: run.exit,
        asked: check.argv,
        failureCap: run.failureCap,
        // The host's count from the run's whole output, of which `output` may be only the end.
        failedCount: run.counts?.failed
      });
    }
    failing = keptFailing(failing);
    if (failing) failing = { ...failing, ids: await fileIds(check.cwd, failing.files) };
    const narrowed = run.narrowed ? {
      after: run.narrowed.after,
      ...(run.narrowed.tests ? { tests: run.narrowed.tests } : {}),
      files: run.narrowed.files || []
    } : null;
    const records = await readRecords();
    const lastPass = records.find((kept) => kept.named === inputs.named && kept.exit === 0 && !kept.narrowed &&
      Number.isFinite(kept.durationMs) && (kept.where || "") === (run.where || ""));
    // A whole entry's run counts as the entry's only from its checkout's root, where the entry runs as declared.
    const entryKey = Array.isArray(run.entry) && key && inputs.folder === "."
      ? keyOf({ argv: run.entry, folder: ".", tree: inputs.tree, values: inputs.values, toolset: check.toolset })
      : null;
    const saved = await saveRecord({
      kind: "check-run",
      key,
      rerun: inputs.rerun,
      named: inputs.named,
      tree: inputs.tree,
      argv: check.argv.map(String),
      ...(entryKey ? { entryKey } : {}),
      ...(run.quick ? { quick: await quickOf(check.treeRoot), label: String(run.quick.label || "") } : {}),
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

  /** The project's quick check in the checkout at `treeRoot`, as its last run there ran it: `{ argv, label }`, or null. */
  async function lastQuick(treeRoot) {
    const quick = await quickOf(treeRoot);
    const kept = (await readRecords()).find((candidate) => candidate.quick === quick && Array.isArray(candidate.argv));
    return kept ? { argv: kept.argv, label: kept.label || "" } : null;
  }

  /**
   * Whether each of `argv`s (whole Verification entries, as declared) passed on `tree` with `values` (and the host's
   * `toolset`, when it names one), from the checkout's root.
   */
  async function entriesPassed(tree, values, entries, toolset = "") {
    const records = await readRecords();
    return entries.every((argv) => {
      const key = keyOf({ argv, folder: ".", tree, values, toolset });
      return key && records.some((kept) => (kept.key === key || kept.entryKey === key) && kept.exit === 0 && !kept.narrowed);
    });
  }

  return Object.freeze({
    consult,
    entriesPassed,
    inputsOf,
    lastQuick,
    passOf,
    readRecords,
    record
  });
}

/**
 * Each file's content id in `cwd`, "" for one that can't be read. A file that isn't there as named is looked for as the
 * end of exactly one of the checkout's files (Playwright names a file from its test folder).
 */
async function fileIds(cwd, files) {
  const where = {};
  let known = null;
  for (const file of files) {
    const plain = plainPath(file);
    const info = await lstat(path.join(cwd, plain)).catch(() => null);
    if (info?.isFile()) {
      where[file] = plain;
      continue;
    }
    if (known === null) {
      const listed = await git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).catch(() => ({ ok: false }));
      known = listed.ok ? listed.stdout.split("\0").filter(Boolean) : [];
    }
    const candidates = known.filter((candidate) => candidate.endsWith(`/${plain}`));
    if (candidates.length === 1) where[file] = candidates[0];
  }
  const found = [...new Set(Object.values(where))];
  const ids = found.length > 0 ? await contentIds(cwd, found).catch(() => ({})) : {};
  return Object.fromEntries(files.map((file) => [file, (where[file] && ids[where[file]]) || ""]));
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

export { createCheckRecords, environmentDigest, growthWarning, keyOf, sameFile, treeIdentityOf };
