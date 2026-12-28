// Save keeps a finished pass's work as a commit of its own on the saved branch: the session's own commits since the
// saved version that are pass records (made as Genesis finishes the pass, their message ending with its
// "Pass finished: ..." line) each follow a saved commit that holds the pass's work, and only it, the done tree, and
// the record then names that saved commit, as the commit the pass finished at. Update keeps each record's boundary
// too, so the Save after it still splits there. A saved branch whose records name a commit it never had, as Saves
// before 27 Dec 2026 left them, is corrected by the next Save.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { saveSessionWorkDirect } from "../../packages/vibe64-terminals/src/server/sessionWorkSave.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";
import { updateSessionWorkInProcess } from "./sessionWorkUpdateTestHelpers.js";

const RECORD = "Pass finished: Security pass at 1a2b3c4";
const LAST_RUN = "2026-12-27T19:42:00Z";
// A record commit whose message is the one the session's AI recorded for the pass's work, Genesis's line last.
const DESCRIBED_RECORD = `Guard the admin pages\n\nEvery admin route checks the role first.\n\n${RECORD}`;

async function commitFile(source, file, text, message) {
  await mkdir(path.dirname(path.join(source, file)), { recursive: true });
  await writeFile(path.join(source, file), text);
  await git(source, ["add", file]);
  await git(source, ["commit", "-m", message]);
  return git(source, ["rev-parse", "HEAD"]);
}

