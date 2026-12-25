import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import {
  createSessionGitPlaces,
  forwardedGitEnv,
  placeGitCommand
} from "../../packages/vibe64-terminals/src/server/codexGitCommandPlaces.js";
import { realGitPath } from "../../packages/vibe64-terminals/src/server/codexGitCommandLocal.js";
import { createRemotesCache } from "../../packages/vibe64-terminals/src/server/codexGitRemotesCache.js";
import { parseGitInvocation } from "../../packages/vibe64-terminals/src/server/gitInvocation.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { githubSession, serviceForSession, sessionSource, withEditorTemp } from "./codexGitCommandFixtures.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const PROBE_ARGS = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--is-bare-repository", "--show-toplevel"];

// A session's source, a connected copy and another folder on this computer, all at their real paths, with the
// session's temporary folder in the editor's TMPDIR, and its places counting each read of the copies.
async function placesFixture(root, sessionId = "places-session") {
  const real = await realpath(root);
  const sessionRoot = path.join(real, "managed", "sessions", "active", sessionId);
  const source = path.join(sessionRoot, "source");
  const copy = path.join(sessionRoot, "connected", "library");
  const other = path.join(real, "elsewhere");
  for (const folder of [source, copy, other]) await mkdir(folder, { recursive: true });
  const temp = sessionTempPath(source);
  await mkdir(temp, { mode: 0o770 });
  const copyReads = [];
  const places = createSessionGitPlaces({
    readCopies: async () => {
      copyReads.push(sessionId);
      return [{ name: "library", path: copy }];
    },
    sourceRoot: source
  });
  return { ceiling: `${sessionRoot}:${path.dirname(temp)}`, copy, copyReads, other, places, real, source, temp };
}

// Plain local Git as the editor would answer it: the probe finds `found` (git folder, common folder, bare, top level),
// or no repository; `remote -v` lists `remotes`; `config -z --get-regexp` lists the URL rewrites `rewrites` names
// (`[base, "insteadof" | "pushinsteadof", prefix]`), none (Git's exit 1), or fails.
function plainGit({ found = null, remotes = "", remotesFail = false, rewrites = [], rewritesFail = false } = {}) {
  const calls = [];
  async function run(args, env) {
    calls.push({ args, env });
    if (args.includes("--path-format=absolute")) return found ? { ok: true, stdout: `${found.join("\n")}\n` } : { ok: false, stdout: "" };
    if (args.at(-2) === "remote" && args.at(-1) === "-v") {
      return remotesFail ? { ok: false, exitCode: 128, stdout: "", stderr: "fatal: bad config" } : { ok: true, stdout: remotes };
    }
    if (args.at(-2) === "--get-regexp") {
      if (rewritesFail) return { ok: false, exitCode: 128, stdout: "", stderr: "fatal: bad config" };
      if (rewrites.length === 0) return { ok: false, exitCode: 1, stdout: "" };
      return { ok: true, exitCode: 0, stdout: rewrites.map(([base, key, prefix]) => `url.${base}.${key}\n${prefix}\0`).join("") };
    }
    throw new Error(`Placement ran git ${args.join(" ")}`);
  }
  return { calls, run };
}

test("the wrapper forwards only the repository's location and plain Git's author and committer, each a non-empty string with no NUL", () => {
  assert.deepEqual(forwardedGitEnv({
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_AUTHOR_EMAIL: "",
    GIT_AUTHOR_NAME: "Throwaway Tester",
    GIT_COMMITTER_DATE: "2026\0-01-01",
    GIT_COMMITTER_EMAIL: "throwaway@example.invalid",
    GIT_COMMITTER_NAME: 7,
    GIT_CONFIG_GLOBAL: "/tmp/gitconfig",
    GIT_DIR: "/tmp/repo/.git",
    GIT_SSH_COMMAND: "ssh -i key",
    GIT_WORK_TREE: "/tmp/repo",
    HOME: "/tmp"
  }), {
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_AUTHOR_NAME: "Throwaway Tester",
    GIT_COMMITTER_EMAIL: "throwaway@example.invalid",
    GIT_DIR: "/tmp/repo/.git",
    GIT_WORK_TREE: "/tmp/repo"
  });
  for (const value of [null, undefined, "GIT_DIR=/x", ["/x"]]) assert.deepEqual(forwardedGitEnv(value), {});
});

