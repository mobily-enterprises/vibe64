// The project's check records: what each check a host ran checked and how it ended, one record per run, kept for the
// whole project (a workspace's sessions are not walled off from one another), under ONE key of exactly what a check
// checks. Four rules read them, for every check a host runs, whichever session or plan asks:
// - a check that passed is never run again on exactly what it checked: a check with the same key answers that pass
//   and runs nothing, as `jskit verify` runs a check once per tree (the owner, 9 Dec 2026: "if a test has passed, and
//   the code hasn't changed, it must NOT run again");
// - a check that failed, asked again from the same folder of the same checkout with the same command, runs only what
//   failed, as its runner named it (testFileFailures.js in @local/vibe64-genesis; the owner, 9 Dec 2026: "it should only
//   ever redo the test that failed. The full pass will then catch any cross-breakage."). Such a run keeps no pass and
//   is no whole run toward the full test suite, so the check asked again after it passes runs whole once. A report that
//   doesn't name every failure, or names one in a file the check didn't name, runs whole;
// - the plan's final check reruns only what failed too (the owner, 10 Dec 2026: "The sharding only makes sense if then
//   only the failing tests are fixed. Otherwise it's a monumental waste of time."): a part whose last run failed on
//   exactly these inputs runs only its failing files, and so does each failed part when the tree changed since only in
//   the files the failed parts named as failing, everything else in the key as it was; then each other part that passed
//   there, whose runner the runner table knows, keeps that pass (`carried`). A part's run of only what failed that
//   follows a whole run of it completes that run (`completes`): its pass is the part's (consultWhole);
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
import { failedOnly, failedOnlyRun, runnerOf } from "@local/vibe64-genesis/server";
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
// What a whole Verification part's pass keeps of its output: its end, from its first whole line, where its runner's
// end-of-run report is (each part's wall time and slowest files), so a run its pass answers still gives its times.
const REPORT_KEPT_CHARS = 8 * 1024;
// The most of a tree's contents a final check's failed part keeps, for the next one's comparison: past it (a tree with
// thousands of working changes) that part's next run runs as though the tree changed anywhere.
const CONTENTS_KEPT_BYTES = 256 * 1024;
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
 * A checkout and the session's connected copies, each one's content and installed dependencies (the checkout first, its
 * name ""): what the tree's id is made of. Null when one can't be read, or when the copies' records couldn't be
 * (`copies` null).
 * @param {{ root: string, copies?: { name: string, path?: string, root?: string }[] | null }} tree
 */
async function treeContentsOf({ root, copies = [] }) {
  if (!root || !Array.isArray(copies)) return null;
  try {
    const roots = [{ name: "", root }, ...copies.map((copy) => ({ name: copy.name, root: copy.root || copy.path }))];
    return await Promise.all(roots.map(async ({ name, root: checkout }) => ({
      name,
      ...await checkoutContent(checkout),
      dependencies: await installedDependencies(checkout)
    })));
  } catch {
    return null;
  }
}

const treeIdOf = (checkouts) => (checkouts ? sha256(JSON.stringify({ schema: SCHEMA, checkouts })) : null);

/**
 * A checkout and the session's connected copies as one id (treeContentsOf). Null when one can't be read.
 * @param {{ root: string, copies?: { name: string, path?: string, root?: string }[] | null }} tree
 * @returns {Promise<string | null>}
 */
async function treeIdentityOf(tree) {
  return treeIdOf(await treeContentsOf(tree));
}

/**
 * The entries of the tree `head` among `paths` (from the repository's top at `top`), each as a checkout's content names
 * a changed file: its content id, " executable" after it for an executable, or its mode first for anything else.
 */