/** A record file's text as Genesis writes it: keys sorted, two spaces, a newline at the end. */
function recordText(entries) {
  const sorted = (value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
    : value;
  return `${JSON.stringify(sorted(entries), null, 2)}\n`;
}

/**
 * Finishes a pass as genesis-compiler 1.11.3's `pass finish` does: its entry names the done commit (HEAD), and the
 * record is committed alone, "Pass finished: <title> at <short done commit>". Returns the done and record commits.
 */
async function finishPass(source, { file = "genesis/passes.json", entries = null, pass, title }) {
  const done = await git(source, ["rev-parse", "HEAD"]);
  const current = await git(source, ["show", `HEAD:${file}`]).then(JSON.parse, () => ({}));
  const record = await commitFile(source, file, recordText({ ...current, ...(entries || { [pass]: { commit: done, lastRun: LAST_RUN } }) }),
    `Pass finished: ${title} at ${await git(source, ["rev-parse", "--short", done])}`);
  return { done, record };
}

/** The pass record files' entries in a commit of a repository. */
async function savedRecord(repository, commit, file = "genesis/passes.json") {
  return JSON.parse(await git(repository, ["show", `${commit}:${file}`]));
}

/** Whether `commit` is in the history of `branch` in `repository`. */
async function onBranch(repository, commit, branch) {
  return git(repository, ["merge-base", "--is-ancestor", commit, branch]).then(() => true, () => false);
}

/**
 * A project on GitHub (a bare repository on this computer standing in for it) and a session of it, cloned as Vibe64
 * clones one. With `pullRequest`, the session works on pull request 7's head branch, feature/search, in alice/project.
 * `seedMain` adds main's own history after its first commit, before the session starts.
 * @param {import("node:test").TestContext} t
 * @param {{ pullRequest?: boolean, seedMain?: (seed: string) => Promise<void> }} [options]
 */
async function sessionOnGithub(t, { pullRequest = false, seedMain = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-save-pass-finished-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  await git(root, ["init", "--bare", "--initial-branch=main", remote]);
  await git(root, ["clone", remote, seed]);
  await commitFile(seed, "app.txt", "app\n", "initial");
  if (seedMain) await seedMain(seed);
  await git(seed, ["push", "origin", "main"]);
  const branch = pullRequest ? "feature/search" : "main";
  if (pullRequest) {
    await git(seed, ["checkout", "-b", branch]);
    await commitFile(seed, "search.txt", "search\n", "Start search");
    await git(seed, ["push", "origin", branch]);
  }
  const base = await git(seed, ["rev-parse", "HEAD"]);
  const source = path.join(root, "session");
  await git(root, ["clone", "--branch", branch, remote, source]);
  await git(source, ["checkout", "-b", "vibe64/session-1"]);
  await git(source, ["branch", "-D", branch]);
  const url = pullRequest ? "https://github.com/alice/project.git" : remote;
  const session = {
    metadata: {
      base_branch: branch,
      base_commit: base,
      source_path: source,
      ...(pullRequest ? {
        github_pull_request: JSON.stringify({
          baseRepository: "example/project", headBranch: branch, headRepository: "alice/project", number: 7
        })
      } : {})
    },
    sessionId: "session-1",
    sourcePath: source
  };
  const project = {
    githubRepository: { cloneUrl: remote, fullName: "example/project" },
    repository: { defaultBranch: "main", mode: "github" },
    repositoryMode: "github",
    slug: "shop"
  };
  // The pull request's head repository's URL reaches the same bare repository.
  const runCommand = (request) => commandRunner({ ...request, args: request.args.map((arg) => arg === url ? remote : arg) });
  const save = () => saveSessionWorkDirect({ message: "Show search results", project, runCommand, session });
  // Another session's work saved to the branch meanwhile; Update brings it in, and records where the session now is.
  const advance = async (file = "billing.txt") => {
    await git(seed, ["pull", "--quiet", "origin", branch]);
    await commitFile(seed, file, `${path.basename(file, ".txt")}\n`, `Add ${path.basename(file, ".txt")}`);
    await git(seed, ["push", "origin", branch]);
    return git(seed, ["rev-parse", "HEAD"]);
  };
  const update = async () => {
    const updated = await updateSessionWorkInProcess({ project, runCommand, session });
    session.metadata.base_commit = updated.canonicalCommit;
    session.metadata.canonical_commit = updated.canonicalCommit;
    return updated;
  };
  return { advance, base, branch, remote, save, source, update };
}

/** The session's own commits since `from`, oldest first: each one's subject and the files it changes. */
async function sessionCommits(source, from) {
  return savedCommits(source, "HEAD", from);
}

/** The saved branch's commits after `base`, oldest first: each one's subject and the files it changes. */
async function savedCommits(remote, branch, base) {
  const commits = (await git(remote, ["rev-list", "--reverse", `${base}..${branch}`])).split("\n").filter(Boolean);
  return Promise.all(commits.map(async (commit) => ({
    subject: await git(remote, ["log", "-1", "--format=%s", commit]),
    files: (await git(remote, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit])).split("\n").filter(Boolean).sort()
  })));
}

for (const pullRequest of [false, true]) {
  test(`${pullRequest ? "In pull request mode, a" : "A"} Save with work before and after a pass's record makes three saved commits: the pass's work, its record, the later work`, async (t) => {
    const f = await sessionOnGithub(t, { pullRequest });
    await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
    const record = await commitFile(f.source, "genesis/passes.json", "{\"security-pass\":{}}\n", DESCRIBED_RECORD);
    await commitFile(f.source, "src/search.js", "results\n", "Show results");
    await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");

    const saved = await f.save();

    assert.equal(saved.status, "saved");
    const [workCommit, recordCommit, lastCommit] = saved.savedCommits;
    const at = await git(f.source, ["rev-parse", "--short", workCommit]);
    assert.deepEqual(await savedCommits(f.remote, f.branch, f.base), [
      { subject: "Guard the admin pages", files: ["src/guard.js"] },
      { subject: `Pass finished: Security pass at ${at}`, files: ["genesis/passes.json"] },
      { subject: "Show search results", files: ["notes.txt", "src/search.js"] }
    ]);
    // The pass's work carries what the record says it is; the record follows with Genesis's line, at that commit.
    assert.equal(await git(f.remote, ["log", "-1", "--format=%B", workCommit]), "Guard the admin pages\n\nEvery admin route checks the role first.");
    assert.equal(await git(f.remote, ["log", "-1", "--format=%B", recordCommit]), `Pass finished: Security pass at ${at}`);
    assert.equal(await git(f.remote, ["rev-parse", f.branch]), lastCommit);
    assert.equal(saved.saveCommit, lastCommit);
    // The pass's saved commits are its record's tree, on the saved version, and the work commit the one before it.
    assert.equal(await git(f.source, ["rev-parse", `${recordCommit}^{tree}`]), await git(f.source, ["rev-parse", `${record}^{tree}`]));
    assert.equal(await git(f.source, ["rev-parse", `${workCommit}^{tree}`]), await git(f.source, ["rev-parse", `${record}^^{tree}`]));
    assert.equal(await git(f.source, ["rev-parse", `${workCommit}^`]), f.base);
    assert.equal(await git(f.source, ["rev-parse", "HEAD"]), lastCommit);
    assert.equal(await git(f.source, ["status", "--porcelain"]), "");
    if (pullRequest) assert.equal(await git(f.remote, ["rev-parse", "main"]), await git(f.remote, ["rev-parse", `${f.base}^`]));
  });
}

test("a Save whose work ends at a pass's record makes the work's commit, under the session's own message, then the record's", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await commitFile(f.source, "genesis/passes.json", "{\"security-pass\":{}}\n", RECORD);

  const saved = await f.save();

  const at = await git(f.source, ["rev-parse", "--short", saved.savedCommits[0]]);
  assert.deepEqual(await savedCommits(f.remote, f.branch, f.base), [
    { subject: "Guard the admin page", files: ["src/guard.js"] },
    { subject: `Pass finished: Security pass at ${at}`, files: ["genesis/passes.json"] }
  ]);
  assert.equal(saved.savedCommits.at(-1), saved.saveCommit);
});