test("Git's own options read every -C in order, the last --git-dir and --work-tree spaced or joined, --bare, and the first non-option as the operation", () => {
  assert.deepEqual(parseGitInvocation(["-C", "a", "--git-dir=g", "--work-tree", "w", "--bare", "-c", "k=v", "log", "--git-dir=later"]), {
    bare: true, chdirs: ["a"], gitDir: "g", operation: "log", operationIndex: 8, workTree: "w"
  });
  assert.deepEqual(parseGitInvocation(["--git-dir", "one", "--git-dir=two", "--work-tree=x", "--work-tree", "y", "-C", "a", "-C", "../b",
    "--no-pager", "status"]), { bare: false, chdirs: ["a", "../b"], gitDir: "two", operation: "status", operationIndex: 11, workTree: "y" });
  // A value is never the operation, even one that looks like one.
  assert.deepEqual(parseGitInvocation(["-c", "commit", "-C", "push"]), {
    bare: false, chdirs: ["push"], gitDir: null, operation: "", operationIndex: 4, workTree: null
  });
});

test("the source reached through a link is the source, and the temporary folder counts only as this account's real folder", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { copyReads, places, real, source, temp } = await placesFixture(root);
    const git = plainGit();
    await mkdir(path.join(source, "src"));
    // The session's source as its record names it, through a link; the command's working directory as it really is.
    await symlink(path.join(real, "managed"), path.join(real, "alias"));
    const aliasSource = path.join(real, "alias", "sessions", "active", "places-session", "source");
    const throughLink = createSessionGitPlaces({
      readCopies: async () => {
        copyReads.push("alias");
        return [];
      },
      sourceRoot: aliasSource
    });
    for (const args of [["status"], ["-C", "src", "log"]]) {
      assert.deepEqual(await placeGitCommand({ args, cwd: source, env: {}, places: throughLink, runPlainGit: git.run }),
        { env: {}, place: { kind: "source", path: args[0] === "-C" ? path.join(source, "src") : source, root: aliasSource } }, args.join(" "));
    }

    await mkdir(path.join(temp, "work"));
    const inTemp = await placeGitCommand({ args: ["status"], cwd: path.join(temp, "work"), env: {}, places, runPlainGit: git.run });
    assert.deepEqual(inTemp.place, { kind: "temp", path: path.join(temp, "work"), root: temp });
    assert.deepEqual(copyReads, []);

    // A session whose temporary folder is a link (the command runs where it leads), or a file: outside the session.
    await mkdir(path.join(real, "elsewhere", "work"));
    for (const [sessionId, make, cwd] of [
      ["linked-temp", (folder) => symlink(path.join(real, "elsewhere"), folder), () => path.join(real, "elsewhere", "work")],
      ["file-temp", (folder) => writeFile(folder, ""), (folder) => folder]
    ]) {
      const linkedSource = path.join(real, "managed", "sessions", "active", sessionId, "source");
      await mkdir(linkedSource, { recursive: true });
      const linkedTemp = sessionTempPath(linkedSource);
      await make(linkedTemp);
      const linkedPlaces = createSessionGitPlaces({ readCopies: async () => [], sourceRoot: linkedSource });
      const refused = await placeGitCommand({ args: ["status"], cwd: cwd(linkedTemp), env: {}, places: linkedPlaces, runPlainGit: git.run });
      assert.equal(refused.failure?.code, "vibe64_codex_git_command_cwd_invalid", sessionId);
    }
    assert.deepEqual(git.calls.map((call) => call.args), [PROBE_ARGS]);
  }));
});

