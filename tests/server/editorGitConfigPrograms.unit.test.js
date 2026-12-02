// The editor's own Git that carries the person's GitHub credential (a connected copy's and a session source's reads,
// the GitHub mirror's refresh, Save's and Update's Git) runs no program that config the session's AI can write names,
// and hands the credential to none: not the config of the folder the command runs in or of a folder above it, nor of
// the repository it works on (the session's own, or the GitHub mirror). Git there is started with the credential in its
// environment (VIBE64_GIT_AUTH_TOKEN), or with the person's own helper, so every program it starts can reach it.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import { VIBE64_RUNTIME_NAMESPACE_ENV } from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  canonicalRepositoryInitializeScript,
  githubMirrorRefreshInvocation
} from "../../packages/vibe64-execution/src/server/repositoryStorage.js";
import { outsideRepository } from "../../packages/vibe64-terminals/src/server/githubTokenGit.js";
import { prepareConnectedCopies } from "../../packages/vibe64-terminals/src/server/sessionConnectedCopies.js";
import { saveCommand } from "../../packages/vibe64-terminals/src/server/sessionWorkCommands.js";
import { githubTokenTransportFixture, runProcess } from "./githubTokenTransportFixture.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";

process.env[VIBE64_RUNTIME_NAMESPACE_ENV] = "unit-owner";

const TOKEN = "secret-github-token";
const REMOTE_URL = "https://github.com/owner/repo.git";
const SESSION_ID = "session-1";

/** A session's source, beside its connected copies' folder, served by the stand-in GitHub. */
async function sessionFixture(root) {
  const source = path.join(root, "sessions", "active", SESSION_ID, "source");
  const fixture = await githubTokenTransportFixture(root, source);
  const planted = (name) => fixture.program(path.join(root, "planted", name), name);
  return { ...fixture, planted, source };
}

test("a connected copy's read of its repository with the token runs no transport program a config the AI planted above it names", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await sessionFixture(root);
    // The session's AI makes the folder its connected copies go in a repository of its own, whose config sends
    // https://github.com/ to a program, and allows it.
    const connected = path.join(path.dirname(fixture.source), "connected");
    await mkdir(connected, { recursive: true });
    await fixture.git(connected, ["init", "--quiet"]);
    await fixture.git(connected, ["config", "protocol.ext.allow", "always"]);
    await fixture.git(connected, ["config", `url.ext::${await fixture.planted("transport")} .insteadOf`, "https://github.com/"]);

    const session = {
      metadata: { source_kind: "session_clone", source_path: fixture.source, source_path_authority: "managed_session_source" },
      sessionId: SESSION_ID,
      sourcePath: fixture.source
    };
    const prepared = await prepareConnectedCopies({
      commandOptions: { gitAuthToken: TOKEN, gitTransport: "github-token", runCommand: fixture.runGateway },
      connections: [{ fullName: "example/library" }],
      ownRepository: "owner/repo",
      runCommand: fixture.runGateway,
      session,
      writeCopies: async () => {}
    }).catch((error) => ({ error }));
    assert.deepEqual(await fixture.programsRun(), [], "no planted program ran with the token");
    // It read GitHub (the stand-in) itself, and made the copy from it.
    assert.equal(prepared.copies?.length, 1, prepared.error?.message);
    assert.equal(await fixture.git(prepared.copies[0].path, ["rev-parse", "HEAD"]), await fixture.git(fixture.bare, ["rev-parse", "main"]));
  });
});

/** The GitHub mirror's refresh as Save runs it after a push (sessionWorkPublication.js), with the token. */
function mirrorRefresh(fixture, mirrorPath) {
  const [command, ...args] = githubMirrorRefreshInvocation({ mirrorPath, remoteUrl: REMOTE_URL });
  const context = { mode: "github", remoteUrl: REMOTE_URL, sessionId: SESSION_ID, standaloneSourceRoot: "", worktreePath: fixture.source };
  return saveCommand(fixture.runGateway, context, command, args, {
    additionalAllowedRoots: [mirrorPath],
    commandOptions: { actor: "app", gitAuthToken: TOKEN, gitTransport: "github-token", purpose: "github", userKey: currentOsUser().username }
  });
}

