import assert from "node:assert/strict";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { realGitPath } from "../../packages/vibe64-terminals/src/server/codexGitCommandLocal.js";
import { createRemotesCache, remotesKey } from "../../packages/vibe64-terminals/src/server/codexGitRemotesCache.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

// A repository, a home with its global config files, and the environment the gateway would give its Git: the real
// Git binary on PATH, that home, and the command scope's config.
async function remotesFixture(root) {
  const base = await realpath(root);
  const repo = path.join(base, "repo");
  await mkdir(path.join(repo, ".git", "objects"), { recursive: true });
  await mkdir(path.join(repo, ".git", "refs"), { recursive: true });
  await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(path.join(repo, ".git", "config"), "[remote \"origin\"]\n\turl = https://example.invalid/r.git\n");
  const home = path.join(base, "home");
  await mkdir(path.join(home, ".config", "git"), { recursive: true });
  const env = {
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "",
    HOME: home, PATH: path.dirname(realGitPath()), XDG_CONFIG_HOME: path.join(home, ".config")
  };
  const request = { cwd: repo, globalArgs: [], lookupEnv: { GIT_CEILING_DIRECTORIES: base } };
  return { base, env, home, repo, request };
}

function countingList() {
  const list = async () => {
    list.runs += 1;
    return new Map([["origin", { fetch: ["https://example.invalid/r.git"], push: ["https://example.invalid/r.git"] }]]);
  };
  list.runs = 0;
  return list;
}

test("a temporary folder's remote listing is reused on a managed host until anything Git reads for it changes", async () => {
  await withTemporaryRoot(async (root) => {
    const { env, home, repo, request } = await remotesFixture(root);
    let gatewayEnv = env;
    const cache = createRemotesCache({ managedHost: () => true, resolveEnvironment: async () => gatewayEnv });
    const list = countingList();
    const listed = async () => {
      const remotes = await cache({ ...request, gatewayRequest: {} }, list);
      assert.deepEqual([...remotes.keys()], ["origin"]);
      return list.runs;
    };
    const runsAfter = [];
    runsAfter.push(await listed(), await listed());
    await writeFile(path.join(repo, ".git", "config"), "[remote \"origin\"]\n\turl = ../elsewhere.git\n");
    runsAfter.push(await listed(), await listed());
    await writeFile(path.join(home, ".gitconfig"), "[url \"../elsewhere\"]\n\tinsteadOf = https://example.invalid/\n");
    runsAfter.push(await listed());
    await writeFile(path.join(home, ".config", "git", "config"), "[remote \"origin\"]\n\tpushurl = ../other.git\n");
    runsAfter.push(await listed());
    gatewayEnv = { ...env, GIT_CONFIG_VALUE_0: "store" };
    runsAfter.push(await listed(), await listed());
    // Each change is read again once, then reused.
    assert.deepEqual(runsAfter, [1, 1, 2, 2, 3, 4, 5, 5]);
  });
});

test("a remote listing is never reused where Git's config could lead elsewhere or names what this key can't see", async () => {
  await withTemporaryRoot(async (root) => {
    const { base, env, home, request } = await remotesFixture(root);
    assert.notEqual(await remotesKey(request, env), "");
    const unkeyed = {};
    for (const name of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_PARAMETERS", "GIT_COMMON_DIR"]) {
      unkeyed[name] = await remotesKey(request, { ...env, [name]: "1" });
    }
    unkeyed.commandScopeInclude = await remotesKey(request, { ...env, GIT_CONFIG_KEY_0: "include.path", GIT_CONFIG_VALUE_0: "/x" });
    unkeyed.noGit = await remotesKey(request, { ...env, PATH: path.join(base, "nowhere") });
    const shim = path.join(base, "shim");
    await mkdir(shim);
    // A wrapper that runs the real Git: what it reads is its own business, so it is never keyed.
    await writeFile(path.join(shim, "git"), `#!/bin/sh\nexec ${realGitPath()} "$@"\n`, { mode: 0o755 });
    unkeyed.gitShim = await remotesKey(request, { ...env, PATH: shim });
    await writeFile(path.join(home, ".gitconfig"), "[include]\n\tpath = elsewhere\n");
    unkeyed.globalInclude = await remotesKey(request, env);
    await writeFile(path.join(home, ".gitconfig"), "");
    await writeFile(path.join(base, "linked-config"), "");
    await symlink(path.join(base, "linked-config"), path.join(home, ".config", "git", "config"));
    unkeyed.linkedGlobal = await remotesKey(request, env);
    assert.deepEqual(Object.entries(unkeyed).filter(([, key]) => key !== ""), []);
  });
});

test("off a managed host a remote listing is read every time", async () => {
  await withTemporaryRoot(async (root) => {
    const { env, request } = await remotesFixture(root);
    let resolved = 0;
    const cache = createRemotesCache({ managedHost: () => false, resolveEnvironment: async () => { resolved += 1; return env; } });
    const list = countingList();
    for (let index = 0; index < 3; index += 1) await cache({ ...request, gatewayRequest: {} }, list);
    assert.deepEqual({ resolved, runs: list.runs }, { resolved: 0, runs: 3 });
  });
});