test("a clone from the temporary folder is placed where its default folder, --reference, --separate-git-dir and file:// lead", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { copy, other, places, source, temp } = await placesFixture(root);
    const git = plainGit();
    await symlink(other, path.join(temp, "escape"));
    const place = (args) => placeGitCommand({ args, cwd: temp, env: {}, places, runPlainGit: git.run });
    const refused = async (args, code, message = null) => {
      const result = await place(args);
      assert.equal(result.failure?.code, code, args.join(" "));
      if (message) assert.match(result.failure.error, message, args.join(" "));
    };
    const allowed = async (args, readRoots) => {
      const result = await place(args);
      assert.equal(result.failure, undefined, `${args.join(" ")}: ${result.failure?.error}`);
      assert.deepEqual(result.place, { kind: "temp", path: temp, root: temp });
      assert.deepEqual(result.readRoots, readRoots, args.join(" "));
    };

    // The folder a clone names none for is its repository's last name, without .git.
    await allowed(["clone", "https://example.invalid/owner/fine.git"], []);
    for (const repository of ["https://example.invalid/owner/escape.git", "git@example.invalid:escape", "https://example.invalid/owner/escape/.git"]) {
      await refused(["clone", repository], "vibe64_codex_git_command_place_invalid");
    }
    // A repository it copies from on this computer is read; one it writes its git folder into is changed.
    await allowed(["clone", "--reference", source, "https://example.invalid/owner/r.git", "r"], [source]);
    await allowed(["clone", `--reference-if-able=${copy}`, "https://example.invalid/owner/r.git", "r"], [copy]);
    await refused(["clone", "--reference", source, "--reference-if-able", copy, "https://example.invalid/owner/r.git", "r"],
      "vibe64_codex_git_command_place_mixed", /acts on both this session's source and connected repository library/u);
    await refused(["clone", "--reference", other, "https://example.invalid/owner/r.git", "r"], "vibe64_codex_git_command_place_invalid");
    await refused(["clone", "--separate-git-dir", path.join(source, "separate"), "https://example.invalid/owner/r.git", "r"],
      "vibe64_codex_git_command_place_mixed", /would change this session's source/u);
    await refused(["clone", `--separate-git-dir=${other}/separate`, "https://example.invalid/owner/r.git", "r"], "vibe64_codex_git_command_place_invalid");
    // A file:// address is a repository on this computer.
    await allowed(["clone", `file://${source}`, "r"], [source]);
    for (const address of [`file://${other}`, `FILE://localhost${other}`]) {
      await refused(["clone", address, "r"], "vibe64_codex_git_command_place_invalid");
    }
    assert.deepEqual(git.calls, [], "a clone makes its repository, so nothing is probed");
  }));
});

test("the temporary folder's probe runs plain Git with the command's -C and discovery's ceiling, but never for clone, no operation or init of a missing folder", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { ceiling, places, temp } = await placesFixture(root);
    await mkdir(path.join(temp, "repo"));
    await mkdir(path.join(temp, "existing"));
    const env = { GIT_AUTHOR_NAME: "Throwaway Tester" };
    const probed = async (args, cwd = temp) => {
      const git = plainGit();
      const result = await placeGitCommand({ args, cwd, env, places, runPlainGit: git.run });
      assert.equal(result.failure, undefined, `${args.join(" ")}: ${result.failure?.error}`);
      return git.calls;
    };
    const lookupEnv = { GIT_AUTHOR_NAME: "Throwaway Tester", GIT_CEILING_DIRECTORIES: ceiling };

    assert.deepEqual(await probed(["status"], path.join(temp, "repo")), [{ args: PROBE_ARGS, env: lookupEnv }]);
    assert.deepEqual(await probed(["-C", "repo", "-c", "core.pager=cat", "log"]), [{ args: ["-C", "repo", "-c", "core.pager=cat", ...PROBE_ARGS], env: lookupEnv }]);
    assert.deepEqual(await probed(["init", "existing"]), [{ args: ["-C", path.join(temp, "existing"), ...PROBE_ARGS], env: lookupEnv }]);
    for (const args of [["clone", "https://example.invalid/owner/r.git"], ["-C", "repo"], ["init", "missing"]]) {
      assert.deepEqual(await probed(args), [], args.join(" "));
    }
  }));
});

test("a temporary folder's push, fetch or pull reaches the remotes its repository lists or --repo names, each placed", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { ceiling, other, places, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    await mkdir(repo);
    const found = [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo];
    const remote = (name, url) => `${name}\t${url} (fetch)\n${name}\t${url} (push)\n`;
    const place = (args, remotes = "") => {
      const git = plainGit({ found, remotes });
      return placeGitCommand({ args, cwd: repo, env: {}, places, runPlainGit: git.run }).then((result) => ({ calls: git.calls, result }));
    };

    // fetch with no remote named reaches every remote `remote -v` lists.
    const listed = await place(["fetch"], remote("origin", "https://example.invalid/owner/r.git") + remote("stray", other));
    assert.equal(listed.result.failure?.code, "vibe64_codex_git_command_place_invalid");
    assert.deepEqual(listed.calls.at(-1), { args: ["remote", "-v"], env: { GIT_CEILING_DIRECTORIES: ceiling } });
    const remoteOnly = await place(["fetch"], remote("origin", "https://example.invalid/owner/r.git") + remote("scratch", path.join(temp, "scratch")));
    assert.equal(remoteOnly.result.failure, undefined, remoteOnly.result.failure?.error);
    // --repo names the remote, before any repository named after it.
    for (const args of [["push", `--repo=${other}`], ["push", "--repo", other, "https://example.invalid/owner/r.git", "HEAD:main"]]) {
      const named = await place(args);
      assert.equal(named.result.failure?.code, "vibe64_codex_git_command_place_invalid", args.join(" "));
    }
  }));
});

