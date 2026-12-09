import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test, { after } from "node:test";

import {
  configureVibe64Host,
  vibe64Host,
  vibe64ProcessUmask,
  vibe64SharedModes
} from "../../packages/vibe64-execution/src/server/hostProfile.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/runVibe64Command.js";
import { resolveRuntimePath } from "../../packages/vibe64-execution/src/server/runtime/resolveRuntimePath.js";
import { sharedToolEnv } from "../../packages/vibe64-execution/src/server/env/sharedToolEnv.js";
import { runHelperCommand } from "../../packages/vibe64-execution/src/server/engines/helperClient.js";
import {
  isValidPlaywrightRuntimeOutput,
  playwrightRuntimeVersionCommandArgs
} from "../../packages/vibe64-execution/src/server/runtime/browserRuntime.js";
import {
  resolveDefaultLocalEditorSystemRoot,
  resolveVibe64Roots
} from "../../packages/vibe64-core/src/server/studioRoots.js";
import { shellQuote } from "../../packages/vibe64-execution/src/server/shellText.js";
import { macosDataMoveMessage } from "../../bin/server.js";

after(() => configureVibe64Host(null));

/**
 * The server's own environment for the rest of test `t`, with `values` set and those undefined removed: a test describes
 * a person's computer, never the shell its runner happens to have (a Vibe64 session's carries a host's packs on PATH
 * and its Playwright settings).
 * @param {import("node:test").TestContext} t @param {Record<string, string | undefined>} values
 */
