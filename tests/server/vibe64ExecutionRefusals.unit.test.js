import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  assertManagedExecutionLifecycle,
  assertManagedExecutionRealUserCommand,
  assertManagedExecutionServiceFolderScope,
  assertManagedExecutionUsageRecorder,
  assertManagedExecutionWithinWorkflow,
  assertManagedExecutionWithinWorkSlice
} from "../../packages/vibe64-execution/src/host/managedExecution.js";
import { resolveVibe64CommandActor } from "../../packages/vibe64-execution/src/server/actor/resolveActor.js";
import { currentProcessIdentity } from "../../packages/vibe64-execution/src/server/actor/userIdentity.js";
import { gitEnv } from "../../packages/vibe64-execution/src/server/env/gitEnv.js";
import { isolatedProcessEnv } from "../../packages/vibe64-execution/src/server/env/isolatedProcessEnv.js";
import { processRunsAsActorAccount } from "../../packages/vibe64-execution/src/server/policy/permissionPolicy.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { blockedToolsText } from "../../packages/vibe64-execution/src/server/runtime/blockedTools.js";
import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";

const USERNAME = os.userInfo().username;

// What the helper refuses before it starts a managed unit, each refusal tried alone with what the request names.
test("a managed execution's lifecycle must be the one its mode has", () => {
  for (const [mode, lifecycle] of [["capture", "finite"], ["pty", "interactive"], ["detached", "service"]]) {
    assert.doesNotThrow(() => assertManagedExecutionLifecycle(mode, lifecycle), `${mode} is ${lifecycle}`);
  }
  for (const [mode, lifecycle] of [["capture", "service"], ["capture", ""], ["pty", "finite"], ["detached", "interactive"], ["detached", "finite"]]) {
    assert.throws(() => assertManagedExecutionLifecycle(mode, lifecycle),
      /^Error: Vibe64 exec helper rejected a managed execution lifecycle mismatch\.$/u, `${mode} is not ${lifecycle}`);
  }
});

test("a person's managed execution runs only a command the helper allows, and the daemon's and a staging account's own run any", () => {
  const owner = { username: `${DAEMON_USERNAME_PREFIX}shop` };
  const person = { username: "ada" };
  assert.doesNotThrow(() => assertManagedExecutionRealUserCommand("/usr/bin/gh", { owner, stagingAccount: null, targetUser: person }));
  assert.doesNotThrow(() => assertManagedExecutionRealUserCommand("/anywhere/tool", { owner, stagingAccount: null, targetUser: owner }));
  assert.doesNotThrow(() => assertManagedExecutionRealUserCommand("/anywhere/tool", { owner, stagingAccount: { username: "v64s_x" }, targetUser: person }));
  assert.throws(() => assertManagedExecutionRealUserCommand("/anywhere/tool", { owner, stagingAccount: null, targetUser: person }),
    /^Error: Vibe64 exec helper rejected an unsupported real-user managed command\.$/u);
  // The command's own name decides, not the folder it sits in.
  assert.throws(() => assertManagedExecutionRealUserCommand("/usr/bin/not-allowed", { owner, stagingAccount: null, targetUser: person }),
    /unsupported real-user managed command/u);
});

test("a staging account never runs the usage recorder", () => {
  assert.doesNotThrow(() => assertManagedExecutionUsageRecorder(null));
  assert.throws(() => assertManagedExecutionUsageRecorder({ username: "v64s_0123456789ab" }),
    /^Error: A staging account does not run the usage recorder\.$/u);
});

test("a managed service's folder is seen only by the workspace daemon's own executions", () => {
  const owner = { username: `${DAEMON_USERNAME_PREFIX}shop` };
  const person = { username: "ada" };
  assert.doesNotThrow(() => assertManagedExecutionServiceFolderScope("", { owner, stagingAccount: { username: "v64s_x" }, targetUser: person }));
  assert.doesNotThrow(() => assertManagedExecutionServiceFolderScope("mariadb", { owner, stagingAccount: null, targetUser: owner }));
  const refusal = /^Error: A managed service's folder is seen only by the workspace daemon's own executions\.$/u;
  assert.throws(() => assertManagedExecutionServiceFolderScope("mariadb", { owner, stagingAccount: null, targetUser: person }), refusal);
  assert.throws(() => assertManagedExecutionServiceFolderScope("mariadb", { owner, stagingAccount: { username: "v64s_x" }, targetUser: owner }), refusal);
});