// Git rewrites a repository given on the command line (a URL or a path, anything but a remote's name) by
// url.<base>.insteadOf, and a push's by pushInsteadOf too, from the repository's config or a -c: `push x:y` with
// url.<source>.insteadOf=x: pushed into the source from the temporary folder, as plain local Git.
test("a temporary folder's remote given on the command line is placed where url.<base>.insteadOf and pushInsteadOf rewrite it", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { copy, other, places, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    await mkdir(repo);
    const found = [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo];
    const place = async (args, options = {}) => {
      const git = plainGit({ found, ...options });
      const result = await placeGitCommand({ args, cwd: repo, env: {}, places, runPlainGit: git.run });
      return { calls: git.calls.map((call) => call.args), code: result.failure?.code ?? result.place.kind };
    };
    // x:library leads to the copy, connected/library.
    const connected = `${path.dirname(copy)}/`;
    const rewrite = `url.${connected}.insteadOf=x:`;
    const rewritten = await place(["-c", rewrite, "push", "x:library", "HEAD:refs/heads/b"], { rewrites: [[connected, "insteadof", "x:"]] });
    assert.deepEqual(rewritten, {
      calls: [["-c", rewrite, ...PROBE_ARGS], ["-c", rewrite, "config", "-z", "--get-regexp", "^url\\..*\\.(push)?insteadof$"]],
      code: "vibe64_codex_git_command_place_mixed"
    });
    assert.deepEqual([
      // pushInsteadOf rewrites only a push; the longest matching prefix wins; a path is rewritten too.
      (await place(["push", "x:library", "HEAD:refs/heads/b"], { rewrites: [[connected, "pushinsteadof", "x:"]] })).code,
      (await place(["fetch", "x:library"], { rewrites: [[connected, "pushinsteadof", "x:"]] })).code,
      (await place(["fetch", "x:repo"], { rewrites: [["https://example.invalid/", "insteadof", "x:"], [other, "insteadof", "x:repo"]] })).code,
      (await place(["push", "scratch", "HEAD:refs/heads/b"], { rewrites: [[other, "insteadof", "scratch"]] })).code,
      // No rewrite (Git's exit 1) leaves the URL as given; a listing that fails can't tell where it leads.
      (await place(["push", "https://example.invalid/r.git", "HEAD:main"])).code,
      (await place(["push", "https://example.invalid/r.git", "HEAD:main"], { rewritesFail: true })).code,
      // A remote's name is listed by `remote -v`, which prints its URLs already rewritten.
      (await place(["push", "origin", "HEAD:main"], { remotes: "origin\thttps://example.invalid/r.git (fetch)\norigin\thttps://example.invalid/r.git (push)\n" })).calls.at(-1)
    ], [
      "vibe64_codex_git_command_place_mixed",
      "temp",
      "vibe64_codex_git_command_place_invalid",
      "vibe64_codex_git_command_place_invalid",
      "temp",
      "vibe64_codex_git_command_remotes_unreadable",
      ["remote", "-v"]
    ]);
  }));
});

// Git also takes a remote from its repository's legacy files ($GIT_DIR/remotes/<name>, branches/<name>), which
// `remote -v` never lists: a push named after one reached wherever the file said. A repository with any such file has
// remotes this check cannot see, so its remote commands are refused; the empty branches folder Git's template makes
// is not one.
test("a temporary folder's remote command is refused while its repository keeps legacy remote files", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { other, places, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    await mkdir(path.join(repo, ".git", "branches"), { recursive: true });
    const found = [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo];
    const place = (args) => placeGitCommand({ args, cwd: repo, env: {}, places, runPlainGit: plainGit({ found }).run });
    assert.equal((await place(["push", "legacy", "HEAD:main"])).failure, undefined, "an empty branches folder is no remote");
    const outcomes = [];
    for (const [folder, args] of [["remotes", ["push", "legacy", "HEAD:main"]], ["branches", ["fetch", "legacy"]]]) {
      await mkdir(path.join(repo, ".git", folder), { recursive: true });
      await writeFile(path.join(repo, ".git", folder, "legacy"), `URL: ${other}\n`);
      const refused = await place(args);
      outcomes.push([folder, refused.failure?.code, /legacy remote files/u.test(refused.failure?.error || "")]);
      await rm(path.join(repo, ".git", folder, "legacy"));
    }
    assert.deepEqual(outcomes, [
      ["remotes", "vibe64_codex_git_command_remote_legacy", true],
      ["branches", "vibe64_codex_git_command_remote_legacy", true]
    ]);
  }));
});