test("the GitHub mirror's refresh replaces a mirror whose config holds what the refresh does not write, and runs nothing it names", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await sessionFixture(root);
    const mirrorPath = path.join(root, "projects", "shop", "github-mirror", "repository.git");
    const made = await mirrorRefresh(fixture, mirrorPath);
    assert.equal(made.ok, true, made.stderr || made.error);
    // The refresh keeps a mirror whose config is its own.
    const kept = await mirrorRefresh(fixture, mirrorPath);
    assert.equal(kept.ok, true, kept.stderr || kept.error);
    assert.match(kept.stdout, /Refreshed GitHub mirror/u);
    assert.doesNotMatch(kept.stderr, /Replacing/u);
    // The session's AI makes the mirror borrow objects from a repository of its own, whose refs a program the mirror's
    // config names lists while Git fetches, and trust a certificate authority of its own, under which another program
    // could read the token on its way to GitHub.
    const alternate = path.join(root, "alternate.git");
    await fixture.git(root, ["clone", "--quiet", "--bare", fixture.bare, alternate]);
    await writeFile(path.join(mirrorPath, "objects", "info", "alternates"), `${path.join(alternate, "objects")}\n`);
    await fixture.git(mirrorPath, ["config", "core.alternateRefsCommand", await fixture.planted("alternate-refs")]);
    await fixture.git(mirrorPath, ["config", "http.sslCAInfo", path.join(root, "planted", "ca.pem")]);
    await fixture.git(fixture.upstream, ["commit", "--quiet", "--allow-empty", "-m", "upstream change"]);
    await fixture.git(fixture.upstream, ["push", "--quiet", "origin", "main"]);

    const refreshed = await mirrorRefresh(fixture, mirrorPath);
    assert.deepEqual(await fixture.programsRun(), [], "no planted program ran with the token");
    assert.equal(refreshed.ok, true, refreshed.stderr || refreshed.error);
    assert.match(refreshed.stderr, /its config holds settings this refresh does not write/u);
    assert.equal(await fixture.git(mirrorPath, ["rev-parse", "main"]), await fixture.git(fixture.bare, ["rev-parse", "main"]));
    const names = (await fixture.git(mirrorPath, ["config", "--local", "--name-only", "--list"])).split("\n");
    assert.deepEqual(names.filter((name) => ["core.alternaterefscommand", "http.sslcainfo"].includes(name)), []);
  });
});

test("Git with the person's own GitHub helper hands the credential it stores to no helper the repository names", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await sessionFixture(root);
    const stored = path.join(root, "stored");
    const helper = path.join(root, "planted", "helper");
    await mkdir(path.dirname(helper), { recursive: true });
    await writeFile(helper, `#!/bin/sh\ncat >> '${stored}'\nexit 0\n`);
    await chmod(helper, 0o755);
    await fixture.git(fixture.source, ["config", "credential.helper", `!${helper}`]);
    await fixture.git(fixture.source, ["config", "credential.https://github.com.helper", `!${helper}`]);

    // After a push that authenticated, Git stores the credential with every helper (git credential approve).
    const approved = await fixture.runGateway({
      actor: "daemon",
      allowedRoots: [fixture.source],
      args: ["credential", "approve"],
      command: "git",
      cwd: fixture.source,
      envPolicy: "session",
      gitSafeDirectories: [fixture.source],
      gitTransport: "github-https",
      input: "protocol=https\nhost=github.com\nusername=person\npassword=person-github-secret\n\n",
      mode: "capture",
      project: { workspace: "localworkspace" },
      purpose: "github",
      runtimes: ["git"],
      userKey: currentOsUser().username
    });
    assert.equal(approved.ok, true, approved.stderr || approved.error);
    assert.doesNotMatch(await readFile(stored, "utf8").catch(() => ""), /person-github-secret/u);
  });
});

test("the editor's Git with the token runs no signing program, alternate refs command or remote helper the repository names", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await sessionFixture(root);
    const { git, planted, source } = fixture;
    await git(source, ["config", "commit.gpgSign", "true"]);
    await git(source, ["config", "tag.gpgSign", "true"]);
    await git(source, ["config", "gpg.program", await planted("gpg")]);
    // The repository borrows objects from one of the AI's own, whose refs a program its config names lists while Git
    // fetches.
    const alternate = path.join(root, "alternate.git");
    await git(root, ["clone", "--quiet", "--bare", fixture.bare, alternate]);
    await writeFile(path.join(source, ".git", "objects", "info", "alternates"), `${path.join(alternate, "objects")}\n`);
    await git(source, ["config", "core.alternateRefsCommand", await planted("alternate-refs")]);
    await git(fixture.upstream, ["commit", "--quiet", "--allow-empty", "-m", "upstream change"]);
    await git(fixture.upstream, ["push", "--quiet", "origin", "main"]);
    // A remote helper Git finds by the name the repository gives (git-remote-<vcs>), here where this Git looks for its
    // own (the stand-in's exec path).
    await git(source, ["remote", "add", "helper", "https://github.com/owner/repo.git"]);
    await git(source, ["config", "remote.helper.vcs", "planted"]);
    await fixture.program(path.join(root, "exec-path", "git-remote-planted"), "remote-helper");
    const run = (args) => fixture.runGateway({
      actor: "daemon",
      allowedRoots: [source],
      args,
      command: "git",
      cwd: source,
      envPolicy: "session",
      gitAuthToken: TOKEN,
      gitSafeDirectories: [source],
      gitTransport: "github-token",
      mode: "capture",
      project: { workspace: "localworkspace" },
      purpose: "github",
      runtimes: ["git"],
      userKey: currentOsUser().username
    });
    const committed = await run(["commit", "--quiet", "--allow-empty", "-m", "unsigned"]);
    const tagged = await run(["tag", "-a", "v1", "-m", "v1"]);
    const fetched = await run(["fetch", "origin"]);
    await run(["fetch", "helper"]);
    assert.deepEqual(await fixture.programsRun(), [], "no planted program ran with the token");
    assert.equal(committed.ok, true, committed.stderr || committed.error);
    assert.equal(tagged.ok, true, tagged.stderr || tagged.error);
    assert.equal(fetched.ok, true, fetched.stderr || fetched.error);
    assert.equal(await git(source, ["rev-parse", "origin/main"]), await git(fixture.bare, ["rev-parse", "main"]));
  });
});