test("a Save with no pass record folds the session's commits and changes into one saved commit", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");

  const saved = await f.save();

  assert.deepEqual(await savedCommits(f.remote, f.branch, f.base), [
    { subject: "Show search results", files: ["notes.txt", "src/guard.js"] }
  ]);
  assert.deepEqual(saved.savedCommits, [saved.saveCommit]);
});

test("Update keeps a pass's record as a commit of its own on the newer saved version, and leaves the later work uncommitted", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await commitFile(f.source, "genesis/passes.json", "{\"security-pass\":{}}\n", DESCRIBED_RECORD);
  await commitFile(f.source, "src/search.js", "results\n", "Show results");
  await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");
  const newer = await f.advance();

  const updated = await f.update();

  assert.equal(updated.status, "updated");
  assert.deepEqual(await sessionCommits(f.source, newer), [
    { subject: "Guard the admin pages", files: ["genesis/passes.json", "src/guard.js"] }
  ]);
  assert.equal(await git(f.source, ["log", "-1", "--format=%B"]), DESCRIBED_RECORD);
  assert.equal(await git(f.source, ["status", "--porcelain", "--untracked-files=all"]), "?? notes.txt\n?? src/search.js");
  assert.equal(await git(f.source, ["show", "HEAD:billing.txt"]), "billing", "the record commit stands on the newer saved version");

  // The Save after it splits at the record, as it would have without the Update.
  const saved = await f.save();
  assert.deepEqual(await savedCommits(f.remote, "main", newer), [
    { subject: "Guard the admin pages", files: ["src/guard.js"] },
    { subject: `Pass finished: Security pass at ${await git(f.source, ["rev-parse", "--short", saved.savedCommits[0]])}`, files: ["genesis/passes.json"] },
    { subject: "Show search results", files: ["notes.txt", "src/search.js"] }
  ]);
  assert.equal(await git(f.source, ["rev-parse", "HEAD"]), saved.saveCommit);
});

test("Update without a pass record brings the session onto the newer saved version with all its work uncommitted, as ever", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await writeFile(path.join(f.source, "notes.txt"), "not committed yet\n");
  const newer = await f.advance();

  const updated = await f.update();

  assert.equal(updated.status, "updated");
  assert.equal(await git(f.source, ["rev-parse", "HEAD"]), newer);
  assert.equal(await git(f.source, ["status", "--porcelain", "--untracked-files=all"]), "?? notes.txt\n?? src/guard.js");
});

