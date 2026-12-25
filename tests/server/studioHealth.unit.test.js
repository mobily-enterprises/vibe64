import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createService
} from "../../packages/studio-health/src/server/service.js";
import { configureVibe64Host } from "@local/vibe64-execution/server";
import {
  isValidPlaywrightBrowserLaunchOutput,
  playwrightBrowserLaunchCommandArgs
} from "../../packages/vibe64-execution/src/server/runtime/browserRuntime.js";

// Health's AI commands row starts its own helper as `sh -c '"$0"' <helper>`, as a session's shell starts its helper.
const isAiCommandProbe = (command, args = []) => command === "sh" && args[1] === '"$0"';

function successfulCommandResult(command = "", args = []) {
  const commandText = String(command);
  const script = args.join(" ");
  if (isAiCommandProbe(commandText, args)) {
    return { ok: true, output: "AI commands start here." };
  }
  if (commandText.endsWith("/genesis")) {
    return { ok: true, output: "Usage:\n  genesis init" };
  }
  if (script.includes("Playwright runtime ready:")) {
    return {
      ok: true,
      output: "Playwright runtime ready: Version 1.61.1; manifest /srv/host-tools/playwright/runtime.env"
    };
  }
  if (script.includes("Playwright browser launched:")) {
    return {
      ok: true,
      output: "Playwright browser launched: /srv/host-tools/playwright/browsers/chromium-123/chrome"
    };
  }
  const outputByCommand = {
    claude: "2.1.0 (Claude Code)",
    codex: "codex-cli 0.1.0",
    opencode: "1.18.31",
    gh: "gh version 2.96.0",
    git: "git version 2.54.0",
    node: "v26.5.0",
    rg: "ripgrep 15.1.0"
  };
  return {
    ok: true,
    output: outputByCommand[path.basename(commandText)] || "available"
  };
}

// The environment Health reads, the test's own: no HOME, PATH or VIBE64_* of the machine that runs it changes a row. Its
// PATH holds an `apt-get`, so every host shows the same install lines (Health picks them by finding apt-get on PATH).
function healthEnv(studioRoot) {
  const bin = path.join(studioRoot, "tools");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "apt-get"), "#!/bin/sh\n", { mode: 0o755 });
  // The AI commands row writes its helper in this folder, which Health otherwise takes from the account's own home.
  return { HOME: path.join(studioRoot, "home"), PATH: bin, VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(studioRoot, "attachments") };
}

// Health on a host with runtime packs checks the pinned tools.
function withRuntimePacks(t, root) {
  configureVibe64Host({ runtimePackRoot: path.join(root, "runtime-packs") });
  t.after(() => configureVibe64Host(null));
  return path.join(root, "runtime-packs");
}

test("Studio Health reports explicit platform checks without repairs", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), "{}\n", "utf8");
  withRuntimePacks(t, studioRoot);
  const commandCalls = [];
  const service = createService({
    env: healthEnv(studioRoot),
    connections: {
      checkCustomEndpoints: async () => [],
      async getStatus(input) {
        assert.equal(input.providerIds, undefined);
        return {
          ok: true,
          connections: [
            { connected: true, id: "ai", label: "AI connection", status: "connected" },
            { connected: true, id: "github", status: "connected" }
          ]
        };
      }
    },
    project: {
      async listProjects() {
        return {
          ok: true,
          projects: [{ slug: "example" }]
        };
      }
    },
    async runCommand({ args, command, mode, purpose }) {
      commandCalls.push({ args, command, mode, purpose });
      return successfulCommandResult(command, args);
    },
    studioRoot
  });

  const result = await service.inspect({
    vibe64User: { role: "owner" }
  });

  assert.equal(result.ok, true);
  assert.equal(result.healthy, true);
  assert.equal(result.summary.failed, 0);
  assert.deepEqual(result.checks.map((check) => check.id), [
    "workspace",
    "ai-auth",
    "github-auth",
    "node",
    "git",
    "github-cli",
    "ripgrep",
    "codex",
    "ai-commands",
    "genesis",
    "playwright",
    "playwright-browser"
  ]);
  assert.equal(commandCalls.length, 9);
  // The host's Codex check is the original one: same command, label and wording.
  const codex = result.checks.find((check) => check.id === "codex");
  assert.equal(codex.label, "Codex CLI");
  assert.equal(codex.expected, "The managed operator CLI pack exposes Codex.");
  assert.ok(commandCalls.some((call) => call.command === "codex" && call.args[0] === "--version"));
  assert.equal(commandCalls.every((call) => call.mode === "capture"), true);
  assert.equal(commandCalls.every((call) => call.purpose === "health"), true);
});

