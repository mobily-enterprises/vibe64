// The editor's check of a repository's Git config and layout before each of its own Git commands
// (gitRepositoryConfigCheck.js) starts Git twice; on an unchanged repository it reads them once and keeps them
// (gitRepositoryReadsKept.js; 25 Dec 2026, editorLoad.unit.test.js: at 10 busy sessions those reads held the editor's
// event loop, and plan reads took 12 s). Every change that decides them is refused at the very next command: a program
// in the repository's config, an include whose file appears only later (under `~user/`, kept for none), a file an include's link
// leads to, a branch switch that brings in an includeIf.onbranch file in a reftable repository, a config rewritten in
// place at the same size and times, a `.git` that leads elsewhere, and a change while Git read is never kept as the
// answer from before it; nor is it once a link on the way to a work tree's Git folder leads elsewhere, or a nested
// repository's Git folder loses what makes it one, so Git finds the repository above. A config file or include that is a FIFO (a new text at every open) is refused outright, and one
// too large to read whole is never read whole, and keeps no answer; and file names with line breaks never make two states'
// stamps alike.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { chmod, cp, link as hardLink, mkdir, mkdtemp, open, readFile, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { refuseEditorGitRepositoryConfig } from "../../packages/vibe64-execution/src/server/env/gitRepositoryConfigCheck.js";