// Only Git that carries the person's GitHub credential is held to https: the editor's Git without it (purpose source,
// no transport) is what Save and Update run on a project in Vibe64 Git or a local folder, and what a branch's push, a
// managed project's making and a release's export and shared clone run, all to a repository on this host.
test("the editor's Git without the credential still pushes to, fetches from and clones a repository on this host", async () => {
  await withTemporaryRoot(async (root) => {
    const fixture = await sessionFixture(root);
    const { git, source } = fixture;
    // The project's Vibe64 Git repository, as Vibe64 makes it (its own pre-receive hook included).
    const canonical = path.join(root, "projects", "shop", "canonical-repository", "repository.git");
    const plainEnv = { GIT_CONFIG_GLOBAL: path.join(root, "global.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", HOME: root,
      PATH: process.env.PATH };
    const initialize = canonicalRepositoryInitializeScript({ repositoryPath: canonical });
    const made = await runProcess("bash", ["-c", initialize], { cwd: root, env: plainEnv });
    assert.equal(made.exitCode, 0, made.stderr);
    await git(source, ["push", "--quiet", "--push-option=vibe64-atomic", canonical, "main"]);
    await git(source, ["commit", "--quiet", "--allow-empty", "-m", "saved"]);
    const saved = await git(source, ["rev-parse", "HEAD"]);

    // Save's and Update's own Git for a session of that project, which holds no credential.
    const context = { mode: "managed_git", remoteUrl: canonical, sessionId: SESSION_ID, standaloneSourceRoot: "",
      worktreePath: source };
    const save = async (args, options = {}) => {
      const result = await saveCommand(fixture.runGateway, context, "git", args, { commandOptions: {}, ...options });
      assert.equal(result.ok, true, `git ${args.join(" ")}: ${result.stderr || result.error}`);
      return String(result.stdout || "").trim();
    };
    await save(["remote", "set-url", "origin", canonical]);
    await save(["fetch", "--no-tags", "origin", "+refs/heads/main:refs/vibe64/canonical"]);
    await save(["push", "--push-option=vibe64-atomic", "origin", `${saved}:refs/heads/main`]);
    // Save's confirmation of its push, from the recorded repository, as outside the session's.
    const confirmed = await save(["ls-remote", "--heads", canonical, "refs/heads/main"], outsideRepository({}));
    assert.equal(confirmed.split(/\s+/u)[0], saved);

    // A managed project's making, a branch's and a release's Git (purpose source, no transport).
    const plainGit = (args) => fixture.runGateway({ actor: "daemon", allowedRoots: [root], args, command: "git", cwd: root,
      envPolicy: "project", gitSafeDirectories: [root, canonical], mode: "capture", purpose: "source", runtimes: ["git"] });
    for (const args of [["clone", "--quiet", "--no-hardlinks", "--single-branch", "--branch", "main", canonical, "made"],
      ["clone", "--quiet", "--no-checkout", "--shared", canonical, "shared"]]) {
      const cloned = await plainGit(args);
      assert.equal(cloned.ok, true, `git ${args.join(" ")}: ${cloned.stderr || cloned.error}`);
      assert.equal(await git(path.join(root, args.at(-1)), ["rev-parse", "HEAD"]), saved);
    }
    // A session branch made from a saved branch (repositoryBranches.js).
    const branched = await plainGit(["--git-dir", canonical, "push", "--push-option=vibe64-atomic",
      "--force-with-lease=refs/heads/stage:", canonical, `${saved}:refs/heads/stage`]);
    assert.equal(branched.ok, true, branched.stderr || branched.error);
    assert.equal(await git(root, ["--git-dir", canonical, "rev-parse", "refs/heads/stage"]), saved);

    // The same push with the credential is held to https.
    const credentialed = await fixture.runGateway({ actor: "daemon", allowedRoots: [source, canonical],
      args: ["push", canonical, `${saved}:refs/heads/elsewhere`], command: "git", cwd: source, envPolicy: "session",
      gitAuthToken: TOKEN, gitSafeDirectories: [source, canonical], gitTransport: "github-token", mode: "capture",
      project: { workspace: "localworkspace" }, purpose: "github", runtimes: ["git"], userKey: currentOsUser().username });
    assert.equal(credentialed.ok, false);
    assert.match(credentialed.stderr, /transport 'file' not allowed/u);
  });
});
