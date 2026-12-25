import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import {
  __testables,
  createAgentEnvCommandService,
  prepareAgentEnvCommand
} from "../../packages/vibe64-terminals/src/server/agentEnvCommand.js";
import { NO_STAGING_ENVIRONMENT } from "../../packages/vibe64-terminals/src/server/stagingEnvironment.js";
import { NO_SAVED_ENV_VALUE_LINKS } from "../../packages/vibe64-terminals/src/server/savedEnvValueLinks.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { openRequest, withSessionRequests } from "../fixtures/agentEnvRequests.js";

const OWNER = Object.freeze({ role: "owner", username: "owner" });
const MEMBER = Object.freeze({ role: "member", username: "member" });
const REFUSAL = "AI sessions may not use this project's staging: the workspace owner turns it on in Staging.";

// The session's AI works on the request `actor` sent.
function projectService(sessionId, actor) {
  return withSessionRequests({
    async readCurrentProject() {
      return { projectRoot: "/srv/projects/demo", slug: "demo" };
    },
    async readEnv() {
      return { env: { records: [] }, ok: true };
    },
    async runInProjectContext(_slug, operation) {
      return operation();
    }
  }, new Map([[sessionId, openRequest(actor)]]));
}

// A host that lets only the owner's sessions use staging, while its tick is on.
function stagingHost({ enabled = true, configPath = "/srv/state/demo/staging-ssh/config" } = {}) {
  const state = { enabled, opened: [], reads: [] };
  function refusal(actor) {
    if (!state.enabled) return { code: "vibe64_staging_ai_access_off", error: REFUSAL, ok: false };
    if (actor?.role !== "owner") return { code: "vibe64_owner_required", error: "Only the workspace owner's sessions may use staging.", ok: false };
    return null;
  }
  return {
    state,
    isUserValueRecord: () => false,
    async openStagingSsh(input) {
      state.opened.push(input);
      return refusal(input.actor) || { configPath, ok: true };
    },
    async readStagingStatus({ actor }) {
      const refused = refusal(actor);
      return { staging: { aiAccess: { enabled: !refused, reason: refused?.error || "" }, state: "on-staging" }, ok: true };
    },
    async readStagingValues(input) {
      state.reads.push(input);
      return refusal(input.actor) || {
        ok: true,
        releaseId: "20261111_080000z-ab12cd34",
        variables: [
          { key: "DB_PASSWORD", value: "s3cr'et value" },
          { key: "DB_HOST", value: "127.0.0.1" }
        ].filter((variable) => input.keys.length === 0 || input.keys.includes(variable.key))
      };
    },
    async readRecords() {
      return { ok: true, records: [] };
    },
    async removeVariable() {
      return { ok: true };
    },
    async setVariable() {
      return { ok: true };
    }
  };
}

async function boundCommand(staging, actor = OWNER, sessionId = "owner-session") {
  const command = createAgentEnvCommandService({
    logger: silentLogger,
    stagingEnvironmentProvider: staging,
    project: projectService(sessionId, actor),
    savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS
  });
  await runWithProjectRequestContext({ slug: "demo", vibe64User: actor }, () => command.bindSession(sessionId));
  return command;
}

function run(command, args) {
  return command.run({ args, sessionId: "owner-session" });
}

function runProcess(file, args, env, cwd = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr, stdout }));
  });
}