const execFileAsync = promisify(execFile);
const NO_PERSON_GIT_CONFIG_ENV = Object.freeze({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
const REFUSED = { code: "vibe64_command_git_repository_config_refused" };
const PROGRAM_CONFIG = '[filter "planted"]\n\tclean = /tmp/planted\n';
const NOT_REGULAR = { code: REFUSED.code, message: /not a regular file/u };

async function git(cwd, args) {
  return (await execFileAsync("git", args, { cwd, env: { ...process.env, ...NO_PERSON_GIT_CONFIG_ENV } })).stdout.trim();
}

/**
 * A session's source, another repository beside it, and the Git the check starts counted: a `git` first on this
 * process's PATH (where the check finds Git) that logs each check read and runs the real one; `changeAfterConfigRead`
 * has the next config read's Git append text to a file once it printed, as a session's change landing while Git read.
 */
async function world(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-git-reads-kept-"));
  const realGit = (await execFileAsync("sh", ["-c", "command -v git"])).stdout.trim();
  const bin = path.join(root, "bin");
  const log = path.join(root, "git.log");
  const change = path.join(root, "change");
  await mkdir(bin);
  await writeFile(path.join(bin, "git"), [
    "#!/bin/sh",
    `echo "$*" >> '${log}'`,
    "out=$(mktemp)",
    `'${realGit}' "$@" > "$out"; code=$?`,
    `case "$*" in *"config --list"*) if [ -f '${change}' ]; then cat '${change}.text' >> "$(cat '${change}')"; rm '${change}'; fi;; esac`,
    "cat \"$out\"; rm -f \"$out\"; exit $code",
    ""
  ].join("\n"));
  await chmod(path.join(bin, "git"), 0o755);
  const pathBefore = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${pathBefore}`;
  t.after(async () => {
    process.env.PATH = pathBefore;
    await rm(root, { force: true, recursive: true });
  });
  const repository = async (folder) => {
    await mkdir(folder, { recursive: true });
    await git(folder, ["init", "-q", "-b", "main"]);
    return folder;
  };
  const source = await repository(path.join(root, "sessions", "session-1", "source"));
  const other = await repository(path.join(root, "canonical"));
  /** The check before the editor's `git status` in the source, or in `cwd`. */
  const check = (cwd = source) => refuseEditorGitRepositoryConfig(
    { request: { command: "git", purpose: "source", args: ["status"], cwd } },
    { ...NO_PERSON_GIT_CONFIG_ENV, PATH: process.env.PATH }
  );
  /** How many times the check started Git so far (its config and layout reads, never the test's own Git). */
  const reads = async () => (await readFile(log, "utf8").catch(() => "")).split("\n")
    .filter((line) => /(?:^|\s)(?:config --list|rev-parse --path-format)/u.test(line)).length;
  const changeAfterConfigRead = async (file, text) => {
    await writeFile(`${change}.text`, text);
    await writeFile(change, file);
  };
  return { changeAfterConfigRead, check, other, reads, root, source };
}

/** A FIFO at `file` that a writer opens and closes again and again, so each Git that opens it reads an empty file. */
async function servedFifo(file) {
  await execFileAsync("mkfifo", [file]);
  const writer = spawn("sh", ["-c", 'while :; do : > "$1"; done', "sh", file], { stdio: "ignore" });
  return () => writer.kill("SIGKILL");
}

test("on an unchanged repository the check reads its config and layout once, then keeps them", async (t) => {
  const { check, reads } = await world(t);
  await check();
  await check();
  const confirmed = await reads();
  // One read of the config and one of the layout: the first read proves itself, its files the same from before Git
  // ran to after, so the next command reads nothing.
  assert.equal(confirmed, 2);
  // Writes to /dev/null, the global config the editor's Git reads, change its times and nothing it holds.
  for (let index = 0; index < 20; index += 1) {
    await writeFile("/dev/null", "output\n");
    await check();
  }
  assert.equal(await reads(), confirmed);
});

test("a kept answer is never used once the repository's config names a program", async (t) => {
  const { check, reads, source } = await world(t);
  for (let index = 0; index < 3; index += 1) await check();
  const kept = await reads();
  await git(source, ["config", "filter.planted.clean", "/tmp/planted"]);
  await assert.rejects(check(), REFUSED);
  assert.ok(await reads() > kept);
});

test("an include whose file is not there yet is refused as soon as the file names a program", async (t) => {
  const { check, root, source } = await world(t);
  const included = path.join(root, "sessions", "session-1", "included.gitconfig");
  await git(source, ["config", "include.path", included]);
  for (let index = 0; index < 3; index += 1) await check();
  await writeFile(included, "[filter \"planted\"]\n\tclean = /tmp/planted\n");
  await assert.rejects(check(), REFUSED);
});

test("a .git that leads to another repository is refused at the next command after a kept answer", async (t) => {
  const { check, other, source } = await world(t);
  for (let index = 0; index < 3; index += 1) await check();
  await rm(path.join(source, ".git"), { force: true, recursive: true });
  await writeFile(path.join(source, ".git"), `gitdir: ${path.join(other, ".git")}\n`);
  await assert.rejects(check(), REFUSED);
});

test("a config changed while Git read it is never kept as the answer from before the change", async (t) => {
  const { changeAfterConfigRead, check, source } = await world(t);
  // The first read, which would prove itself: the config names a program only once Git printed it.
  await changeAfterConfigRead(path.join(source, ".git", "config"), '[filter "planted"]\n\tclean = /tmp/planted\n');
  await check();
  await assert.rejects(check(), REFUSED);
});

test("commands that arrive together in one folder start one read, and each uses it only once it is proven", async (t) => {
  const { check, reads } = await world(t);
  // As an editor's burst of writes after it starts: ten commands in the same source at once, nothing kept yet.
  await Promise.all(Array.from({ length: 10 }, () => check()));
  assert.equal(await reads(), 2);
});

test("commands that arrive while a read runs read anew when that read finds a change, and are refused", async (t) => {
  const { changeAfterConfigRead, check, reads, source } = await world(t);
  await changeAfterConfigRead(path.join(source, ".git", "config"), '[filter "planted"]\n\tclean = /tmp/planted\n');
  const first = check();
  // Started while the first read runs, they wait for it, find nothing proven, and read the changed config themselves.
  const waiting = Array.from({ length: 3 }, () => assert.rejects(check(), REFUSED));
  await first;
  await Promise.all(waiting);
  assert.ok(await reads() > 2);
});

test("an include that is a link is refused once the file it leads to names a program", async (t) => {
  const { check, root, source } = await world(t);
  const target = path.join(root, "sessions", "session-1", "target.gitconfig");
  const link = path.join(root, "sessions", "session-1", "link.gitconfig");
  await writeFile(target, "[core]\n\tquotepath = false\n");
  await symlink(target, link);
  await git(source, ["config", "include.path", link]);
  for (let index = 0; index < 3; index += 1) await check();
  // The link is as it was; the file it leads to is written in place.
  await writeFile(target, PROGRAM_CONFIG);
  await assert.rejects(check(), REFUSED);
});

test("a branch switch in a reftable repository is refused once includeIf.onbranch brings in a program", async (t) => {
  const { check, root, source } = await world(t);
  await rm(path.join(source, ".git"), { force: true, recursive: true });
  await git(source, ["init", "-q", "-b", "main", "--ref-format=reftable"]);
  const included = path.join(root, "sessions", "session-1", "other.gitconfig");
  await writeFile(included, PROGRAM_CONFIG);
  await git(source, ["config", "includeIf.onbranch:other.path", included]);
  for (let index = 0; index < 3; index += 1) await check();
  // reftable keeps HEAD's branch in reftable/, and leaves its HEAD file as it was.
  await git(source, ["symbolic-ref", "HEAD", "refs/heads/other"]);
  await assert.rejects(check(), REFUSED);
});

test("an include under ~user/ keeps no answer, since its file may appear in that user's home", async (t) => {
  const { check, reads, source } = await world(t);
  // Git reads it from the user's home in the system's user list, where a test may not write: the check keeps no answer
  // that a file appearing there would change, so it reads Git's config again at every command.
  const { username } = os.userInfo();
  await git(source, ["config", "include.path", `~${username}/.v64-git-reads-kept-${process.pid}.gitconfig`]);
  for (let index = 0; index < 3; index += 1) await check();
  const before = await reads();
  await check();
  assert.ok(await reads() > before);
});

test("a repository config that is a FIFO is refused, though the text it served the check names nothing", async (t) => {
  const { check, source } = await world(t);
  const config = path.join(source, ".git", "config");
  await rm(config);
  const stop = await servedFifo(config);
  try {
    await assert.rejects(check(), NOT_REGULAR);
  } finally {
    stop();
  }
});

test("an include made a FIFO after a kept answer is refused, though the text it served the check names nothing", async (t) => {
  const { check, root, source } = await world(t);
  const included = path.join(root, "sessions", "session-1", "included.gitconfig");
  await writeFile(included, "[core]\n\tquotepath = false\n");
  await git(source, ["config", "include.path", included]);
  for (let index = 0; index < 3; index += 1) await check();
  await rm(included);
  const stop = await servedFifo(included);
  try {
    await assert.rejects(check(), NOT_REGULAR);
  } finally {
    stop();
  }
});

test("a config rewritten in place at the same size, its times put back, is refused once it names a program", async (t) => {
  const { check, source } = await world(t);
  const config = path.join(source, ".git", "config");
  // A key of the same length as a filter's, which names no program.
  await git(source, ["config", "filtex.planted.clean", "/tmp/planted"]);
  for (let index = 0; index < 3; index += 1) await check();
  const before = await stat(config);
  const text = (await readFile(config, "utf8")).replace("[filtex ", "[filter ");
  const handle = await open(config, "r+");
  try {
    await handle.write(text, 0, "utf8");
  } finally {
    await handle.close();
  }
  await utimes(config, before.atime, before.mtime);
  await assert.rejects(check(), REFUSED);
});

/**
 * Runs `work` with node:fs's synchronous reads (the check's stamps) counted, and returns the most bytes one of them read
 * from a file of `size` or more: what a read of the whole file would be.
 */
async function largestRead(work) {
  const { readFileSync, readSync } = fs;
  let largest = 0;
  const counted = (bytes) => {
    largest = Math.max(largest, bytes);
    return bytes;
  };
  fs.readSync = (...args) => counted(readSync(...args));
  fs.readFileSync = (...args) => {
    const read = readFileSync(...args);
    counted(read.length);
    return read;
  };
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    Object.assign(fs, { readFileSync, readSync });
    syncBuiltinESMExports();
  }
  return largest;
}

test("a link on the way to a work tree's Git folder that leads to another one is refused at the next command", async (t) => {
  const { check, root, source } = await world(t);
  // The source as a linked work tree, its .git naming its Git folder through a link in the source.
  const first = path.join(root, "first");
  await rename(path.join(source, ".git"), first);
  const worktree = path.join(first, "worktrees", "w");
  await mkdir(worktree, { recursive: true });
  await writeFile(path.join(worktree, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(worktree, "commondir"), "../..\n");
  await writeFile(path.join(worktree, "gitdir"), `${path.join(source, ".git")}\n`);
  const link = path.join(source, "lnk");
  await symlink(worktree, link);
  await writeFile(path.join(source, ".git"), `gitdir: ${link}\n`);
  for (let index = 0; index < 3; index += 1) await check();
  // A copy of its repository that names a program, and the link pointed at the copy's work tree.
  const second = path.join(root, "second");
  await cp(first, second, { recursive: true });
  await writeFile(path.join(second, "config"), PROGRAM_CONFIG, { flag: "a" });
  await rm(link);
  await symlink(path.join(second, "worktrees", "w"), link);
  await assert.rejects(check(), REFUSED);
});

test("two states whose file names carry line breaks never share a stamp: a config that names a program is refused", async (t) => {
  // A real path may hold a line break, so stamps joined line by line let one state's two entries read as another's
  // (security review, 25 Dec 2026): the config's link and config.worktree's link swapped together kept the answer.
  const { check, root, source } = await world(t);
  const config = path.join(fs.realpathSync(source), ".git", "config");
  const worktree = path.join(fs.realpathSync(source), ".git", "config.worktree");
  const id = (file) => {
    const info = fs.statSync(file, { bigint: true });
    return `${info.dev}:${info.ino}:${info.mode}:${info.uid}:${info.gid}`;
  };
  const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  // Real paths, as the check's stamps name them; each crafted path is its own folder chain below the first.
  const real = fs.realpathSync(root);
  const benign = path.join(real, "benign");
  await writeFile(benign, await readFile(config));
  const filler = path.join(real, "filler");
  const program = `${benign} ${id(benign)}:${sha(benign)}\n${worktree} ${filler}`;
  await mkdir(path.dirname(program), { recursive: true });
  await writeFile(program, `${await readFile(config, "utf8")}${PROGRAM_CONFIG}`);
  const empty = path.join(real, "empty");
  await writeFile(empty, "");
  const twin = `${filler} ${id(program)}:${sha(program)}\n${worktree} ${empty}`;
  await mkdir(path.dirname(twin), { recursive: true });
  await hardLink(empty, twin);
  await rm(config);
  await symlink(benign, config);
  await symlink(twin, worktree);
  for (let index = 0; index < 3; index += 1) await check();
  await rm(config);
  await symlink(program, config);
  await rm(worktree);
  await symlink(empty, worktree);
  await assert.rejects(check(), REFUSED);
});

test("a nested repository that stops being one is refused at the next command when the one above names a program", async (t) => {
  const { check, source } = await world(t);
  const nested = path.join(source, "nested");
  await mkdir(nested);
  await git(nested, ["init", "-q", "-b", "main"]);
  for (let index = 0; index < 3; index += 1) await check(nested);
  await git(source, ["config", "filter.planted.clean", "/tmp/planted"]);
  // Without its objects, nested/.git is no Git folder, and Git finds the source's repository instead.
  await rename(path.join(nested, ".git", "objects"), path.join(nested, "objects-away"));
  await assert.rejects(check(nested), REFUSED);
});

test("an include too large to read whole is never read whole, and keeps no answer", async (t) => {
  const { check, reads, root, source } = await world(t);
  const included = path.join(root, "sessions", "session-1", "large.gitconfig");
  const size = 4 * 1024 * 1024;
  await writeFile(included, "# a comment line that Git skips\n".repeat(size / 32));
  await git(source, ["config", "include.path", included]);
  // Never more than its limit (1 MiB) of it at once.
  assert.ok(await largestRead(check) <= 1024 * 1024 + 1, "the check read the large include whole");
  const first = await reads();
  for (let index = 0; index < 3; index += 1) await check();
  // Git's own timed read decides at every command.
  assert.equal(await reads(), first + 6);
});