// Git resolves a relative remote URL from the work tree's top level (or the git folder), not from the folder the
// command ran in: each place it could resolve to is checked.
test("a temporary folder's relative remote URL is checked from the repository's top level and git folder too", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { places, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    const deeper = path.join(repo, "sub", "deeper");
    await mkdir(deeper, { recursive: true });
    const found = [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo];
    // From deeper, ../../x stays in the repository; from its top level, it leaves the session's temporary folder.
    const remotes = "origin\t../../x.git (fetch)\norigin\t../../x.git (push)\n";
    const pushed = await placeGitCommand({ args: ["push"], cwd: deeper, env: {}, places, runPlainGit: plainGit({ found, remotes }).run });
    assert.equal(pushed.failure?.code, "vibe64_codex_git_command_place_invalid", JSON.stringify(pushed));
  }));
});

// A repository whose remotes can't be listed may have any: its remote commands are refused. With no repository there
// are no listed remotes, and a path named on the command line is still checked.
test("a temporary folder's remote command is refused when its repository's remotes can't be listed", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { places, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    await mkdir(repo);
    const found = [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo];
    const unlisted = await placeGitCommand({ args: ["push"], cwd: repo, env: {}, places, runPlainGit: plainGit({ found, remotesFail: true }).run });
    assert.equal(unlisted.failure?.code, "vibe64_codex_git_command_remotes_unreadable", JSON.stringify(unlisted));
    assert.match(unlisted.failure.error, /could not list this repository's remotes/u);
    const noRepository = await placeGitCommand({
      args: ["ls-remote", path.join(temp, "scratch.git")], cwd: temp, env: {}, places, runPlainGit: plainGit({ remotesFail: true }).run
    });
    assert.equal(noRepository.failure, undefined, noRepository.failure?.error);
  }));
});

// A cached `remote -v` answer only saves its run: the legacy files, each place a relative URL can resolve to, and an
// unreadable listing are checked on every command.
test("a temporary folder's remote command is still refused from a cached remote listing", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { places, real, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    const deeper = path.join(repo, "sub", "deeper");
    await mkdir(deeper, { recursive: true });
    for (const folder of ["objects", "refs"]) await mkdir(path.join(repo, ".git", folder), { recursive: true });
    await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(repo, ".git", "config"), "");
    const home = path.join(real, "home");
    await mkdir(home);
    const gatewayEnv = { HOME: home, PATH: path.dirname(realGitPath()), XDG_CONFIG_HOME: path.join(home, ".config") };
    const found = [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo];
    const remote = (url) => `origin\t${url} (fetch)\norigin\t${url} (push)\n`;
    const outcomes = async (git, runs) => {
      const cache = createRemotesCache({ managedHost: () => true, resolveEnvironment: async () => gatewayEnv });
      const runGit = async (args) => ({ ok: true, stdout: (await promisify(execFile)(realGitPath(), args, { env: gatewayEnv })).stdout });
      const remotesCache = (request, list) => cache({ ...request, gatewayRequest: {}, runGit }, list);
      const codes = [];
      for (const [cwd, before] of runs) {
        await before?.();
        codes.push((await placeGitCommand({ args: ["push"], cwd, env: {}, places, remotesCache, runPlainGit: git.run })).failure?.code);
      }
      return { codes, listings: git.calls.filter((call) => call.args.at(-1) === "-v").length };
    };
    const legacy = async () => {
      await mkdir(path.join(repo, ".git", "remotes"));
      await writeFile(path.join(repo, ".git", "remotes", "origin"), "URL: /elsewhere\n");
    };
    assert.deepEqual({
      relative: await outcomes(plainGit({ found, remotes: remote("../../x.git") }), [[deeper], [deeper]]),
      unreadable: await outcomes(plainGit({ found, remotesFail: true }), [[repo], [repo]]),
      legacy: await outcomes(plainGit({ found, remotes: remote("https://example.invalid/r.git") }), [[repo], [repo, legacy]])
    }, {
      relative: { codes: ["vibe64_codex_git_command_place_invalid", "vibe64_codex_git_command_place_invalid"], listings: 1 },
      unreadable: { codes: ["vibe64_codex_git_command_remotes_unreadable", "vibe64_codex_git_command_remotes_unreadable"], listings: 2 },
      legacy: { codes: [undefined, "vibe64_codex_git_command_remote_legacy"], listings: 1 }
    });
  }));
});