test("an execution's limits may not exceed its work slice's, memory or tasks, and may equal them", () => {
  const work = { workMemoryMaxBytes: 4096, workTasksMax: 100 };
  assert.doesNotThrow(() => assertManagedExecutionWithinWorkSlice({ memoryMaxBytes: 4096, tasksMax: 100 }, work));
  const refusal = /^Error: Vibe64 exec helper rejected an execution limit above its work-slice limit\.$/u;
  assert.throws(() => assertManagedExecutionWithinWorkSlice({ memoryMaxBytes: 4097, tasksMax: 100 }, work), refusal);
  assert.throws(() => assertManagedExecutionWithinWorkSlice({ memoryMaxBytes: 4096, tasksMax: 101 }, work), refusal);
});

test("an execution for a workflow needs the workflow's group active and its limits within the workflow's", () => {
  const state = { activeState: "active", controlGroup: "/vibe64.slice/w.slice", finishedAt: "", memoryMaxBytes: 4096, tasksMax: 100 };
  const within = { memoryMaxBytes: 4096, tasksMax: 100 };
  assert.doesNotThrow(() => assertManagedExecutionWithinWorkflow(state, within));
  const noGroup = /^Error: Vibe64 exec helper rejected an execution without its active workflow group\.$/u;
  assert.throws(() => assertManagedExecutionWithinWorkflow({ ...state, activeState: "inactive" }, within), noGroup);
  assert.throws(() => assertManagedExecutionWithinWorkflow({ ...state, controlGroup: "" }, within), noGroup);
  assert.throws(() => assertManagedExecutionWithinWorkflow({ ...state, finishedAt: "2026-12-24T00:00:00.000Z" }, within), noGroup);
  const aboveWorkflow = /^Error: Vibe64 exec helper rejected an execution limit above its workflow limit\.$/u;
  assert.throws(() => assertManagedExecutionWithinWorkflow(state, { memoryMaxBytes: 4097, tasksMax: 100 }), aboveWorkflow);
  assert.throws(() => assertManagedExecutionWithinWorkflow(state, { memoryMaxBytes: 4096, tasksMax: 101 }), aboveWorkflow);
});

test("a person's or a user's command needs a user key from one of the places the request names it, and the daemon's and an app's need none", async () => {
  const refused = { code: "vibe64_command_actor_user_required", message: "A user key is required for real-user command execution." };
  for (const actor of ["person", "user", "owner-user"]) {
    await assert.rejects(resolveVibe64CommandActor({ actor }), refused, actor);
    await assert.rejects(resolveVibe64CommandActor({ actor, project: { ownerUserKey: "  " }, session: { metadata: {} } }), refused, actor);
  }
  // Each place names the person; the first one given wins, in this order.
  const places = [
    { userKey: USERNAME },
    { project: { ownerUserKey: USERNAME } },
    { project: { ownerUsername: USERNAME } },
    { project: { ownerUser: { username: USERNAME } } },
    { session: { metadata: { session_git_command_actor_user_key: USERNAME } } }
  ];
  for (const place of places) {
    const resolved = await resolveVibe64CommandActor({ actor: "person", ...place });
    assert.equal(resolved.actor, "person", JSON.stringify(place));
    assert.equal(resolved.requiresRealUser, true);
    assert.equal(resolved.credentialScope, "user");
    assert.equal(resolved.user.username, USERNAME);
  }
  const first = await resolveVibe64CommandActor({ actor: "person", userKey: USERNAME, project: { ownerUserKey: "nobody-here-at-all" } });
  assert.equal(first.user.username, USERNAME, "the request's own user key is read before the project's owner");

  for (const actor of [undefined, "", "daemon", "app"]) {
    const resolved = await resolveVibe64CommandActor({ actor });
    assert.equal(resolved.requiresRealUser, false, String(actor));
    assert.equal(resolved.credentialScope, actor || "daemon");
    assert.equal(resolved.stagingAccount, undefined);
  }
  const staging = await resolveVibe64CommandActor({ actor: "app", stagingAccount: USERNAME });
  assert.deepEqual([staging.actor, staging.stagingAccount, staging.requiresRealUser, staging.credentialScope, staging.user.username],
    ["app", true, false, "app", USERNAME]);
  // A staging account is the app's alone: the daemon's own command never takes one.
  assert.equal((await resolveVibe64CommandActor({ actor: "daemon", stagingAccount: USERNAME })).stagingAccount, undefined);
});