async function headFiles(top, head, paths) {
  const found = {};
  if (!head || paths.size === 0) return found;
  for (const entry of (await gitText(top, ["ls-tree", "-r", "-z", head])).split("\0")) {
    const tab = entry.indexOf("\t");
    const file = entry.slice(tab + 1);
    if (tab < 0 || !paths.has(file)) continue;
    const [mode, , id] = entry.slice(0, tab).split(" ");
    found[file] = mode === "100644" ? id : mode === "100755" ? `${id} executable` : `${mode} ${id}`;
  }
  return found;
}

/**
 * What changed in the checkout at `root` between two of its tree contents (treeContentsOf): the paths, from its
 * repository's top, whose content differs (HEAD's tree with the working changes over it, by Git's content ids). Null when
 * anything else differs (a connected copy, the installed dependencies, the `.env` files) or Git can't read either tree.
 */
async function changedPaths(root, then, now) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const [was, is] = [then?.[0], now?.[0]];
  if (!was || !is || was.name !== "" || is.name !== "" || !same(then.slice(1), now.slice(1))) return null;
  if (was.dependencies !== is.dependencies || !same(was.envFiles, is.envFiles)) return null;
  const top = (await gitText(root, ["rev-parse", "--show-toplevel"])).trim();
  const paths = new Set([...Object.keys(was.changes), ...Object.keys(is.changes)]);
  if (was.head !== is.head) {
    if (!was.head || !is.head) return null;
    const diff = await gitText(top, ["diff", "--name-only", "-z", "--no-renames", was.head, is.head]);
    for (const file of diff.split("\0").filter(Boolean)) paths.add(file);
  }
  const before = await headFiles(top, was.head, paths);
  const after = is.head === was.head ? before : await headFiles(top, is.head, paths);
  const content = (tree, inHead, file) => (Object.hasOwn(tree.changes, file) ? tree.changes[file] : inHead[file] || "deleted");
  return [...paths].filter((file) => !same(content(was, before, file), content(is, after, file))).sort();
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

/**
 * A duration for a person: tenths of a second under two minutes, else whole minutes and seconds
 * (rounded as one number, never "2 min 60 s").
 */
