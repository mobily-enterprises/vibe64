import assert from "node:assert/strict";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { createSessionGitPlaces, placeGitCommand } from "../../packages/vibe64-terminals/src/server/codexGitCommandPlaces.js";
import { createProbeCache, discoveryKey } from "../../packages/vibe64-terminals/src/server/codexGitProbeCache.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { withEditorTemp } from "./codexGitCommandFixtures.js";

const LIMIT = 64 * 1024;

// A repository as Git's discovery reads it: a .git folder with HEAD, config, objects and refs.
async function makeRepository(folder, { config = "[core]\n\tbare = false\n", head = "ref: refs/heads/main\n" } = {}) {
  await mkdir(path.join(folder, ".git", "objects"), { recursive: true });
  await mkdir(path.join(folder, ".git", "refs"), { recursive: true });
  await writeFile(path.join(folder, ".git", "HEAD"), head);
  await writeFile(path.join(folder, ".git", "config"), config);
  return folder;
}

// A probe that counts its runs and answers `answer`, after `during` when given.
function countingProbe(answer, during = null) {
  const probe = async () => {
    probe.runs += 1;
    await during?.();
    return typeof answer === "function" ? answer() : answer;
  };
  probe.runs = 0;
  return probe;
}

async function withBase(callback) {
  return withTemporaryRoot(async (root) => {
    const base = await realpath(root);
    return callback(base, { GIT_CEILING_DIRECTORIES: base });
  });
}

test("a repository found through a worktree's commondir, in its folder or its .git, is probed every time", async () => {
  await withBase(async (base, lookupEnv) => {
    const plain = await makeRepository(path.join(base, "plain"));
    assert.notEqual(await discoveryKey({ cwd: plain, globalArgs: [], lookupEnv }), "");

    const inGit = await makeRepository(path.join(base, "in-git"));
    await writeFile(path.join(inGit, ".git", "commondir"), "../other/.git\n");
    const inFolder = await makeRepository(path.join(base, "in-folder"));
    await writeFile(path.join(inFolder, "commondir"), "../other/.git\n");
    for (const cwd of [inGit, inFolder]) {
      assert.equal(await discoveryKey({ cwd, globalArgs: [], lookupEnv }), "", cwd);
      const cache = createProbeCache();
      const probe = countingProbe({ found: ["/found"], ok: true });
      for (let index = 0; index < 2; index += 1) assert.deepEqual(await cache({ cwd, globalArgs: [], lookupEnv }, probe), ["/found"]);
      assert.equal(probe.runs, 2, cwd);
    }
  });
});

test("a config naming an include, and a HEAD or config over 64 KiB or not a regular file, are never cached", async () => {
  await withBase(async (base, lookupEnv) => {
    const key = (cwd) => discoveryKey({ cwd, globalArgs: [], lookupEnv });
    assert.notEqual(await key(await makeRepository(path.join(base, "at-limit"), { head: "x".repeat(LIMIT), config: `#${"x".repeat(LIMIT - 1)}` })), "");
    for (const config of ["[include]\n\tpath = ../elsewhere\n", "[includeIf \"gitdir:/\"]\n\tpath = x\n"]) {
      assert.equal(await key(await makeRepository(path.join(base, `include-${config.length}`), { config })), "", config);
    }
    assert.equal(await key(await makeRepository(path.join(base, "large-head"), { head: "x".repeat(LIMIT + 1) })), "");
    assert.equal(await key(await makeRepository(path.join(base, "large-config"), { config: `#${"x".repeat(LIMIT)}` })), "");

    const folderHead = await makeRepository(path.join(base, "folder-head"));
    await rm(path.join(folderHead, ".git", "HEAD"));
    await mkdir(path.join(folderHead, ".git", "HEAD"));
    assert.equal(await key(folderHead), "");
    const linkedHead = await makeRepository(path.join(base, "linked-head"));
    await writeFile(path.join(base, "head-target"), "ref: refs/heads/main\n");
    await rm(path.join(linkedHead, ".git", "HEAD"));
    await symlink(path.join(base, "head-target"), path.join(linkedHead, ".git", "HEAD"));
    assert.equal(await key(linkedHead), "");
    const linkedConfig = await makeRepository(path.join(base, "linked-config"));
    await rm(path.join(linkedConfig, ".git", "config"));
    await symlink(path.join(base, "head-target"), path.join(linkedConfig, ".git", "config"));
    assert.equal(await key(linkedConfig), "");
  });
});