// The editor may run in another group than its account record names (12 Dec 2026, a managed host's shared group): its
// own actors still run as the account whose runtime folder and shell PATH they use, a person or a staging account never.
test("a command runs as the process's own account on the same uid in another group for the daemon and the app alone", () => {
  const { gid, uid } = currentProcessIdentity();
  const actor = (fields, user = {}) => ({ actor: "daemon", requiresRealUser: false, user: { gid, uid, ...user }, ...fields });
  assert.equal(processRunsAsActorAccount(actor({})), true, "the same uid and group");
  assert.equal(processRunsAsActorAccount(actor({}, { gid: gid + 1 })), true, "the daemon: same uid, another group");
  assert.equal(processRunsAsActorAccount(actor({ actor: "app" }, { gid: gid + 1 })), true, "the app: same uid, another group");
  assert.equal(processRunsAsActorAccount(actor({ requiresRealUser: true }, { gid: gid + 1 })), false, "a command that needs a real user");
  assert.equal(processRunsAsActorAccount(actor({ actor: "person", requiresRealUser: true }, { gid: gid + 1 })), false, "a person");
  assert.equal(processRunsAsActorAccount(actor({ actor: "person" }, { gid: gid + 1 })), false, "a person's actor, even not marked");
  assert.equal(processRunsAsActorAccount(actor({ actor: "app", stagingAccount: true }, { gid: gid + 1 })), false, "a staging account");
  assert.equal(processRunsAsActorAccount(actor({}, { gid: gid + 1, uid: uid + 1 })), false, "another uid");
  assert.equal(processRunsAsActorAccount(actor({ actor: "app" }, { gid: gid + 1, uid: uid + 1 })), false, "the app on another uid");
});

test("a command's runtime declaration is one line of at most 200 characters, and a refused tool's text names it as the place to add the runtime", () => {
  const request = (fields) => normalizeVibe64CommandRequest({ args: ["-s"], command: "bash", mode: "capture", ...fields });
  assert.equal(request({}).runtimeDeclaration, "");
  assert.equal(request({ runtimeDeclaration: "  genesis/stack.md  " }).runtimeDeclaration, "genesis/stack.md");
  assert.equal(request({ runtimeDeclaration: "x".repeat(200) }).runtimeDeclaration, "x".repeat(200));
  for (const runtimeDeclaration of ["a\nb", "a\rb", "a\0b", "x".repeat(201), 7, {}]) {
    assert.throws(() => request({ runtimeDeclaration }), { code: "vibe64_command_runtime_declaration_invalid" }, JSON.stringify(runtimeDeclaration));
  }

  const blocked = [{ tool: "python", runtime: "python" }];
  assert.equal(blockedToolsText(blocked, "genesis/stack.md"),
    "Blocked by Vibe64: python needs the Stack runtime `python`; add it to genesis/stack.md.");
  assert.equal(blockedToolsText(blocked), "Blocked by Vibe64: python needs the Stack runtime `python`.");
  // A tool no Stack runtime provides is not one to add anywhere.
  assert.equal(blockedToolsText([{ tool: "curl", runtime: "" }], "genesis/stack.md"),
    "Blocked by Vibe64: curl is not available to this command.");
  assert.equal(blockedToolsText([...blocked, { tool: "curl", runtime: "" }], "genesis/stack.md"),
    "Blocked by Vibe64: python needs the Stack runtime `python`; add it to genesis/stack.md.\n" +
    "Blocked by Vibe64: curl is not available to this command.");
});

// OpenCode's server runs with only what it needs of the host: a token or a database address in the server's own
// environment never reaches it, and what the caller adds cannot move its home, its path or its XDG folders.
test("an isolated process keeps only the base environment names, owns HOME, PATH and the XDG folders, and refuses a root that is not given", () => {
  const roots = {
    cacheRoot: "/iso/cache", configRoot: "/iso/config", dataRoot: "/iso/data", homeRoot: "/iso/home", stateRoot: "/iso/state"
  };
  const env = isolatedProcessEnv({
    DATABASE_URL: "mysql://secret", GITHUB_TOKEN: "ghp_secret", HOME: "/real/home", LANG: "C.UTF-8", PATH: "/usr/bin:/bin",
    SSL_CERT_FILE: "/real/certs/cert.pem", TZ: "UTC", XDG_CONFIG_HOME: "/real/config"
  }, {
    ...roots,
    extraEnv: { HOME: "/evil", OPENCODE_FLAG: "1", PATH: "/evil", XDG_CACHE_HOME: "/evil", XDG_CONFIG_HOME: "/evil", XDG_DATA_HOME: "/evil", XDG_STATE_HOME: "/evil" },
    pathEntries: ["/iso/bin", "relative/bin", "", "/iso/bin"]
  });
  assert.deepEqual(env, {
    HOME: "/iso/home",
    LANG: "C.UTF-8",
    OPENCODE_FLAG: "1",
    PATH: ["/iso/bin", "/usr/bin:/bin"].join(path.delimiter),
    SSL_CERT_FILE: "/real/certs/cert.pem",
    TZ: "UTC",
    XDG_CACHE_HOME: "/iso/cache",
    XDG_CONFIG_HOME: "/iso/config",
    XDG_DATA_HOME: "/iso/data",
    XDG_STATE_HOME: "/iso/state"
  });
  for (const [name, label] of [["homeRoot", "home"], ["cacheRoot", "cache"], ["configRoot", "config"], ["dataRoot", "data"], ["stateRoot", "state"]]) {
    for (const value of ["", "   ", undefined]) {
      assert.throws(() => isolatedProcessEnv({}, { ...roots, [name]: value }), (error) => {
        assert.equal(error.constructor, TypeError);
        assert.equal(error.message, `Isolated process ${label} root must be an absolute path.`);
        return true;
      }, `${name}=${JSON.stringify(value)}`);
    }
  }
  // With no PATH of its own to keep, what the caller adds is still not its PATH.
  assert.equal(isolatedProcessEnv({}, { ...roots, extraEnv: { PATH: "/evil", HOME: "/evil" } }).PATH, undefined);
  assert.equal(isolatedProcessEnv({}, roots).PATH, undefined, "no path at all stays unset");
});