function seconds(ms) {
  if (ms < 120_000) return `${(ms / 1000).toFixed(1)} s`;
  const whole = Math.round(ms / 1000);
  return `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

/** A run's output's last REPORT_KEPT_CHARS, from their first whole line. */
function endOf(output) {
  if (output.length <= REPORT_KEPT_CHARS) return output;
  const end = output.slice(-REPORT_KEPT_CHARS);
  return end.slice(end.indexOf("\n") + 1);
}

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
// A check's rerun identity: the same command from the same folder of the same checkout, whatever it holds.
const rerunOf = async (treeRoot, folder, argv) =>
  sha256(JSON.stringify({ schema: SCHEMA, tree: await realpath(treeRoot).catch(() => treeRoot), folder, argv: argv.map(String) }));
// Its command's identity, from that folder of any checkout.
const namedOf = (folder, argv) => sha256(JSON.stringify({ schema: SCHEMA, folder, argv: argv.map(String) }));
// A record of exactly what `key` checks: a run of it, or a whole entry's run asked another way.
const keyed = (record, key) => record.key === key || record.entryKey === key;
// A record that is a pass: a run that passed, of only what failed only when it completed a final check's part.
const passes = (record) => record.exit === 0 && (!record.narrowed || Boolean(record.completes));

/**
 * What a failed final-check part runs instead of its whole self: the files its last run (`failed`) named as failing,
 * when that run was a whole run of the part or followed one (`whole`, which a pass of these completes) and the part's
 * runner takes them (failedOnlyRun: never a runner the table doesn't know or a command with operands of its own); else
 * null, to run it whole. A runner that names failing tests reruns their files.
 * @param {{ command: string[] }} part
 * @param {object} failed its last run's record
 * @param {Record<string, string>} scripts
 * @param {boolean} changedSince the tree changed since, only in failing files
 */
function finalNarrowing(part, failed, scripts, changedSince) {
  const whole = failed.narrowed ? failed.narrowed.whole : failed.runId;
  const files = failed.failing?.files || [];
  if (!whole || files.length === 0) return null;
  if (!failedOnlyRun({ argv: part.command, scripts, failing: failed.failing, changed: files, whole: true })) return null;
  const why = changedSince ? "Since then only failing test files changed, so the rest of the part's pass stands"
    : "The rest of the part passed already";
  return {
    files,
    after: failed.runId,
    whole,
    line: `rerunning only ${which(files.length, "test file")} that failed in its last run (check ${failed.runId}): ` +
      `${files.join(" ")}. ${why}, so a pass of these completes it.`
  };
}

/**
 * What a failed sharded final-check part (a host that split it into shards, each its own check, keeps `shards` on its
 * answer: `{ k, n, exit }`) runs instead of its whole self when its report named no files: only the shards that failed,
 * each with the n it ran with, which a host never splits again (another n would be other tests); null when none is
 * known to have failed. Never the whole suite for one failed shard (plan item 15, 16 Dec 2026).
 * @param {object} failed its last run's record
 */
function shardNarrowing(failed) {
  const whole = failed.narrowed ? failed.narrowed.whole : failed.runId;
  const shards = Array.isArray(failed.shards) ? failed.shards : [];
  const failing = shards.filter((shard) => shard.exit !== 0).map((shard) => shard.k);
  const n = shards[0]?.n;
  if (!whole || failing.length === 0 || !Number.isSafeInteger(n)) return null;
  return {
    files: [],
    shards: { n, failed: failing },
    after: failed.runId,
    whole,
    line: `rerunning only ${failing.length === 1 ? "shard" : "shards"} ${failing.join(", ")} of ${n}, which failed in its last run ` +
      `(check ${failed.runId}). The rest of the part passed already, so a pass of ${failing.length === 1 ? "it" : "them"} completes it.`
  };
}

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
      // Only a part's newest record is compared with (consultWhole's `failed`): an older one drops its tree's contents.
      const newest = new Set();
      const records = [record, ...kept].slice(0, RECORDS_KEPT).map((entry) => {
        const first = !newest.has(entry.rerun);
        newest.add(entry.rerun);
        if (first || !entry.contents) return entry;
        const { contents: _contents, ...rest } = entry;
        return rest;
      });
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
    const rerun = await rerunOf(treeRoot, folder, command);
    const named = namedOf(folder, command);
    if (folder === null) return { key: null, rerun, named, folder, tree: null, values: null, contents: null };
    const copies = await Promise.resolve().then(() => copiesOf(session)).catch(() => null);
    const [contents, values] = await Promise.all([
      treeContentsOf({ root: treeRoot, copies }),
      environment(session).catch(() => null)
    ]);
    const tree = treeIdOf(contents);
    return { key: keyOf({ argv: command, folder, tree, values, toolset }), rerun, named, folder, tree, values, contents };
  }

  /** The pass of exactly what `key` checks (a run of it, or a whole entry's run asked another way), or null. */
  async function passOf(key) {
    if (!key) return null;
    return (await readRecords()).find((record) => keyed(record, key) && passes(record)) || null;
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
   *   failed (never a run before a plan item's change; the plan's final check asks consultWhole); command: its runner's command before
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
   * Before the plan's final check: each of its parts (a Verification entry, run from the checkout's root), by label, with
   * its `key` and its pass (`answer`), the files it runs instead of its whole self (`narrow`: `files`, the `line` that
   * says so, the failed run it follows `after`, and the whole run a pass of them completes, `whole`), or `run`. A part
   * whose last run failed on exactly these inputs runs only what failed. So does each failed part when the tree changed
   * since their last runs only in the files those runs named as failing, by content, everything else in their keys as it
   * was (folder, command, Development Env, installed dependencies, connected copies); then each other part that passed
   * on that tree, whose runner the runner table knows (a lint or a type check reads every file), keeps that pass: it is
   * answered and recorded as carried over (`carried`). Anything else, or what can't be read, runs as before: a part's
   * pass on these inputs answers it, and the rest run whole.
   * @param {{ session: object, cwd: string, treeRoot: string }} check
   * @param {{ label: string, argv: string[], command: string[] }[]} parts argv: the entry as declared; command: its
   *   runner's command before any files (its Test files entry, else argv)
   * @returns {Promise<Record<string, { key: string | null, answer?: object, narrow?: object, run?: true }>>}
   */
  async function consultWhole(check, parts) {
    const inputs = await inputsOf({ ...check, argv: [] });
    const kept = await readRecords();
    const scripts = await packageScripts(check.cwd);
    const keyAt = (argv, tree) => keyOf({ argv, folder: inputs.folder, tree, values: inputs.values });
    const passAt = (key) => (key && kept.find((record) => keyed(record, key) && passes(record))) || null;
    const facts = await Promise.all(parts.map(async (part) => {
      const rerun = await rerunOf(check.treeRoot, inputs.folder, part.argv);
      const key = keyAt(part.argv, inputs.tree);
      const last = kept.find((record) => record.rerun === rerun);
      return { ...part, rerun, key, pass: passAt(key), failed: last && last.exit !== 0 ? last : null };
    }));
    const elsewhere = facts.filter((part) => !part.pass && part.failed && part.failed.key !== part.key);
    const since = elsewhere.length > 0 ? await changedOnlyFailing(check, inputs, elsewhere, keyAt).catch(() => null) : null;
    const answers = {};
    for (const part of facts) {
      const { label, key, pass, failed } = part;
      const sameInputs = Boolean(key) && failed?.key === key;
      const narrow = failed && (sameInputs || (since && failed.tree === since))
        ? finalNarrowing(part, failed, scripts, !sameInputs) || shardNarrowing(failed) : null;
      // A part that passed on the tree it carries over from, whose runner the table knows: a lint reads every file.
      const testRunner = Boolean(runnerOf({ argv: part.command, scripts }));
      const earlier = !pass && !failed && since && key && testRunner ? passAt(keyAt(part.argv, since)) : null;
      answers[label] = pass ? { answer: pass, key }
        : narrow ? { narrow, key }
          : earlier ? { answer: await carry(part, earlier, since, inputs), key } : { run: true, key };
    }
    return answers;
  }

  /**
   * The tree the failed parts' last runs (`failed`, on other inputs) failed on, when it changed since only in the files
   * those runs named as failing that are still files, compared by content, and everything else in their keys is as it
   * was; else null.
   */
  async function changedOnlyFailing(check, inputs, failed, keyAt) {
    const { tree } = failed[0].failed;
    const contents = failed.find(({ failed: last }) => last.contents)?.failed.contents;
    if (!tree || !contents || !inputs.contents) return null;
    if (failed.some(({ argv, failed: last }) => last.tree !== tree || last.key !== keyAt(argv, tree))) return null;
    const changed = await changedPaths(check.treeRoot, contents, inputs.contents);
    if (!changed) return null;
    const failing = await failingPaths(check.cwd, failed.flatMap(({ failed: last }) => last.failing?.files || []));
    return changed.every((file) => failing.has(file)) ? tree : null;
  }

  /** Records `pass`, a part's on the tree it is carried over from, as its pass on these inputs too. */
  async function carry(part, pass, from, inputs) {
    return saveRecord({
      kind: "check-run",
      key: part.key,
      rerun: part.rerun,
      named: namedOf(inputs.folder, part.argv),
      tree: inputs.tree,
      argv: part.argv.map(String),
      command: pass.command,
      counts: pass.counts ?? null,
      exit: 0,
      runId: pass.runId,
      at: new Date().toISOString(),
      carried: { from: pass.runId, tree: from }
    });
  }

  /**
   * After a check ran to its exit: its record, a pass when it passed on inputs still as they were at the `key` it was
   * asked under, with what failed when it failed (from its output, or `failing` given), and a warning when it took
   * noticeably longer than its command's last pass in the same place.
   * @param {{ session: object, argv: string[], cwd: string, treeRoot: string, key?: string | null, toolset?: string }} check
   * @param {{ command: string, counts?: object | null, exit: number, runId: string, output?: string, durationMs?: number,
   *   where?: string, narrowed?: object | null, runnerCommand?: string[], failing?: object | null, entry?: string[],
   *   quick?: { label: string }, failureCap?: number, keepsTree?: boolean, shards?: object[] }} run narrowed: the narrowing it ran, whose
   *   `whole` (a final check's, consultWhole) makes its pass complete that whole run's; entry: the Verification entry a
   *   whole run is of, as declared, when it was asked otherwise (through a managed runner), counted only for a run from its
   *   checkout's root; quick: the project's quick check, which the next one asks as this one ran; failureCap: the failure
   *   limit the host ran it with; keepsTree: a final check's part, whose failure keeps the tree's contents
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
      files: run.narrowed.files || [],
      ...(run.narrowed.whole ? { whole: run.narrowed.whole } : {})
    } : null;
    // A sharded part's shards, each with its n and exit, which the next final check reruns only the failed of.
    const shards = Array.isArray(run.shards) ? run.shards.map(({ k, n, exit }) => ({ k, n, exit })) : null;
    // A final check's part that ran only what failed after a whole run of it: its pass completes that run's.
    const completes = narrowed?.whole && run.exit === 0 && key ? { after: narrowed.whole } : null;
    // A whole Verification part's pass (the host ran it with the failure limit, never a check of named files) keeps its
    // runner's end-of-run report, which a check its pass answers prints (12 Dec 2026: a plan's measurement before its
    // changes, answered by the previous plan's final check, had no times).
    const report = run.exit === 0 && !narrowed && Number.isSafeInteger(run.failureCap) && typeof run.output === "string" && run.output
      ? endOf(run.output) : "";
    // A final check's failed part keeps its tree's contents, so the next one can tell what changed since (consultWhole).
    const contents = run.keepsTree && run.exit !== 0 && key && JSON.stringify(inputs.contents).length <= CONTENTS_KEPT_BYTES
      ? inputs.contents : null;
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
      // The session that ran it: a pass finished on its focused tests names its session's checks (focusedRef).
      ...(check.session?.sessionId ? { sessionId: String(check.session.sessionId) } : {}),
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
      ...(completes ? { completes } : {}),
      ...(failing ? { failing } : {}),
      ...(shards ? { shards } : {}),
      ...(contents ? { contents } : {}),
      ...(report ? { report } : {})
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
      return key && records.some((kept) => keyed(kept, key) && passes(kept));
    });
  }

  return Object.freeze({
    consult,
    consultWhole,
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
  const where = await filePaths(cwd, files);
  const found = [...new Set(Object.values(where))];
  const ids = found.length > 0 ? await contentIds(cwd, found).catch(() => ({})) : {};
  return Object.fromEntries(files.map((file) => [file, (where[file] && ids[where[file]]) || ""]));
}

/**
 * The failing files (named from the check's folder `cwd`) that are files there now, as paths from its repository's top,
 * as a tree's contents name them (changedPaths).
 */
async function failingPaths(cwd, files) {
  const prefix = (await gitText(cwd, ["rev-parse", "--show-prefix"])).trim();
  const found = new Set();
  for (const file of Object.values(await filePaths(cwd, files))) {
    if ((await lstat(path.join(cwd, file)).catch(() => null))?.isFile()) found.add(path.posix.join(prefix, file));
  }
  return found;
}

/** Where each of `files` is in `cwd`, as fileIds looks for it; a file it can't find has no entry. */
async function filePaths(cwd, files) {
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
  return where;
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