test("a temporary folder's repository leading into the source reads it without locks but never changes it, and reading two places is refused", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { ceiling, copy, places, source, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    await mkdir(repo);
    const git = plainGit({ found: [path.join(source, ".git"), path.join(source, ".git"), "false", source] });
    const env = { GIT_AUTHOR_NAME: "Throwaway Tester" };

    const read = await placeGitCommand({ args: ["log"], cwd: repo, env, places, runPlainGit: git.run });
    assert.deepEqual(read, {
      env: { GIT_AUTHOR_NAME: "Throwaway Tester", GIT_CEILING_DIRECTORIES: ceiling, GIT_OPTIONAL_LOCKS: "0" },
      place: { kind: "temp", path: repo, root: temp },
      readRoots: [source]
    });
    const written = await placeGitCommand({ args: ["commit", "-m", "x"], cwd: repo, env, places, runPlainGit: git.run });
    assert.equal(written.failure?.code, "vibe64_codex_git_command_place_mixed");
    assert.ok(written.failure.error.includes(`would change this session's source (${source}) from outside it`), written.failure.error);

    // Reading nothing of the session takes Git's usual locks.
    const own = await placeGitCommand({ args: ["log"], cwd: repo, env, places, runPlainGit: plainGit({ found: [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo] }).run });
    assert.deepEqual(own, { env: { GIT_AUTHOR_NAME: "Throwaway Tester", GIT_CEILING_DIRECTORIES: ceiling }, place: { kind: "temp", path: repo, root: temp }, readRoots: [] });

    const both = await placeGitCommand({ args: [`--git-dir=${source}/.git`, "--work-tree", copy, "log"], cwd: temp, env, places, runPlainGit: git.run });
    assert.equal(both.failure?.code, "vibe64_codex_git_command_place_mixed");
    assert.match(both.failure.error, /acts on both this session's source and connected repository library/u);
  }));
});

// A work tree named with no git folder (--work-tree, GIT_WORK_TREE) changes the repository Git finds from the
// working directory, not the work tree's own: from a copy, a push with the source as work tree pushed the copy's
// repository under the source's rules and token, and from the temporary folder a commit changed the source's tree.
test("a work tree named without a git folder is placed with the repository Git finds from the working directory", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const { copy, places, source, temp } = await placesFixture(root);
    const repo = path.join(temp, "repo");
    await mkdir(repo);
    const git = plainGit({ found: [path.join(repo, ".git"), path.join(repo, ".git"), "false", repo] });
    const place = (args, cwd, env = {}) => placeGitCommand({ args, cwd, env, places, runPlainGit: git.run });
    const outcomes = [];
    for (const [args, cwd, env] of [
      [["--work-tree", source, "push", "origin", "HEAD:main"], copy],
      [["push", "origin", "HEAD:main"], copy, { GIT_WORK_TREE: source }],
      [["--work-tree", source, "commit", "-m", "x"], repo],
      [["commit", "-m", "x"], repo, { GIT_WORK_TREE: source }],
      [[`--work-tree=${temp}`, "checkout", "main"], source]
    ]) {
      const result = await place(args, cwd, env);
      outcomes.push([[...args, JSON.stringify(env || {})].join(" "), result.failure?.code ?? result.place.kind]);
    }
    assert.deepEqual(outcomes.map(([, outcome]) => outcome), Array(5).fill("vibe64_codex_git_command_place_mixed"),
      JSON.stringify(outcomes));
    // A work tree in the same place as the working directory's repository keeps that place's rules.
    assert.deepEqual((await place(["--work-tree", ".", "status"], source)).place, { kind: "source", path: source, root: source });
  }));
});