test("a Genesis Vibe64 cannot locate fails only its own Health row", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-genesis-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), "{}\n", "utf8");
  withRuntimePacks(t, studioRoot);
  const service = createService({
    env: healthEnv(studioRoot),
    connections: {
      checkCustomEndpoints: async () => [],
      async getStatus() {
        return { ok: true, connections: [{ connected: true, id: "ai", label: "AI connection", status: "connected" },
          { connected: true, id: "github", status: "connected" }] };
      }
    },
    genesisBinDirectory() {
      throw new Error("Cannot find package 'genesis-compiler'.");
    },
    project: { async listProjects() { return { ok: true, projects: [{ slug: "example" }] }; } },
    async runCommand({ args, command }) {
      return successfulCommandResult(command, args);
    },
    studioRoot
  });

  const result = await service.inspect({ vibe64User: { role: "owner" } });

  assert.equal(result.ok, true);
  assert.equal(result.healthy, false);
  assert.equal(result.summary.failed, 1);
  const genesis = result.checks.find((check) => check.id === "genesis");
  assert.equal(genesis.status, "fail");
  assert.match(genesis.observed, /Cannot find package 'genesis-compiler'/u);
});

test("Studio Health shows a stopped custom model endpoint as a warning that never blocks", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-custom-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), "{}\n", "utf8");
  withRuntimePacks(t, studioRoot);
  let reads = 0;
  const service = createService({
    env: healthEnv(studioRoot),
    connections: {
      async checkCustomEndpoints() {
        reads += 1;
        return [
          { engineId: "codex", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.5:4b", answers: true },
          { engineId: "claude", baseUrl: "http://192.168.1.20:11434", model: "qwen3.5:4b", answers: false }
        ];
      },
      getStatus: async () => ({ ok: true, connections: [{ connected: true, id: "ai", label: "AI connection" }] })
    },
    project: { listProjects: async () => ({ ok: true, projects: [{ slug: "example" }] }) },
    runCommand: async ({ args, command }) => successfulCommandResult(command, args),
    studioRoot
  });

  const result = await service.inspect({ vibe64User: { role: "owner" } });
  assert.equal(reads, 1);
  assert.equal(result.healthy, true);
  const codex = result.checks.find((check) => check.id === "custom-endpoint-codex");
  assert.deepEqual([codex.label, codex.status, codex.need], ["Custom endpoint · Codex", "pass", "optional"]);
  assert.equal(codex.observed, "It answers. Codex uses qwen3.5:4b there.");
  const claude = result.checks.find((check) => check.id === "custom-endpoint-claude");
  assert.deepEqual([claude.status, claude.need, claude.observed], ["warn", "optional", "Nothing answers at http://192.168.1.20:11434."]);
  assert.equal(claude.explanation, "Start your model server, then refresh Health. Vibe64 never starts it.");
});

test("a saved custom endpoint Health cannot read warns in its own optional row and hides no other row", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-custom-unreadable-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), "{}\n", "utf8");
  withRuntimePacks(t, studioRoot);
  const service = createService({
    env: healthEnv(studioRoot),
    connections: {
      async checkCustomEndpoints() {
        throw new SyntaxError("Unexpected end of JSON input");
      },
      getStatus: async () => ({ ok: true, connections: [{ connected: true, id: "ai", label: "AI connection" }] })
    },
    project: { listProjects: async () => ({ ok: true, projects: [{ slug: "example" }] }) },
    runCommand: async ({ args, command }) => successfulCommandResult(command, args),
    studioRoot
  });

  const result = await service.inspect({ vibe64User: { role: "owner" } });
  assert.equal(result.ok, true);
  assert.equal(result.healthy, true, "an optional row never blocks");
  assert.ok(["workspace", "ai-auth", "codex", "genesis"].every((id) => result.checks.some((check) => check.id === id)));
  const rows = result.checks.filter((check) => check.id.startsWith("custom-endpoint"));
  assert.deepEqual(rows.map((check) => [check.id, check.status, check.need, check.group]),
    [["custom-endpoints", "warn", "optional", "Credentials"]]);
  assert.equal(rows[0].observed, "Vibe64 could not read the saved custom endpoints: Unexpected end of JSON input");
  assert.equal(result.summary.optionalMissing, 1);
});