// F83, 27 Dec 2026: Genesis 1.11.3's record names the pass's done commit, which Save rebuilt with a new id, so the
// saved record named a commit the saved branch never had, and the pass's next run since it could not start there.
test("a saved pass record names the saved commit that holds its done tree, in its file and its message", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await commitFile(f.source, "src/roles.js", "roles\n", "Check roles");
  const { done } = await finishPass(f.source, { pass: "security-pass", title: "Security pass" });
  await commitFile(f.source, "src/search.js", "results\n", "Show results");

  const saved = await f.save();

  const [workCommit, recordCommit, lastCommit] = saved.savedCommits;
  assert.equal(saved.saveCommit, lastCommit);
  // The work commit carries the done tree, and the session's own messages for that work.
  assert.equal(await git(f.remote, ["rev-parse", `${workCommit}^{tree}`]), await git(f.source, ["rev-parse", `${done}^{tree}`]));
  assert.equal(await git(f.remote, ["log", "-1", "--format=%B", workCommit]), "Guard the admin page\n\nCheck roles");
  // The record, in its commit and in every later one, names that commit, which main has.
  for (const commit of [recordCommit, lastCommit]) {
    assert.deepEqual(await savedRecord(f.remote, commit), { "security-pass": { commit: workCommit, lastRun: LAST_RUN } });
  }
  assert.equal(await onBranch(f.remote, workCommit, "main"), true);
  // Only the id changes: the file is as Genesis writes it, to its last newline.
  assert.equal(Number(await git(f.remote, ["cat-file", "-s", `${recordCommit}:genesis/passes.json`])),
    Buffer.byteLength(recordText({ "security-pass": { commit: workCommit, lastRun: LAST_RUN } })));
  assert.equal(await git(f.remote, ["log", "-1", "--format=%B", recordCommit]),
    `Pass finished: Security pass at ${await git(f.remote, ["rev-parse", "--short", workCommit])}`);
  // The session is on the saved commit, its record file as main's.
  assert.equal(await git(f.source, ["rev-parse", "HEAD"]), lastCommit);
  assert.equal(await git(f.source, ["status", "--porcelain"]), "");
});

// Genesis 1.12.1: a pass entry is `{ commit, lastRun, verified }`, `verified` the done commit when the whole
// Verification held, else null, and its record commit's message ends "(focused tests only)" or "(verified at <short>)".
// Save names the saved commit in both, and keeps the ending.
test("a 1.12.1 pass record names the saved commit in its verified field and its message's ending, focused or verified", async (t) => {
  for (const verified of [false, true]) {
    const f = await sessionOnGithub(t);
    await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
    await commitFile(f.source, "src/roles.js", "roles\n", "Check roles");
    const done = await git(f.source, ["rev-parse", "HEAD"]);
    const short = await git(f.source, ["rev-parse", "--short", done]);
    await finishPass(f.source, { entries: { "security-pass": { commit: done, lastRun: LAST_RUN, verified: verified ? done : null } },
      title: "Security pass" });
    await git(f.source, ["commit", "-q", "--amend", "-m",
      `Pass finished: Security pass at ${short} ${verified ? `(verified at ${short})` : "(focused tests only)"}`]);

    const saved = await f.save();

    const [workCommit, recordCommit] = saved.savedCommits;
    assert.notEqual(workCommit, done, "Save folds the work into a commit of its own");
    const savedShort = await git(f.remote, ["rev-parse", "--short", workCommit]);
    assert.deepEqual(await savedRecord(f.remote, recordCommit),
      { "security-pass": { commit: workCommit, lastRun: LAST_RUN, verified: verified ? workCommit : null } });
    assert.equal(await git(f.remote, ["log", "-1", "--format=%B", recordCommit]),
      `Pass finished: Security pass at ${savedShort} ${verified ? `(verified at ${savedShort})` : "(focused tests only)"}`);
  }
});

// Genesis 1.12.1's first record in a project converts its older record: the record commit writes genesis/passes.json
// and removes genesis/passes-added.json. It is a record commit all the same: the pass's work is saved before it, and the
// removal goes with the record, never with the work.
test("a record commit that also removes genesis/passes-added.json is the record, the work saved before it", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "genesis/passes-added.json", recordText({ review: { lastRun: LAST_RUN } }), "An older record");
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await commitFile(f.source, "src/roles.js", "roles\n", "Check roles");
  const done = await git(f.source, ["rev-parse", "HEAD"]);
  await git(f.source, ["rm", "-q", "genesis/passes-added.json"]);
  await finishPass(f.source, { entries: { review: { lastRun: LAST_RUN, commit: done }, "security-pass": { commit: done, lastRun: LAST_RUN, verified: null } },
    title: "Security pass" });

  const saved = await f.save();

  const [workCommit] = saved.savedCommits;
  assert.equal(saved.savedCommits.length, 2, "the work, then the record");
  assert.deepEqual(await savedCommits(f.remote, "main", workCommit), [
    { subject: `Pass finished: Security pass at ${await git(f.remote, ["rev-parse", "--short", workCommit])}`,
      files: ["genesis/passes-added.json", "genesis/passes.json"] }
  ]);
});