test("env get and export staging give the staging release's values to a session the host allows, and say why not otherwise", async () => {
  const staging = stagingHost();
  const owner = await boundCommand(staging);

  const value = await run(owner, ["get", "staging", "DB_PASSWORD"]);
  assert.equal(value.exitCode, 0, value.stderr);
  assert.equal(value.stdout, "s3cr'et value\n");
  // The host hears who asks, from which session, for which project and which key, so it can decide and record it.
  assert.deepEqual(staging.state.reads.at(-1),
    { actor: OWNER, keys: ["DB_PASSWORD"], projectSlug: "demo", sessionId: "owner-session" });

  const exported = await run(owner, ["export", "staging"]);
  assert.equal(exported.exitCode, 0, exported.stderr);
  assert.match(exported.stdout, /^# The Env release 20261111_080000z-ab12cd34 runs with: staging's secrets\./u);
  assert.match(exported.stdout, /^export DB_HOST='127\.0\.0\.1'\nexport DB_PASSWORD='s3cr'\\''et value'$/mu);
  assert.deepEqual(staging.state.reads.at(-1).keys, []);

  const json = JSON.parse((await run(owner, ["get", "staging", "DB_HOST", "--json"])).stdout);
  assert.deepEqual(json, { key: "DB_HOST", ok: true, releaseId: "20261111_080000z-ab12cd34", value: "127.0.0.1" });

  const missing = await run(owner, ["get", "staging", "NOT_THERE"]);
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /The staging release 20261111_080000z-ab12cd34 runs without NOT_THERE\./u);

  for (const args of [["get", "development", "DB_HOST"], ["get", "staging"], ["export", "staging", "DB_HOST"]]) {
    const wrong = await run(owner, args);
    assert.equal(wrong.exitCode, 2, args.join(" "));
  }

  const member = await run(await boundCommand(staging, MEMBER), ["get", "staging", "DB_PASSWORD"]);
  assert.equal(member.exitCode, 1);
  assert.equal(member.stderr, "Only the workspace owner's sessions may use staging.\n");

  staging.state.enabled = false;
  const off = await run(owner, ["export", "staging"]);
  assert.equal(off.exitCode, 1);
  assert.equal(off.stderr, `${REFUSAL}\n`);
  assert.doesNotMatch(String(off.stdout ?? ""), /s3cr/u);
});

test("staging ssh-config answers with the host's configuration only for a session it allows, with the command line for its record", async () => {
  const staging = stagingHost();
  const owner = await boundCommand(staging);

  const opened = await run(owner, ["staging", "ssh-config", "--", "ssh", "staging", "ls", "-la"]);
  assert.equal(opened.exitCode, 0, opened.stderr);
  assert.equal(opened.stdout, "/srv/state/demo/staging-ssh/config\n");
  assert.deepEqual(staging.state.opened.at(-1),
    { actor: OWNER, command: "ssh staging ls -la", projectSlug: "demo", sessionId: "owner-session" });

  const status = await run(owner, ["staging", "status"]);
  assert.match(status.stdout, /^AI access to staging: on for this session \(ssh staging; vibe64-helper env get\|export staging\)$/mu);
  // With how to treat real people's data there, and where its commands are listed.
  assert.match(status.stdout, /^ {2}It may hold real people's data: when possible read first, back up what you will change/mu);
  assert.match(status.stdout, /vibe64-helper staging --help lists what works there \(staging-logs, staging-enter, \.\.\.\)\.$/mu);

  for (const args of [["staging", "ssh-config", "--json"], ["staging", "status", "--", "ls"], ["status", "--", "ls"]]) {
    assert.equal((await run(owner, args)).exitCode, 2, args.join(" "));
  }

  staging.state.enabled = false;
  const off = await run(owner, ["staging", "ssh-config", "--", "ssh", "staging"]);
  assert.equal(off.exitCode, 1);
  assert.equal(off.stderr, `${REFUSAL}\n`);
  assert.match((await run(owner, ["staging", "status"])).stdout,
    new RegExp(`^AI access to staging: off — ${REFUSAL.replace(/[.]/gu, "\\$&")}$`, "mu"));
});

test("an installation without staging refuses staging values and ssh, and installs no ssh wrapper", async () => {
  const command = await boundCommand(NO_STAGING_ENVIRONMENT);
  for (const args of [["get", "staging", "DB_HOST"], ["export", "staging"], ["staging", "ssh-config"]]) {
    const result = await run(command, args);
    assert.equal(result.exitCode, 1, args.join(" "));
    assert.equal(result.stderr, "This Vibe64 installation does not publish projects.\n");
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-no-staging-"));
  try {
    await prepareAgentEnvCommand({ commandService: command, sessionId: "owner-session", wrapperHostDir: root });
    await assert.rejects(access(path.join(root, "ssh")), { code: "ENOENT" });
  } finally {
    await command.closeAllForSession("owner-session");
    await rm(root, { force: true, recursive: true });
  }
});

test("the session's ssh wrapper runs ssh with the host's staging configuration only for the staging host", async (t) => {
  try {
    await access("/usr/bin/ssh");
  } catch {
    // Public's server tests (`npm run test:full`, part of `npm run verify`) run it on a host with OpenSSH; no other run does.
    t.skip("this host has no /usr/bin/ssh: public's server tests (npm run test:full) cover this on a host with openssh-client");
    return;
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-staging-ssh-"));
  const configPath = path.join(root, "staging.config");
  const staging = stagingHost({ configPath });
  const command = await boundCommand(staging);
  try {
    await writeFile(configPath, "Host staging\n  HostName 127.0.0.1\n  User v64s_0123456789ab\n", { mode: 0o600 });
    const prepared = await runWithProjectRequestContext({ slug: "demo", vibe64User: OWNER },
      () => prepareAgentEnvCommand({ commandService: command, sessionId: "owner-session", wrapperHostDir: root }));
    for (const name of ["ssh", "scp", "sftp"]) {
      assert.equal((await stat(path.join(root, name))).mode & 0o777, 0o755, name);
    }
    const env = { ...process.env, ...prepared.env, PATH: `${root}:${process.env.PATH}` };

    // ssh -G prints the configuration it would use and connects nowhere.
    const resolved = await runProcess(path.join(root, "ssh"), ["-G", "staging"], env);
    assert.equal(resolved.code, 0, resolved.stderr);
    assert.match(resolved.stdout, /^hostname 127\.0\.0\.1$/mu);
    assert.match(resolved.stdout, /^user v64s_0123456789ab$/mu);
    assert.equal(staging.state.opened.at(-1).command, "ssh -G staging");

    // -F /dev/null: the system ssh reads neither the account's ~/.ssh/config nor the machine's, whose Host entries
    // could print another hostname.
    const elsewhere = await runProcess(path.join(root, "ssh"), ["-F", "/dev/null", "-G", "example.test"], env);
    assert.equal(elsewhere.code, 0, elsewhere.stderr);
    assert.match(elsewhere.stdout, /^hostname example\.test$/mu);
    assert.equal(staging.state.opened.length, 1, "another host never asks for staging");

    staging.state.enabled = false;
    const refused = await runProcess(path.join(root, "ssh"), ["-G", "staging"], env);
    assert.equal(refused.code, 255);
    assert.equal(refused.stderr, `${REFUSAL}\n`);
    assert.equal(refused.stdout, "");
  } finally {
    await command.closeAllForSession("owner-session");
    await rm(root, { force: true, recursive: true });
  }
});

test("the ssh wrappers name the system command and quote the Env command's path", () => {
  const source = __testables.stagingSshWrapperSource("scp", "/srv/it's here/vibe64-env");
  assert.match(source, /^#!\/bin\/sh\n/u);
  assert.match(source, /config="\$\('\/srv\/it'\\''s here\/vibe64-env' staging ssh-config -- scp "\$@"\)" \|\| exit 255/u);
  assert.match(source, /exec \/usr\/bin\/scp -F "\$config" "\$@"\nfi\n/u);
  assert.match(source, /\nexec \/usr\/bin\/scp "\$@"\n$/u);
});

test("the ssh wrappers ask for staging only when the command's destination is the host staging", async (t) => {
  for (const name of ["ssh", "scp", "sftp"]) {
    try {
      await access(`/usr/bin/${name}`);
    } catch {
      // Public's server tests (`npm run test:full`, part of `npm run verify`) run it on a host with OpenSSH; no other run does.
      t.skip(`this host has no /usr/bin/${name}: public's server tests (npm run test:full) cover this on a host with openssh-client`);
      return;
    }
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-staging-destination-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  // A stand-in Env command that notes each command line it is asked about and refuses, as a host with the tick off.
  const asked = path.join(root, "asked");
  const envCommand = path.join(root, "vibe64-env");
  await writeFile(envCommand, `#!/bin/sh\nshift 3\nprintf '%s\\n' "$*" >> '${asked}'\necho refused >&2\nexit 1\n`, { mode: 0o755 });
  for (const name of ["ssh", "scp", "sftp"]) {
    await writeFile(path.join(root, name), __testables.stagingSshWrapperSource(name, envCommand), { mode: 0o755 });
  }
  // Never a connection: ssh -G only prints its configuration, and every other host's command fails at once.
  const nowhere = ["-o", "ProxyCommand=false", "-o", "BatchMode=yes"];
  const cases = [
    ["ssh", ["-G", "example.test", "ls", "staging"], false],
    ["ssh", ["-G", "-l", "staging", "example.test"], false],
    ["ssh", ["-G", "-oUser=staging", "example.test"], false],
    ["ssh", ["-G", "staging.example.test", "staging"], false],
    ["ssh", ["-G", "-p", "2222", "staging"], true],
    ["ssh", ["-vG", "-p2222", "deploy@staging", "uptime"], true],
    ["ssh", ["-G", "--", "staging"], true],
    ["ssh", ["-G", "ssh://staging:22"], true],
    ["scp", [...nowhere, "staging", "example.test:copy"], false],
    ["scp", [...nowhere, "-i", "staging:key", "missing-a", "missing-b"], false],
    ["scp", [...nowhere, "-r", "dist", "staging:app/"], true],
    ["scp", [...nowhere, "file", "deploy@staging:"], true],
    ["scp", [...nowhere, "scp://staging/dir", "."], true],
    ["sftp", [...nowhere, "-b", "staging", "example.test"], false],
    ["sftp", [...nowhere, "-P", "2222", "staging:dir"], true],
    ["sftp", [...nowhere, "deploy@staging"], true]
  ];
  for (const [name, caseArgs, staging] of cases) {
    await rm(asked, { force: true });
    // A command that runs the system's tool reads no ssh configuration of the account's or the machine's (-F /dev/null,
    // which all three take): a Host entry, a Match exec or an Include there would change what it does on that host alone.
    const args = staging ? caseArgs : ["-F", "/dev/null", ...caseArgs];
    const result = await runProcess(path.join(root, name), args, { ...process.env, PATH: `${root}:${process.env.PATH}` }, root);
    const line = `${name} ${args.join(" ")}`;
    if (staging) {
      assert.equal(await readFile(asked, "utf8"), `${line}\n`, line);
      assert.equal(result.code, 255, line);
      assert.equal(result.stderr, "refused\n", line);
    } else {
      await assert.rejects(access(asked), { code: "ENOENT" }, `${line} must run the system's ${name} unchanged`);
    }
  }
  // The system ssh as it is given, reading no ssh configuration of the account's or the machine's.
  const elsewhere = await runProcess(path.join(root, "ssh"), ["-F", "/dev/null", "-G", "example.test", "ls", "staging"], process.env, root);
  assert.equal(elsewhere.code, 0, elsewhere.stderr);
  assert.match(elsewhere.stdout, /^hostname example\.test$/mu);
});