test("Studio Health reports unavailable checks without inventing readiness", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-fail-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), "{}\n", "utf8");
  withRuntimePacks(t, studioRoot);
  const service = createService({
    env: healthEnv(studioRoot),
    connections: {
      checkCustomEndpoints: async () => [],
      async getStatus() {
        throw new Error("Account service unavailable.");
      }
    },
    project: {
      async listProjects() {
        return { ok: false, error: "Catalog unavailable." };
      }
    },
    async runCommand() {
      return { ok: false, output: "Runtime pack unavailable." };
    },
    studioRoot
  });

  const result = await service.inspect();

  assert.equal(result.ok, true);
  assert.equal(result.healthy, false);
  assert.equal(result.summary.failed, result.summary.total);
  assert.match(result.checks.find((check) => check.id === "workspace").observed, /Catalog unavailable/u);
  assert.match(result.checks.find((check) => check.id === "accounts-auth").observed, /Account service unavailable/u);
  assert.match(result.checks.find((check) => check.id === "genesis").observed, /Runtime pack unavailable/u);
});

// The shared tool check runs `sh -c <probe> probe <skip> <version> <commands...>`:
// a found tool prints its path, then its version output.
function probeResult(args = [], versions = {}) {
  const name = args.slice(5).find((command) => Object.hasOwn(versions, command));
  if (!name) return { ok: false, exitCode: 127, output: "" };
  const version = versions[name];
  return version === null
    ? { ok: false, exitCode: 1, output: `/usr/bin/${name}\nbroken` }
    : { ok: true, output: `/usr/bin/${name}\n${version}` };
}

function isProbe(command, args = []) {
  return command === "sh" && args[2] === "probe";
}

test("without runtime packs Health counts only what is needed; one AI tool is enough", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-own-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), JSON.stringify({ engines: { node: "26.x" } }), "utf8");
  const versions = { node: "v26.12.1", git: "git version 2.53.0", codex: "codex-cli 0.163.0" };
  const service = createService({
    env: healthEnv(studioRoot),
    connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [
      { connected: true, id: "ai", status: "connected" },
      { connected: false, required: false, id: "github", status: "signed_out" }
    ] }) },
    project: { listProjects: async () => ({ ok: true, projects: [] }) },
    async runCommand({ args, command }) {
      if (isProbe(command, args)) return probeResult(args, versions);
      return args.join(" ").includes("playwright_command")
        ? { ok: false, error: "Command failed with exit code 1: bash", output: "Playwright is not installed." }
        : successfulCommandResult(command, args);
    },
    studioRoot
  });

  const result = await service.inspect();
  const byId = Object.fromEntries(result.checks.map((check) => [check.id, check]));
  assert.equal(byId.toolchain, undefined);
  assert.equal(result.healthy, true, "Codex alone is enough; the rest is optional");
  assert.deepEqual(result.checks.filter((check) => check.need === "needed").map((check) => check.id),
    ["node", "git", "ai-tool", "ai-auth", "workspace", "ai-commands", "genesis"]);
  assert.equal(result.summary.failed, 0);
  assert.equal(result.summary.total, 7);
  assert.equal(result.summary.optionalMissing, 5, "Claude, opencode, GitHub CLI, ripgrep and one Playwright row");
  assert.equal(byId["ai-tool"].observed, "Codex 0.163.0");
  assert.equal(byId.node.observed, "Node.js 26.12.1 · /usr/bin/node");
  assert.equal(byId.claude.status, "warn");
  assert.equal(byId.claude.observed, "Claude Code isn't installed on this computer.");
  assert.equal(byId.claude.tool.install.command, "curl -fsSL https://claude.ai/install.sh | bash");
  assert.equal(byId["playwright-browser"], undefined, "no second row for the browser Playwright would install");
  assert.equal(byId.playwright.status, "warn");
  assert.match(byId.playwright.tool.install.command, /^npx playwright install/u);

  versions.node = "v24.1.0";
  delete versions.codex;
  const outdated = await service.inspect();
  const after = Object.fromEntries(outdated.checks.map((check) => [check.id, check]));
  assert.equal(outdated.healthy, false);
  assert.equal(outdated.summary.failed, 2);
  assert.equal(after.node.observed, "Node.js 24.1.0 is installed; Vibe64 needs Node.js 26.");
  assert.match(after.node.tool.install.command, /mise use -g node@26$/u);
  assert.equal(after["ai-tool"].observed, "No AI tool is installed on this computer yet.");
});