test("a Save with only a pass's record names the commit main already had as the record's parent", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  const first = await f.save();
  const { done } = await finishPass(f.source, { pass: "security-pass", title: "Security pass" });
  assert.equal(done, first.saveCommit);

  const saved = await f.save();

  assert.deepEqual(saved.savedCommits, [saved.saveCommit]);
  assert.deepEqual(await savedCommits(f.remote, "main", first.saveCommit), [
    { subject: `Pass finished: Security pass at ${await git(f.remote, ["rev-parse", "--short", first.saveCommit])}`, files: ["genesis/passes.json"] }
  ]);
  assert.deepEqual(await savedRecord(f.remote, "main"), { "security-pass": { commit: first.saveCommit, lastRun: LAST_RUN } });
});

test("a pass record Update rebuilt on newer saved work names the saved commit of its work, which has that newer work", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await finishPass(f.source, { pass: "security-pass", title: "Security pass" });
  const newer = await f.advance();
  await f.update();

  const saved = await f.save();

  const [workCommit, recordCommit] = saved.savedCommits;
  assert.deepEqual(await savedCommits(f.remote, "main", newer), [
    { subject: "Show search results", files: ["src/guard.js"] },
    { subject: `Pass finished: Security pass at ${await git(f.remote, ["rev-parse", "--short", workCommit])}`, files: ["genesis/passes.json"] }
  ]);
  assert.deepEqual(await savedRecord(f.remote, recordCommit), { "security-pass": { commit: workCommit, lastRun: LAST_RUN } });
  assert.equal(await onBranch(f.remote, workCommit, "main"), true);
});

test("a Master pass's records name each pass's own saved work commit, and the Master pass the last pass's", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  await finishPass(f.source, { pass: "security-pass", title: "Security pass" });
  await commitFile(f.source, "src/labels.js", "labels\n", "Clearer labels");
  const ux = await finishPass(f.source, { pass: "ux-pass", title: "User experience pass" });
  // Genesis 1.12.0 records the Master pass alone at the queue's end, its entry at the last pass's done commit, in the one
  // record file, at HEAD (the last pass's record).
  const masterRun = "2026-12-27T20:00:00Z";
  await finishPass(f.source, { entries: { "master-pass": { commit: ux.done, lastRun: masterRun, passes: ["security-pass", "ux-pass"] } },
    title: "Master pass" });
  await git(f.source, ["commit", "-q", "--amend", "-m",
    `Pass finished: Master pass at ${await git(f.source, ["rev-parse", "--short", ux.record])}`]);

  const saved = await f.save();

  const [securityWork, securityRecord, uxWork, uxRecord, masterRecord] = saved.savedCommits;
  assert.equal(saved.savedCommits.length, 5);
  assert.equal(saved.saveCommit, masterRecord);
  assert.deepEqual(await savedRecord(f.remote, securityRecord), { "security-pass": { commit: securityWork, lastRun: LAST_RUN } });
  assert.deepEqual(await savedRecord(f.remote, "main"), {
    "security-pass": { commit: securityWork, lastRun: LAST_RUN },
    "ux-pass": { commit: uxWork, lastRun: LAST_RUN },
    "master-pass": { commit: uxWork, lastRun: masterRun, passes: ["security-pass", "ux-pass"] }
  });
  // The Master record follows the last pass's record with no work between: its "at" names that record's saved commit.
  assert.equal(await git(f.remote, ["log", "-1", "--format=%s", masterRecord]),
    `Pass finished: Master pass at ${await git(f.remote, ["rev-parse", "--short", uxRecord])}`);
  // The UX pass's work commit is its done tree, but for the security pass's entry, which names its saved commit now.
  const differs = await git(f.source, ["diff", "--name-only", ux.done, uxWork]);
  assert.ok(["", "genesis/passes.json"].includes(differs), differs);
  assert.deepEqual(await savedRecord(f.remote, uxWork), { "security-pass": { commit: securityWork, lastRun: LAST_RUN } });
});