test("only -C pairs before the operation are cached, each taken from where the last one led", async () => {
  await withBase(async (base, lookupEnv) => {
    const repository = await makeRepository(path.join(base, "parent", "repository"));
    const direct = await discoveryKey({ cwd: repository, globalArgs: [], lookupEnv });
    assert.notEqual(direct, "");
    assert.equal(await discoveryKey({ cwd: base, globalArgs: ["-C", "parent", "-C", "repository"], lookupEnv }), direct);
    for (const globalArgs of [["-c", "parent"], ["--git-dir", "parent/repository/.git"], ["--work-tree", "parent"], ["-C"],
      ["-C", "parent", "--bare"]]) {
      assert.equal(await discoveryKey({ cwd: base, globalArgs, lookupEnv }), "", globalArgs.join(" "));
    }
  });
});

test("the key changes with the probe's environment, and discovery's walk stops at the first ceiling", async () => {
  await withBase(async (base, lookupEnv) => {
    const start = path.join(base, "a", "b");
    await mkdir(start, { recursive: true });
    const key = (env) => discoveryKey({ cwd: start, globalArgs: [], lookupEnv: env });
    const nearCeiling = { GIT_CEILING_DIRECTORIES: `${base}:${path.join(base, "a")}` };
    const before = { far: await key(lookupEnv), near: await key(nearCeiling) };
    assert.notEqual(before.far, "");
    assert.notEqual(await key({ ...lookupEnv, GIT_AUTHOR_NAME: "Throwaway Tester" }), before.far);
    // A HEAD made in a, which only the walk up to base passes.
    await writeFile(path.join(base, "a", "HEAD"), "ref: refs/heads/main\n");
    assert.equal(await key(nearCeiling), before.near);
    assert.notEqual(await key(lookupEnv), before.far);
  });
});

test("an answer that is not ok, or whose discovery changed while it was probed, is not kept", async () => {
  await withBase(async (base, lookupEnv) => {
    const repository = await makeRepository(path.join(base, "repository"));
    const request = { cwd: repository, globalArgs: [], lookupEnv };
    const cache = createProbeCache();
    const failed = countingProbe({ found: ["/partial"], ok: false });
    assert.deepEqual(await cache(request, failed), ["/partial"]);
    assert.deepEqual(await cache(request, failed), ["/partial"]);
    assert.equal(failed.runs, 2);

    const moving = countingProbe({ found: ["/found"], ok: true }, async () => {
      if (moving.runs === 1) await writeFile(path.join(repository, ".git", "HEAD"), "ref: refs/heads/moved\n");
    });
    for (let index = 0; index < 3; index += 1) assert.deepEqual(await cache(request, moving), ["/found"]);
    assert.equal(moving.runs, 2, "the answer read while HEAD changed is probed again, then kept");
  });
});

test("the cache keeps its most recently used answers up to its size, and gives out copies", async () => {
  await withBase(async (base, lookupEnv) => {
    const cache = createProbeCache({ maxEntries: 2 });
    const repositories = {};
    for (const name of ["first", "second", "third"]) {
      const cwd = await makeRepository(path.join(base, name));
      repositories[name] = { probe: countingProbe(() => ({ found: [`/${name}`], ok: true })), request: { cwd, globalArgs: [], lookupEnv } };
    }
    const use = (name) => cache(repositories[name].request, repositories[name].probe);

    const first = await use("first");
    first.push("/changed-by-caller");
    await use("second");
    const hit = await use("first");
    assert.deepEqual(hit, ["/first"]);
    hit.push("/changed-again");
    await use("third");
    assert.deepEqual(await use("first"), ["/first"]);
    await use("third");
    await use("second");
    assert.deepEqual(Object.fromEntries(Object.entries(repositories).map(([name, entry]) => [name, entry.probe.runs])),
      { first: 1, second: 2, third: 1 }, "the oldest answer, second's, gave way to third's");
  });
});