test("the service places the AI's Git: the source's hot path reads no copies, --git-dir resolves, and plain Git's plan and probe are the temporary folder's", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const session = sessionSource(root, "places-service");
    const source = session.metadata.source_path;
    const temp = sessionTempPath(source);
    const outside = path.join(root, "outside");
    for (const folder of [path.join(source, ".git"), path.join(temp, "work"), outside]) await mkdir(folder, { recursive: true });
    await symlink(".git", path.join(source, "gd"));
    const ceiling = `${path.dirname(await realpath(source))}:${path.dirname(temp)}`;
    const metadataReads = [];
    const calls = [];
    const service = serviceForSession(session, {
      env: { VIBE64_WORKSPACE: "unit-workspace" },
      metadataReads,
      runGatewayCommand: async (request) => {
        calls.push(request);
        return { exitCode: 128, ok: false, stdout: "" };
      }
    });
    const run = (args, cwd, env = {}) => service.run({ args, command: "git", cwd, env, runsLocally: true, sessionId: session.sessionId });

    const hot = await run(["status"], source);
    assert.equal(hot.ok, true, hot.error);
    assert.deepEqual(hot.local.env, { GIT_TERMINAL_PROMPT: "0" });
    assert.equal(metadataReads.includes("connected_copies"), false, "the source's hot path reads no connected copies");

    const gitDir = await run(["--git-dir=gd", "log"], source);
    assert.deepEqual(gitDir.local.env, { GIT_DIR: await realpath(path.join(source, ".git")), GIT_TERMINAL_PROMPT: "0" });

    const cloned = await run(["clone", source, "copy-of-source"], temp, { GIT_AUTHOR_NAME: "Throwaway Tester", GIT_CONFIG_GLOBAL: "/dev/null" });
    assert.deepEqual(cloned.local.config, [["safe.directory", temp], ["safe.directory", source], ["credential.helper", ""]]);
    assert.deepEqual(cloned.local.env, {
      GIT_AUTHOR_NAME: "Throwaway Tester", GIT_CEILING_DIRECTORIES: ceiling, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0"
    });
    assert.equal(calls.length, 0);

    // The probe is plain Git started in the root of the place the command runs from.
    for (const [cwd, args, allowedRoot] of [[path.join(temp, "work"), [], temp], [source, ["-C", path.join(temp, "work")], source]]) {
      calls.length = 0;
      assert.equal((await run([...args, "status"], cwd)).ok, true);
      assert.equal(calls.length, 1);
      const { signal, timeout, ...probe } = calls[0];
      assert.equal(signal, undefined);
      assert.ok(timeout > 0, String(timeout));
      assert.deepEqual(probe, {
        actor: "app",
        allowedRoots: [allowedRoot],
        args: [...args, ...PROBE_ARGS],
        command: "git",
        cwd,
        env: { GIT_CEILING_DIRECTORIES: ceiling },
        envPolicy: "auth",
        execution: { label: "Running Git for the AI", operationId: "agent-git", projectSlug: "" },
        gitIdentity: "none",
        gitSafeDirectories: [cwd],
        gitTransport: "anonymous",
        input: undefined,
        mode: "capture",
        outputEncoding: "base64",
        project: { workspace: "unit-workspace" },
        purpose: "codex",
        runtimes: ["git"],
        session: { sessionId: session.sessionId }
      });
    }

    calls.length = 0;
    const away = await run(["status"], outside);
    assert.equal(away.code, "vibe64_codex_git_command_cwd_invalid");
    assert.ok(metadataReads.includes("connected_copies"), "a command outside the source reads the copies");

    // Copies that cannot be read refuse the command, with their own code or the copies' one.
    session.metadata.connected_copies = "{not json";
    const unreadable = await run(["status"], outside);
    assert.equal(unreadable.code, "vibe64_connected_copies_invalid");
    assert.match(unreadable.error, /connected repository records are invalid/u);
    Object.defineProperty(session.metadata, "connected_copies", { enumerable: true, get() { throw new Error("The copies' record could not be read."); } });
    const failed = await run(["status"], outside);
    assert.equal(failed.code, "vibe64_connected_copies_invalid");
    assert.equal(failed.error, "The copies' record could not be read.");
    assert.equal(calls.length, 0);
  }));
});

test("a failure of the check of where the AI's Git acts that is not about the connected copies says so, without the system's words", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const session = sessionSource(root, "places-check-fails");
    const temp = sessionTempPath(session.metadata.source_path);
    await mkdir(path.join(temp, "work"), { recursive: true });
    const service = serviceForSession(session, {
      env: { VIBE64_WORKSPACE: "unit-workspace" },
      metadataReads: [],
      runGatewayCommand: async () => { throw Object.assign(new Error("EACCES: permission denied, spawn git"), { code: "EACCES" }); }
    });
    const refused = await service.run({ args: ["status"], command: "git", cwd: path.join(temp, "work"), env: {}, runsLocally: true, sessionId: session.sessionId });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "vibe64_codex_git_command_place_failed");
    assert.equal(refused.error, "Vibe64 could not check where this Git command acts, so it ran nothing. Run it again.");
  }));
});