// Saves before F83 left records naming the session's done commit: one squashed with the pass's work into the record's
// saved commit, one saved alone after its work. The next Save corrects both, first, and only once.
test("a Save corrects main's pass records that name a commit main never had, once, before the session's work", async (t) => {
  const lost = { data: "7e3cfb2".padEnd(40, "1"), ux: "8551a02e3".padEnd(40, "2") };
  let squashed = "";
  let dataWork = "";
  const f = await sessionOnGithub(t, {
    seedMain: async (seed) => {
      await commitFile(seed, "src/labels.js", "labels\n", "Clearer labels");
      await writeFile(path.join(seed, "src/forms.js"), "forms\n");
      await mkdir(path.join(seed, "genesis"), { recursive: true });
      await writeFile(path.join(seed, "genesis/passes.json"), recordText({ "ux-pass": { commit: lost.ux, lastRun: LAST_RUN } }));
      await git(seed, ["add", "-A"]);
      await git(seed, ["commit", "-m", "Pass finished: User experience pass at 8551a02e3"]);
      squashed = await git(seed, ["rev-parse", "HEAD"]);
      dataWork = await commitFile(seed, "src/rows.js", "rows\n", "Fewer row reads");
      await commitFile(seed, "genesis/passes.json", recordText({
        "data-pass": { commit: lost.data, lastRun: LAST_RUN },
        "ux-pass": { commit: lost.ux, lastRun: LAST_RUN }
      }), "Pass finished: Data pass at 7e3cfb2");
    }
  });
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");

  const saved = await f.save();

  const [correction, work] = saved.savedCommits;
  assert.equal(saved.savedCommits.length, 2);
  assert.deepEqual(await savedCommits(f.remote, "main", f.base), [
    { subject: "Pass records name commits this branch has", files: ["genesis/passes.json"] },
    { subject: "Show search results", files: ["src/guard.js"] }
  ]);
  // The squashed record's own commit holds the UX pass's done tree but for the record; the data pass's work commit
  // holds the data pass's done tree.
  const corrected = { "data-pass": { commit: dataWork, lastRun: LAST_RUN }, "ux-pass": { commit: squashed, lastRun: LAST_RUN } };
  assert.deepEqual(await savedRecord(f.remote, correction), corrected);
  assert.deepEqual(await savedRecord(f.remote, work), corrected);
  const message = await git(f.remote, ["log", "-1", "--format=%B", correction]);
  assert.match(message, new RegExp(`- data-pass: ${lost.data.slice(0, 12)} is now ${await git(f.remote, ["rev-parse", "--short", dataWork])}`, "u"));
  assert.match(message, new RegExp(`- ux-pass: ${lost.ux.slice(0, 12)} is now ${await git(f.remote, ["rev-parse", "--short", squashed])}`, "u"));

  // Once corrected, the next Save corrects nothing.
  await commitFile(f.source, "src/search.js", "results\n", "Show results");
  const next = await f.save();
  assert.deepEqual(next.savedCommits, [next.saveCommit]);
  assert.deepEqual(await savedRecord(f.remote, "main"), corrected);
});

// F83, 27 Dec 2026: a session merged main into itself (its pass's run was open, so Update waited); Update rebuilt that
// merge on the newer saved version, and Save published a merge of main into main, titled with the merge's message.
test("a session that merged saved work into itself, then updated, saves its work with no merge of the saved branch", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  const merged = await f.advance();
  await git(f.source, ["fetch", "--quiet", "origin"]);
  await git(f.source, ["merge", "--no-ff", "-m", `Merge main (${merged.slice(0, 9)}) into the session`, "origin/main"]);
  const newer = await f.advance("invoices.txt");

  await f.update();
  const saved = await f.save();

  assert.equal(await git(f.remote, ["rev-list", "--merges", `${f.base}..main`]), "");
  assert.deepEqual(await savedCommits(f.remote, "main", newer), [{ subject: "Show search results", files: ["src/guard.js"] }]);
  assert.equal(saved.saveCommit, await git(f.remote, ["rev-parse", "main"]));
});

test("a session that merged the saved version into itself saves its work as one commit, not that merge", async (t) => {
  const f = await sessionOnGithub(t);
  await commitFile(f.source, "src/guard.js", "guarded\n", "Guard the admin page");
  const merged = await f.advance();
  await git(f.source, ["fetch", "--quiet", "origin"]);
  await git(f.source, ["merge", "--no-ff", "-m", `Merge main (${merged.slice(0, 9)}) into the session`, "origin/main"]);

  const saved = await f.save();

  assert.deepEqual(saved.savedCommits, [saved.saveCommit]);
  assert.equal(await git(f.remote, ["rev-list", "--merges", `${f.base}..main`]), "");
  assert.deepEqual(await savedCommits(f.remote, "main", merged), [{ subject: "Show search results", files: ["src/guard.js"] }]);
});