test("init with a target probes its folder every time, while a command in the same repository reuses its probe", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const source = path.join(await realpath(root), "managed", "sessions", "active", "cache-session", "source");
    await mkdir(source, { recursive: true });
    const temp = sessionTempPath(source);
    await mkdir(temp, { mode: 0o770 });
    const existing = await makeRepository(path.join(temp, "existing"));
    const places = createSessionGitPlaces({ readCopies: async () => [], sourceRoot: source });
    const probeCache = createProbeCache();
    let probes = 0;
    const runPlainGit = async () => {
      probes += 1;
      return { ok: true, stdout: `${existing}/.git\n${existing}/.git\nfalse\n${existing}\n` };
    };
    const place = async (args) => {
      const result = await placeGitCommand({ args, cwd: temp, env: {}, places, probeCache, runPlainGit });
      assert.equal(result.failure, undefined, result.failure?.error);
    };
    await place(["init", "existing"]);
    await place(["init", "existing"]);
    assert.equal(probes, 2);
    await place(["-C", "existing", "status"]);
    await place(["-C", "existing", "status"]);
    assert.equal(probes, 3);
  }));
});

// On a managed host the session's units see its temporary folder at /tmp, and the probe runs there: a probe for
// -C /tmp is keyed by that folder, never by the editor's own /tmp, which nothing the session does changes.
test("on a managed host a probe for -C /tmp is keyed by the session's temporary folder, so a .git file put there is probed again", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const source = path.join(await realpath(root), "managed", "sessions", "active", "cache-managed", "source");
    await mkdir(source, { recursive: true });
    const temp = sessionTempPath(source);
    await mkdir(temp, { mode: 0o770 });
    await makeRepository(temp);
    const places = createSessionGitPlaces({ readCopies: async () => [], sourceRoot: source, tmpIsSessionTemp: true });
    const probeCache = createProbeCache();
    // Git in the session's unit names its folder /tmp.
    let gitDir = "/tmp/.git";
    let probes = 0;
    const runPlainGit = async () => {
      probes += 1;
      return { ok: true, stdout: `${gitDir}\n${gitDir}\nfalse\n${path.dirname(gitDir)}\n` };
    };
    const place = async () => {
      const result = await placeGitCommand({ args: ["-C", "/tmp", "commit", "-m", "x"], cwd: temp, env: {}, places, probeCache, runPlainGit });
      return result.failure?.code ?? result.place.kind;
    };
    assert.equal(await place(), "temp");
    // The session's folder now leads outside the session.
    await rm(path.join(temp, ".git"), { recursive: true });
    await writeFile(path.join(temp, ".git"), "gitdir: /elsewhere/.git\n");
    gitDir = "/elsewhere/.git";
    assert.equal(await place(), "vibe64_codex_git_command_place_invalid");
    assert.equal(probes, 2);
  }));
});

// With GIT_DIR Git reads the repository it names, not one discovery finds: its HEAD, config and folders are keyed,
// and one that leads elsewhere (commondir, a .git file) is never cached.
test("a probe for a command naming GIT_DIR is keyed by that repository and is not reused once it changes", async () => {
  await withBase(async (base, ceilingEnv) => {
    const named = await makeRepository(path.join(base, "named"));
    const cwd = path.join(base, "work");
    await mkdir(cwd);
    const lookupEnv = { ...ceilingEnv, GIT_DIR: path.join(named, ".git") };
    const before = await discoveryKey({ cwd, globalArgs: [], lookupEnv });
    assert.notEqual(before, "");
    await writeFile(path.join(named, ".git", "config"), "[core]\n\tworktree = /elsewhere\n");
    const after = await discoveryKey({ cwd, globalArgs: [], lookupEnv });
    assert.notEqual(after, before, "a change to the named repository's config changes the key");
    await writeFile(path.join(named, ".git", "commondir"), "../other/.git\n");
    assert.equal(await discoveryKey({ cwd, globalArgs: [], lookupEnv }), "", "a named repository with a commondir is never cached");
  });
});