// On a managed host a session's units see its temporary folder at /tmp: a folder the AI's Git names there is that
// folder's, and its probe runs where the session's units run. Elsewhere /tmp is the machine's own, outside the session.
test("on a managed host the AI's Git in /tmp is placed in the session's temporary folder, and elsewhere it is refused", async (t) => {
  const { installVibe64ManagedExecutionProvider } = await import("../../packages/vibe64-execution/src/server/managedExecution.js");
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const session = sessionSource(root, "places-managed");
    const source = session.metadata.source_path;
    const temp = sessionTempPath(source);
    await mkdir(source, { recursive: true });
    await mkdir(path.join(temp, "repo"), { recursive: true });
    const calls = [];
    const service = serviceForSession(session, {
      runGatewayCommand: async (request) => {
        calls.push(request);
        return { exitCode: 128, ok: false, stdout: "" };
      }
    });
    const run = (args, cwd) => service.run({ args, command: "git", cwd, env: {}, runsLocally: true, sessionId: session.sessionId });

    const unmanaged = await run(["status"], "/tmp/repo");
    assert.equal(unmanaged.code, "vibe64_codex_git_command_cwd_invalid");
    assert.equal((await run(["-C", "/tmp/repo", "status"], source)).code, "vibe64_codex_git_command_place_invalid");
    assert.equal(calls.length, 0);

    const release = installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) });
    t.after(release);
    const inTmp = await run(["status"], "/tmp/repo");
    assert.equal(inTmp.ok, true, inTmp.error);
    assert.deepEqual(inTmp.local.config.slice(0, 1), [["safe.directory", path.join(temp, "repo")]]);
    assert.deepEqual([calls[0].cwd, calls[0].tempDirectory], [path.join(temp, "repo"), temp]);
    const named = await run(["-C", "/tmp/repo", "status"], source);
    assert.equal(named.ok, true, named.error);
    assert.equal((await run(["status"], "/tmpx/repo")).code, "vibe64_codex_git_command_cwd_invalid");
  }));
});

// The checks of where a temporary-folder command acts (what Git finds there, the remotes it reaches) run in the
// command's budget. One that runs out of time vouches for nothing, so the command is refused, never placed without it.
test("a temporary-folder command whose location check runs out of its time budget is refused and runs nothing", async () => {
  await withTemporaryRoot(async (root) => withEditorTemp(async () => {
    const session = sessionSource(root, "places-check-budget");
    const temp = sessionTempPath(session.metadata.source_path);
    const work = path.join(temp, "work");
    await mkdir(session.metadata.source_path, { recursive: true });
    await mkdir(work, { recursive: true });
    const timedOut = { ok: false, exitCode: 1, timedOut: true, code: "vibe64_command_capture_timed_out", stdout: "" };
    const probed = { ok: true, exitCode: 0, stdout: `${work}/.git\n${work}/.git\nfalse\n${work}\n` };
    const outcome = async (args, { commandBudgetMs, answer }) => {
      const service = serviceForSession(session, { commandBudgetMs, runGatewayCommand: async (request) => answer(request.args) });
      const result = await service.run({ args, command: "git", cwd: work, runsLocally: true, sessionId: session.sessionId });
      return {
        code: result.code,
        commandSubmitted: result.diagnostic?.commandSubmitted,
        local: result.local !== undefined,
        says: /check of where this Git command acts ran out of its time budget/u.test(result.error || "")
      };
    };
    const refused = { code: "vibe64_codex_git_command_place_timed_out", commandSubmitted: false, local: false, says: true };
    // The budget already spent before the probe, a probe the gateway timed out, and a remote listing it timed out.
    assert.deepEqual([
      await outcome(["status"], { commandBudgetMs: 1, answer: () => { throw new Error("A spent budget runs nothing."); } }),
      await outcome(["status"], { answer: () => timedOut }),
      await outcome(["fetch"], { answer: (args) => args.includes("rev-parse") ? probed : timedOut })
    ], [refused, refused, refused]);
  }));
});

test("in a connected copy the AI's remote listing, credential helper and vibe64-github are refused as the copy's remote", async () => {
  await withTemporaryRoot(async (root) => {
    const session = githubSession(root);
    const copyPath = path.join(path.dirname(session.metadata.source_path), "connected", "library");
    const commit = "a".repeat(40);
    session.metadata.connected_copies = JSON.stringify({
      library: { repository: "acme/library", branch: "main", path: copyPath, baseCommit: commit, canonicalCommit: commit }
    });
    await mkdir(copyPath, { recursive: true });
    const calls = [];
    const service = serviceForSession(session, {
      refreshGithub: async () => { throw new Error("A copy must not refresh GitHub."); },
      runGatewayCommand: async (request) => calls.push(request)
    });
    for (const [command, args] of [["git", ["remote", "-v"]], ["git", ["credential", "fill"]], ["vibe64-github", ["refresh"]]]) {
      const refused = await service.run({ args, command, cwd: copyPath, runsLocally: true, sessionId: session.sessionId });
      assert.equal(refused.code, "vibe64_codex_git_command_connected_remote", `${command} ${args.join(" ")}`);
    }
    assert.deepEqual(calls, []);
  });
});