test("without runtime packs a tool that is there but fails is not counted as installed", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-plain-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), JSON.stringify({ engines: { node: "26.x" } }), "utf8");
  const service = createService({
    env: healthEnv(studioRoot),
    connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
    project: { listProjects: async () => ({ ok: true, projects: [] }) },
    async runCommand({ args, command }) {
      return isProbe(command, args)
        ? probeResult(args, { node: "v26.1.0", git: null, claude: "2.1.0 (Claude Code)" })
        : successfulCommandResult(command, args);
    },
    studioRoot
  });

  const { checks } = await service.inspect();
  const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
  assert.equal(byId.git.status, "fail");
  assert.equal(byId.git.observed, "Git is at /usr/bin/git but didn't start.");
  assert.doesNotMatch(byId["github-cli"].explanation, /pinned/u);
});

// 18 Nov: on a host whose homes are mounted noexec, every command a Claude Code session ran failed before it started
// ("exit 126 ... Permission denied"): the session's helpers were below the home. The row starts a helper from the
// session helpers' folder as a session's shell does, with the command the host would run, and names the noexec mount.
test("Health's AI commands row starts a helper where sessions keep theirs, and names a noexec mount that refuses it", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-health-ai-commands-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const studioRoot = path.join(root, "studio");
  await mkdir(studioRoot);
  await writeFile(path.join(studioRoot, "package.json"), JSON.stringify({ engines: { node: "26.x" } }), "utf8");
  const helpers = path.join(root, "session-helpers");
  const calls = [];
  // The host's own start of the command: here, this machine's sh, as the managed command path runs it.
  const run = ({ args, command, cwd }) => {
    const ran = spawnSync(command, args, { cwd, encoding: "utf8" });
    return { ok: ran.status === 0, exitCode: ran.status, output: `${ran.stdout}${ran.stderr}`.trim() };
  };
  const inspect = async ({ runCommand = run, mountTable } = {}) => {
    const service = createService({
      connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
      env: { ...healthEnv(studioRoot), VIBE64_CODEX_ATTACHMENTS_ROOT: helpers },
      ...(mountTable ? { mountTable } : {}),
      project: { listProjects: async () => ({ ok: true, projects: [] }) },
      async runCommand(options) {
        if (!isAiCommandProbe(options.command, options.args)) return successfulCommandResult(options.command, options.args);
        calls.push(options);
        return runCommand(options);
      },
      studioRoot
    });
    return (await service.inspect()).checks.find((check) => check.id === "ai-commands");
  };

  const ran = await inspect();
  assert.deepEqual([ran.status, ran.need, ran.group], ["pass", "needed", "AI tools"]);
  assert.equal(ran.observed, `A command started from ${helpers}.`);
  const [call] = calls;
  assert.deepEqual([call.actor, call.mode, call.purpose, call.cwd], ["app", "capture", "health", studioRoot]);
  // A folder made for this check alone, removed after it.
  const fresh = new RegExp(`^${path.join(helpers, "codex-git-command")}/health-check-[A-Za-z0-9]{6}/vibe64-command-check$`, "u");
  assert.match(call.args[2], fresh);
  assert.deepEqual(await readdir(path.join(helpers, "codex-git-command")), []);

  // Where the kernel refuses it: the shell's own words, and the noexec mount from the mount table.
  const refused = { ok: false, exitCode: 126, output: `sh: 1: ${call.args[2]}: Permission denied` };
  const table = (options) => [`22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw`,
    `33 22 0:30 / ${root} rw,nosuid,nodev,${options},relatime shared:2 - ext4 /dev/sda2 rw`].join("\n");
  const noexec = await inspect({ runCommand: () => refused, mountTable: async () => table("noexec") });
  assert.equal(noexec.status, "fail");
  assert.equal(noexec.observed, [`exit 126 … sh: 1: ${call.args[2]}: Permission denied`,
    `${helpers} is on a noexec mount (${root}): no program starts there.`].join("\n"));
  assert.match(noexec.explanation, /VIBE64_CODEX_ATTACHMENTS_ROOT\) must be on a mount where programs may start/u);
  // Refused on a mount that allows programs: the exit and the words, and no mount blamed.
  const other = await inspect({ runCommand: () => refused, mountTable: async () => table("exec") });
  assert.equal(other.observed, `exit 126 … sh: 1: ${call.args[2]}: Permission denied`);
  // How the table is read: a mount blames the folder only on a whole path segment, its escaped characters are
  // decoded, and a later mount at the same point is the one on top.
  const mountLine = (point, options) => `33 22 0:30 / ${point} rw,nosuid,nodev,${options},relatime shared:2 - ext4 /dev/sda2 rw`;
  const rootLine = "22 1 0:21 / / rw,relatime shared:1 - ext4 /dev/sda1 rw";
  const observedWith = async (...lines) => (await inspect({
    runCommand: () => refused,
    mountTable: async () => [rootLine, ...lines].join("\n")
  })).observed;
  const blame = `${helpers} is on a noexec mount (${root}): no program starts there.`;
  assert.ok(!(await observedWith(mountLine(`${root}-sibling`, "noexec"))).includes("noexec mount"), "a sibling that shares the prefix is not blamed");
  assert.ok(!(await observedWith(mountLine(root.slice(0, -1), "noexec"))).includes("noexec mount"), "a prefix that ends inside a name is not blamed");
  assert.ok((await observedWith(mountLine(root.replaceAll("-", "\\055"), "noexec"))).endsWith(blame), "escaped characters in a mount point are decoded");
  assert.ok(!(await observedWith(mountLine(root, "noexec"), mountLine(root, "exec"))).includes("noexec mount"), "a later exec mount covers an earlier noexec one");
  assert.ok((await observedWith(mountLine(root, "exec"), mountLine(root, "noexec"))).endsWith(blame), "a later noexec mount is the one on top");
  // A helper that starts but answers something else is not a pass.
  const wrong = await inspect({ runCommand: () => ({ ok: true, exitCode: 0, output: "something else" }) });
  assert.equal(wrong.status, "fail");
});