function withServerEnv(t, values) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const put = (entries) => {
    for (const [name, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  put(values);
  t.after(() => put(saved));
}

// A person's shell: their own tools on PATH, and none of a host's pack settings.
const PERSON_SHELL = Object.freeze({ PATH: "/home/person/bin:/usr/local/bin:/usr/bin:/bin", PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: undefined,
  VIBE64_PLAYWRIGHT_VERSION: undefined, VIBE64_SHARED_CACHE_ROOT: undefined, VIBE64_RUNTIME_PACK_ROOT: undefined });

function withPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
}

test("a person's own computer needs no host configuration", () => {
  configureVibe64Host(null);
  assert.deepEqual({ ...vibe64Host() }, {
    runtimePackRoot: "",
    sharedCacheRoot: "",
    loginEnvironment: null,
    execHelperPath: "",
    sharedGroupAccess: false,
    claimedPorts: []
  });
  assert.deepEqual(vibe64SharedModes(), { inheritingDirectory: 0o700, directory: 0o700, file: 0o600 });
  assert.equal(vibe64ProcessUmask(), "");
});

test("a host profile is validated, frozen and replaces the local defaults", (t) => {
  t.after(() => configureVibe64Host(null));
  assert.throws(() => configureVibe64Host({ runtimePackRoot: "relative/packs" }), /absolute path or empty/u);
  for (const loginEnvironment of [{ env: {} }, { env: {}, path: [], cache: "/srv" }, { env: [], path: [] }, "/srv/%u"]) {
    assert.throws(() => configureVibe64Host({ loginEnvironment }), /loginEnvironment must be null or \{ env, path \}/u);
  }
  for (const [env, folders, refused] of [
    [{ GOPATH: "srv/%u/go" }, [], "GOPATH must be an absolute path"],
    [{ GOPATH: "/srv/%u/../go" }, [], "GOPATH must be an absolute path"],
    [{ GOPATH: "/srv/%h/go" }, [], "GOPATH must be an absolute path"],
    [{ GOPATH: "/srv/$USER/go" }, [], "GOPATH must be an absolute path"],
    [{}, ["/srv/%u/go bin"], "path must be an absolute path"],
    [{ PATH: "/srv/%u/bin" }, [], "cannot set PATH"],
    [{ HOME: "/srv/%u" }, [], "cannot set HOME"],
    [{ LOGNAME: "/srv/%u" }, [], "cannot set LOGNAME"],
    [{ XDG_RUNTIME_DIR: "/srv/%u/run" }, [], "cannot set XDG_RUNTIME_DIR"],
    [{ npm_config_cache: "/srv/%u" }, [], "cannot set npm_config_cache"]
  ]) {
    assert.throws(() => configureVibe64Host({ loginEnvironment: { env, path: folders } }), new RegExp(refused, "u"));
  }
  assert.deepEqual(configureVibe64Host({ loginEnvironment: { env: { GOPATH: "/srv/%u/.tools/go" }, path: ["/srv/%u/.tools/go/bin"] } })
    .loginEnvironment, { env: { GOPATH: "/srv/%u/.tools/go" }, path: ["/srv/%u/.tools/go/bin"] });
  assert.ok(Object.isFrozen(vibe64Host().loginEnvironment.env) && Object.isFrozen(vibe64Host().loginEnvironment.path));
  assert.throws(() => configureVibe64Host({ sharedGroupAccess: "yes" }), /true or false/u);
  for (const claimedPorts of [{ first: 1, last: 2 }, [{ first: 0, last: 10 }], [{ first: 20, last: 10 }], [{ first: 1, last: 65536 }],
    [{ first: 1.5, last: 2 }], [{ first: 1, last: 2, owner: "redis" }], [null]]) {
    assert.throws(() => configureVibe64Host({ claimedPorts }), /claimedPorts must be a list of \{ first, last \} port ranges/u);
  }
  assert.deepEqual(configureVibe64Host({ claimedPorts: [{ first: 16379, last: 22378 }] }).claimedPorts, [{ first: 16379, last: 22378 }]);
  assert.ok(Object.isFrozen(vibe64Host().claimedPorts) && Object.isFrozen(vibe64Host().claimedPorts[0]));
  assert.throws(() => configureVibe64Host({ packRoot: "/srv/packs" }), /Unknown host profile setting: packRoot/u);

  const previousUmask = process.umask();
  t.after(() => process.umask(previousUmask));
  const profile = configureVibe64Host({
    runtimePackRoot: "/srv/packs",
    sharedCacheRoot: "/srv/cache",
    execHelperPath: "/srv/helper",
    sharedGroupAccess: true
  });
  assert.equal(vibe64Host(), profile);
  assert.ok(Object.isFrozen(profile));
  assert.equal(process.umask(), 0o007);
  assert.deepEqual(vibe64SharedModes(), { inheritingDirectory: 0o2770, directory: 0o770, file: 0o660 });
  assert.equal(vibe64ProcessUmask(), "0007");

  configureVibe64Host(null);
  assert.equal(process.umask(), previousUmask, "resetting the host restores the process umask");
});

test("commands use the person's own tools without pinned-pack settings", async (t) => {
  configureVibe64Host(null);
  withServerEnv(t, PERSON_SHELL);
  const result = await runVibe64Command({
    command: process.execPath,
    args: ["-e", "console.log(JSON.stringify(process.env))"],
    purpose: "terminal"
  });
  assert.equal(result.ok, true, result.output);
  const env = JSON.parse(result.stdout);
  for (const name of ["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "VIBE64_PLAYWRIGHT_VERSION", "VIBE64_SHARED_CACHE_ROOT"]) {
    assert.equal(env[name], undefined, name);
  }
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, process.env.PLAYWRIGHT_BROWSERS_PATH);
  assert.equal(env.NPM_CONFIG_PREFIX, process.env.NPM_CONFIG_PREFIX);
  const parts = env.PATH.split(":");
  assert.ok(!parts.some((part) => /policy-bin|guard-bin|managed-bin/u.test(part)), env.PATH);
  for (const part of String(process.env.PATH || "").split(":").filter(Boolean)) {
    assert.ok(parts.includes(part), `${part} stays reachable`);
  }
});

test("without packs the runtime path keeps the server's PATH and Homebrew on macOS", (t) => {
  configureVibe64Host(null);
  withServerEnv(t, PERSON_SHELL);
  withPlatform(t, "darwin");
  const parts = resolveRuntimePath({ env: {}, existingPath: "/caller/bin", runtimes: ["node26", "git"] }).split(":");
  assert.equal(parts[0], "/caller/bin");
  assert.ok(parts.includes("/opt/homebrew/bin"));
  assert.ok(!parts.some((part) => part.includes("node26")));
  for (const part of PERSON_SHELL.PATH.split(":")) assert.ok(parts.includes(part), `${part} stays reachable`);
});

test("pinned packs and an explicit option take precedence over the person's tools", (t) => {
  configureVibe64Host({ runtimePackRoot: "/srv/packs", sharedCacheRoot: "/srv/cache" });
  t.after(() => configureVibe64Host(null));
  const parts = resolveRuntimePath({ env: {}, existingPath: "/caller/bin", runtimes: ["node26"] }).split(":");
  assert.deepEqual(parts.slice(0, 4), ["/srv/packs/policy-bin", "/srv/packs/node26/bin", "/srv/packs/guard-bin", "/caller/bin"]);
  assert.ok(!parts.includes("/opt/homebrew/bin"));
  // Every command is told where the packs are, which its PATH's pack wrappers (policy-bin's) find their tools by.
  assert.deepEqual(sharedToolEnv(), {
    VIBE64_SHARED_CACHE_ROOT: "/srv/cache",
    VIBE64_RUNTIME_PACK_ROOT: "/srv/packs",
    PLAYWRIGHT_BROWSERS_PATH: "/srv/packs/playwright/browsers",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"
  });
  assert.equal(sharedToolEnv({ runtimePackRoot: "/srv/other", sharedCacheRoot: "/srv/other-cache" })
    .PLAYWRIGHT_BROWSERS_PATH, "/srv/other/playwright/browsers");
});

test("running a command as another user needs the host's helper", async () => {
  configureVibe64Host(null);
  await assert.rejects(runHelperCommand({}, { env: {}, runCapture: () => ({ ok: true }) }), {
    code: "vibe64_exec_helper_unavailable"
  });
});

test("the Playwright check names the installed command without packs", () => {
  configureVibe64Host(null);
  const [shell, flag, script] = playwrightRuntimeVersionCommandArgs();
  assert.deepEqual([shell, flag], ["bash", "-c"]);
  assert.match(script, /command -v playwright/u);
  assert.doesNotMatch(script, /runtime\.env|PLAYWRIGHT_BROWSERS_PATH:\?/u);
  assert.equal(isValidPlaywrightRuntimeOutput("Playwright runtime ready: Version 1.50.1; command /usr/local/bin/playwright"), true);
});

test("a Playwright that doesn't report its version says what it said instead", async (t) => {
  // Its answer was read and dropped: the person saw only the command's path, not the error that stopped it.
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  configureVibe64Host(null);
  const bin = await mkdtemp(path.join(os.tmpdir(), "playwright-check-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(path.join(bin, "playwright"), "#!/bin/sh\necho 'Error: Cannot find module playwright-core/cli.js' >&2\nexit 1\n", { mode: 0o755 });
  const [shell, flag, script] = playwrightRuntimeVersionCommandArgs();
  const ran = spawnSync(shell, [flag, script], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin } });
  assert.equal(ran.status, 1);
  assert.match(ran.stdout, /did not report its version: .*playwright.*Cannot find module playwright-core\/cli\.js/su);
});

test("local data and project sources live in the person's own folders", () => {
  const home = "/Users/ada";
  assert.equal(resolveDefaultLocalEditorSystemRoot({ env: {}, home, platform: "darwin" }), "/Users/ada/Library/Application Support/Vibe64");
  assert.equal(resolveVibe64Roots({ env: {}, home, runtimeProfile: { local: true } }).managedSourceRoot, "/Users/ada/Vibe64");
});

test("macOS startup explains how to move data from the earlier folder and changes nothing", () => {
  const home = "/Users/ada";
  const previous = resolveDefaultLocalEditorSystemRoot({ env: {}, home, platform: "linux" });
  const current = path.join(home, "Library", "Application Support", "Vibe64");
  const existing = new Set([previous]);
  const message = macosDataMoveMessage({ env: {}, exists: (file) => existing.has(file), home, platform: "darwin" });
  assert.ok(message.endsWith(`\n  mv ${shellQuote(previous)} ${shellQuote(current)}`), message);
  existing.add(current);
  assert.equal(macosDataMoveMessage({ env: {}, exists: (file) => existing.has(file), home, platform: "darwin" }), "");
  assert.equal(macosDataMoveMessage({ env: {}, exists: () => true, home, platform: "linux" }), "");
  assert.equal(macosDataMoveMessage({ env: { VIBE64_SYSTEM_ROOT: "/srv/state" }, exists: (file) => file === previous, home, platform: "darwin" }), "");
});