function gitConfigOf(env) {
  return Array.from({ length: Number(env.GIT_CONFIG_COUNT || 0) }, (_, index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]);
}

// Save, Update and a checkpoint run in a repository an AI in the session writes the .git of, with Save's push
// credential in their environment: none of the repository's hooks and no fsmonitor may run there.
test("the editor's own Git switches off the repository's hooks and fsmonitor, an AI's own does not, and each transport carries its own credential rule", () => {
  // Hooks and fsmonitor first, then askpass, the editor and pager, signing, the ext:: transport and submodule recursion.
  const off = [
    ["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ["core.askPass", ""], ["core.editor", ":"],
    ["core.pager", "cat"], ["sequence.editor", ":"], ["commit.gpgSign", "false"], ["tag.gpgSign", "false"],
    ["push.gpgSign", "false"], ["merge.verifySignatures", "false"], ["log.showSignature", "false"],
    ["gpg.program", "gpg"], ["gpg.openpgp.program", "gpg"], ["gpg.x509.program", "gpgsm"], ["gpg.ssh.program", "ssh-keygen"],
    ["protocol.ext.allow", "never"], ["fetch.recurseSubmodules", "false"], ["push.recurseSubmodules", "no"],
    ["submodule.recurse", "false"]
  ];
  for (const purpose of ["source", "github"]) {
    const config = gitConfigOf(gitEnv({ request: { gitTransport: "anonymous", purpose } }));
    assert.deepEqual(config.slice(-off.length), off, purpose);
    assert.deepEqual(config[0], ["credential.helper", ""], "the anonymous transport clears every credential helper first");
  }
  for (const purpose of ["codex", "terminal"]) {
    assert.deepEqual(gitConfigOf(gitEnv({ request: { purpose } })), [], `${purpose} runs the session's own hooks`);
  }
  assert.deepEqual(gitConfigOf(gitEnv({ request: { gitTransport: "anonymous", purpose: "codex" } })), [["credential.helper", ""]]);

  // The editor's hooks-off entries come after the transport's, and a safe directory after both.
  const github = gitConfigOf(gitEnv({ request: { gitSafeDirectories: ["/srv/repo", "relative"], gitTransport: "github-https", purpose: "github" } }));
  // The gh transport too clears every credential helper Git's own config files name before its own.
  assert.deepEqual(github.slice(0, 4).map(([key]) => key),
    ["url.https://github.com/.insteadOf", "url.https://github.com/.insteadOf", "credential.helper", "credential.https://github.com.helper"]);
  assert.deepEqual(github[2], ["credential.helper", ""]);
  assert.deepEqual(github.slice(4), [...off, ["safe.directory", "/srv/repo"]]);

  const token = gitEnv({ request: { gitAuthToken: "t0ken", gitTransport: "github-token", purpose: "github" } });
  assert.equal(token.VIBE64_GIT_AUTH_TOKEN, "t0ken");
  assert.equal(token.GIT_TERMINAL_PROMPT, "0");
  const tokenConfig = gitConfigOf(token);
  assert.deepEqual(tokenConfig.find(([key]) => key === "credential.helper"), ["credential.helper", ""]);
  assert.equal(tokenConfig.findIndex(([key]) => key === "credential.helper") < tokenConfig.findIndex(([key]) => key === "credential.https://github.com.helper"), true,
    "every helper the repository's config names is cleared before the token's one");
  assert.deepEqual(tokenConfig.slice(-off.length), off);
  assert.throws(() => gitEnv({ request: { gitTransport: "github-token", purpose: "github" } }),
    { code: "vibe64_command_git_auth_token_required", message: "Token-backed GitHub transport requires a gitAuthToken." });
});