// Security pass 053-1: sessions may write in the session helpers' folder. The check wrote its helper at a fixed name
// there, through whatever was at that name, and started it: a link a session left there made the editor overwrite and
// chmod 0755 a file the link named, and a file swapped in before the start ran as the app.
test("Health's AI commands row never writes, changes or starts what a session left in the helpers' folder", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-health-ai-planted-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const studioRoot = path.join(root, "studio");
  await mkdir(studioRoot);
  await writeFile(path.join(studioRoot, "package.json"), JSON.stringify({ engines: { node: "26.x" } }), "utf8");
  const helpers = path.join(root, "session-helpers");
  const planted = path.join(helpers, "codex-git-command", "health-check");
  await mkdir(planted, { recursive: true });
  const secret = path.join(root, "editor-private.json");
  await writeFile(secret, "{\"private\":true}\n", { mode: 0o600 });
  await symlink(secret, path.join(planted, "vibe64-command-check"));
  const started = [];
  const service = createService({
    connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
    env: { ...healthEnv(studioRoot), VIBE64_CODEX_ATTACHMENTS_ROOT: helpers },
    project: { listProjects: async () => ({ ok: true, projects: [] }) },
    async runCommand(options) {
      if (!isAiCommandProbe(options.command, options.args)) return successfulCommandResult(options.command, options.args);
      started.push(options.args[2]);
      const ran = spawnSync(options.command, options.args, { cwd: options.cwd, encoding: "utf8" });
      return { ok: ran.status === 0, exitCode: ran.status, output: `${ran.stdout}${ran.stderr}`.trim() };
    },
    studioRoot
  });
  const row = (await service.inspect()).checks.find((check) => check.id === "ai-commands");
  assert.equal(row.status, "pass");
  assert.equal(await readFile(secret, "utf8"), "{\"private\":true}\n");
  assert.equal((await stat(secret)).mode & 0o777, 0o600);
  assert.ok((await lstat(path.join(planted, "vibe64-command-check"))).isSymbolicLink());
  assert.equal(started.length, 1);
  assert.notEqual(path.dirname(started[0]), planted);
});

test("the browser health probe launches pinned headless Chromium within the health deadline", (t) => {
  withRuntimePacks(t, os.tmpdir());
  const [shell, flag, script] = playwrightBrowserLaunchCommandArgs();
  assert.deepEqual([shell, flag], ["bash", "-c"]);
  assert.match(script, /browser="\$headless_shell"/u);
  assert.match(script, /timeout 15s/u);
  assert.ok(script.indexOf('headless_shell_version=') < script.indexOf('browser="$headless_shell"'));
  assert.ok(script.indexOf('could not launch (exit') < script.indexOf('tail -n 3'));
  assert.equal(isValidPlaywrightBrowserLaunchOutput(
    "Playwright browser launched: /srv/host-tools/playwright/browsers/chromium_headless_shell-1228/chrome-linux/headless_shell"
  ), true);
  assert.equal(isValidPlaywrightBrowserLaunchOutput(
    "Playwright browser launched: /srv/host-tools/playwright/browsers/chromium_headless_shell-1228/chrome-linux/chrome-headless-shell"
  ), true);
  assert.equal(isValidPlaywrightBrowserLaunchOutput(
    "Playwright browser launched: /srv/host-tools/playwright/browsers/chrome-linux/unrelated"
  ), false);
});

test("Health prioritizes a failed execution's reason ahead of incidental browser stderr", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-browser-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), "{}\n", "utf8");
  withRuntimePacks(t, studioRoot);
  const service = createService({
    env: healthEnv(studioRoot),
    connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
    project: { listProjects: async () => ({ ok: true, projects: [] }) },
    async runCommand({ args, command }) {
      return args.join(" ").includes("Playwright browser launched:")
        ? { ok: false, error: "The browser check timed out.", output: Array(5).fill("[chromium] DBus unavailable").join("\n") }
        : successfulCommandResult(command, args);
    },
    studioRoot
  });
  const { checks } = await service.inspect();
  const check = checks.find((entry) => entry.id === "playwright-browser");
  assert.equal(check.status, "fail");
  assert.match(check.observed, /^The browser check timed out\./u);
});

test("assistants read a bounded Health summary through the same action", async () => {
  const { createStudioHealthActions } = await import("../../packages/studio-health/src/server/studioHealthActions.js");
  const [action, tools] = createStudioHealthActions({ studioHealth: { inspect: async () => ({}), checkTools: async () => ({}) } });
  assert.match(tools.extensions.assistant.description, /never run the install command for them/u,
    "Colleague may check named tools, as rows do, but never installs them");
  const assistant = action.extensions.assistant;
  assert.equal(assistant.exclude, undefined);
  assert.match(assistant.description, /Health checks/u);
  const summary = assistant.transformResult({ ok: true, healthy: false, summary: { total: 1 }, updatedAt: "now",
    checks: [{ id: "playwright", label: "Playwright", group: "Tools", status: "fail", expected: "Installed.",
      observed: "x".repeat(5000), explanation: "Long detail stays on the Health page." }] });
  assert.deepEqual(Object.keys(summary.checks[0]).sort(), ["expected", "group", "id", "label", "need", "observed", "status"]);
  assert.equal(summary.checks[0].observed.length, 300);
  assert.deepEqual(assistant.transformResult({ ok: false, error: "Down" }), { ok: false, error: "Down" });
});

test("without runtime packs Health shows the name commits get and how to set your own", async (t) => {
  const studioRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-health-identity-"));
  t.after(() => rm(studioRoot, { recursive: true, force: true }));
  await writeFile(path.join(studioRoot, "package.json"), JSON.stringify({ engines: { node: "26.x" } }), "utf8");
  const inspect = async (ident) => {
    const service = createService({
      connections: { checkCustomEndpoints: async () => [], getStatus: async () => ({ ok: true, connections: [] }) },
      env: { HOME: path.join(studioRoot, "home"), PATH: path.join(studioRoot, "empty"), VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(studioRoot, "attachments") },
      project: { listProjects: async () => ({ ok: true, projects: [] }) },
      async runCommand({ args, command }) {
        if (command === "git" && args.join(" ") === "var GIT_AUTHOR_IDENT") {
          return ident ? { ok: true, stdout: `${ident} 1761200000 +0800\n` } : { ok: false, error: "spawn git ENOENT" };
        }
        return successfulCommandResult(command, args);
      },
      studioRoot
    });
    return (await service.inspect()).checks.find((check) => check.id === "git-identity");
  };

  const own = await inspect("Ana Diaz <ana@example.test>");
  assert.equal(own.status, "pass");
  assert.equal(own.observed, "Ana Diaz <ana@example.test>");

  const standIn = await inspect("ana via Vibe64 <ana@local.users.vibe64.invalid>");
  assert.equal(standIn.status, "warn");
  assert.match(standIn.observed, /^Git doesn't know your name and email yet, so commits are saved as “ana via Vibe64”\.$/u);
  assert.match(standIn.command, /^git config --global user\.name "Your Name"\ngit config --global user\.email "you@example\.com"$/u);

  assert.equal(await inspect(""), undefined);
});
