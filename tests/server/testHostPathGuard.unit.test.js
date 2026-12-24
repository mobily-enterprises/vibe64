import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { accountStateRoots, withHostPathGuard, withStateRootGuard } from "../../tooling/run-targeted-tests.mjs";

const GUARD = new URL("../../tooling/test-host-path-guard.mjs", import.meta.url).href;

// Each change aims inside a folder that does not exist, so a missing guard fails with ENOENT instead of writing. The
// folders are other software's, which host neutrality lets tests name.
const PROBE = `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const outcome = (run) => { try { run(); return "ran"; } catch (error) { return error.message; } };
// The guard refuses before the promise exists, so a refusal throws where a missing file rejects.
const settled = async (run) => { try { await run(); return "ran"; } catch (error) { return error.message; } };
const scratch = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vibe64-guard-proof-")), "file");
const ownRuntime = outcome(() => fs.writeFileSync(\`/run/user/\${process.getuid()}/vibe64-guard-proof-missing/file\`, ""));
console.log(JSON.stringify({
  loadEnvFile: outcome(() => process.loadEnvFile("/etc/codex/vibe64-guard-proof.env")),
  writeFileSync: outcome(() => fs.writeFileSync("/etc/codex/vibe64-guard-proof-missing/file", "")),
  writeFile: await settled(() => fs.promises.writeFile("/opt/homebrew/vibe64-guard-proof-missing/file", "")),
  openForWriting: outcome(() => fs.openSync("/var/lib/mysql/vibe64-guard-proof-missing/file", "w")),
  ownRuntime: ownRuntime.includes("system location") ? "refused" : "allowed",
  scratch: outcome(() => fs.writeFileSync(scratch, "")),
  names: [fs.writeFileSync.name, fs.promises.writeFile.name, process.loadEnvFile.name],
  constants: typeof fs.constants.O_WRONLY
}));
fs.rmSync(path.dirname(scratch), { recursive: true });
`;

// Each refusal says what the test did there and where tests may do it instead.
test("the test host path guard refuses changes to system locations and keeps everything else as it was", () => {
  const result = spawnSync(process.execPath, [`--import=${GUARD}`, "--input-type=module", "--eval", PROBE], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    loadEnvFile: "test loaded an env file from a system location: /etc/codex/vibe64-guard-proof.env (loadEnvFile). It would configure the test as that machine: give the test its own file below TMPDIR.",
    writeFileSync: "test changed a system location: /etc/codex/vibe64-guard-proof-missing/file (writeFileSync). Tests change files only below their TMPDIR or their own checkout.",
    writeFile: "test changed a system location: /opt/homebrew/vibe64-guard-proof-missing/file (writeFile). Tests change files only below their TMPDIR or their own checkout.",
    openForWriting: "test changed a system location: /var/lib/mysql/vibe64-guard-proof-missing/file (openSync). Tests change files only below their TMPDIR or their own checkout.",
    ownRuntime: "allowed",
    scratch: "ran",
    names: ["writeFileSync", "writeFile", "loadEnvFile"],
    constants: "number"
  });
});

// CI installs Node in GitHub's tool cache under /opt. The probe names such a Node before it loads the guard, then
// starts it, its npm and another program in that cache; none exists, so a missing guard refusal shows as ENOENT,
// never as a started program.
const OWN_NODE_PROBE = `
import childProcess from "node:child_process";
process.execPath = "/opt/hostedtoolcache/node/vibe64-guard-proof/bin/node";
await import(${JSON.stringify(GUARD)});
const outcome = (program) => {
  try { return childProcess.spawnSync(program, ["--version"]).error?.code || "ran"; } catch (error) { return error.message; }
};
console.log(JSON.stringify({
  node: outcome(process.execPath),
  npm: outcome("/opt/hostedtoolcache/node/vibe64-guard-proof/bin/npm"),
  other: outcome("/opt/hostedtoolcache/vibe64-guard-proof-tool/bin/tool")
}));
`;

test("the guard lets a test start the Node that runs it, and the npm beside it, from a system location", () => {
  // Without the inherited --import, the probe loads the guard itself, after naming its Node.
  const env = { ...process.env, NODE_OPTIONS: "" };
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", OWN_NODE_PROBE], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    node: "ENOENT",
    npm: "ENOENT",
    other: "test started a program from a system location: /opt/hostedtoolcache/vibe64-guard-proof-tool/bin/tool (spawnSync). Tests start only the Node running them and programs below their TMPDIR or their own checkout."
  });
});

test("the test host path guard lets tests change their own temporary folder wherever the host keeps it", () => {
  const probe = `
import fs from "node:fs";
try { fs.writeFileSync(process.env.TMPDIR + "/vibe64-guard-proof-missing/file", ""); console.log("ran"); }
catch (error) { console.log(error.message.includes("system location") ? "refused" : "allowed"); }
`;
  const run = (tmpdir) => spawnSync(process.execPath, [`--import=${GUARD}`, "--input-type=module", "--eval", probe], {
    encoding: "utf8", env: { ...process.env, TMPDIR: tmpdir }
  });
  // A host may keep a session's TMPDIR in a system location: a folder there that does not exist fails with ENOENT, not
  // the guard.
  const below = run(path.join("/var/lib", "guard-proof-missing", "tmp"));
  assert.equal(below.stdout.trim(), "allowed", below.stderr);
  // A system root itself is never the tests' own.
  const root = run("/var/lib");
  assert.equal(root.stdout.trim(), "refused", root.stderr);
});

// A command a test starts may run with a temporary folder of its own (a session's Preview, under the gateway), yet the
// test gives it folders below the run's TMPDIR, which a host may keep in a system location (12 Dec 2026: a host's
// run TMPDIR below /var/lib refused every Preview a test-target test started). The runner names the run's TMPDIR in the
// guard's own NODE_OPTIONS entry, which every guarded child inherits: a child whose TMPDIR differs still changes files
// below the run's, and a sibling of it stays refused. The system location is one the test owns, a folder below its
// TMPDIR named to the guard as a system root, so the run's TMPDIR is really there on any machine.
test("the test host path guard lets a command a test starts change files below the run's TMPDIR, not only its own", async (t) => {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-guard-proof-system-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const runTemp = path.join(systemRoot, "run", "tmp");
  const commandTemp = path.join(systemRoot, "command", "tmp");
  await mkdir(path.join(runTemp, "session"), { recursive: true });
  const probe = (target) => `
import fs from "node:fs";
const outcome = (file) => { try { fs.writeFileSync(file, ""); return "ran"; } catch (error) { return error.message.includes("system location") ? "refused" : error.code; } };
console.log(JSON.stringify({ run: outcome(${JSON.stringify(path.join(target, "session", "file"))}), sibling: outcome(${JSON.stringify(`${runTemp}-other/file`)}) }));
`;
  const guarded = (tmpdir) => `${withHostPathGuard({ TMPDIR: tmpdir }).NODE_OPTIONS}&system-root=${encodeURIComponent(systemRoot)}`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", probe(runTemp)], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: guarded(runTemp), TMPDIR: commandTemp }
  });
  assert.deepEqual(JSON.parse(result.stdout || "{}"), { run: "ran", sibling: "refused" }, result.stderr);
  // Without the run's TMPDIR in its entry, the same write below it is refused: only that entry lets it through.
  const unnamed = spawnSync(process.execPath, ["--input-type=module", "--eval", probe(runTemp)], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: guarded(commandTemp),
      TMPDIR: commandTemp }
  });
  assert.equal(JSON.parse(unnamed.stdout || "{}").run, "refused", unnamed.stderr);
  // A system root named as the run's TMPDIR is never the tests' own.
  const root = spawnSync(process.execPath, ["--input-type=module", "--eval", probe(path.join(systemRoot, "run"))], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: guarded(systemRoot), TMPDIR: commandTemp }
  });
  assert.equal(JSON.parse(root.stdout || "{}").run, "refused", root.stderr);
});

// The browser tests start Playwright's own browser, which a host may keep in a system location (11 Dec 2026: a test
// machine's under /opt was refused as "a program from a system location").
// A program under PLAYWRIGHT_BROWSERS_PATH starts, as the Node running the tests does; a sibling folder, or a system
// root given as the path, stays refused. None of the programs exists, so a start the guard lets through is ENOENT.
test("the guard lets a test start Playwright's own browser from its folder, wherever the host keeps it", () => {
  const probe = `
import childProcess from "node:child_process";
const outcome = (program) => {
  try { return childProcess.spawnSync(program, ["--version"]).error?.code || "ran"; }
  catch (error) { return error.message.includes("system location") ? "refused" : error.message; }
};
console.log(JSON.stringify({
  browser: outcome("/opt/homebrew/guard-proof-browsers/chromium-1/chrome-linux64/chrome"),
  sibling: outcome("/opt/homebrew/guard-proof-browsers-other/chrome")
}));
`;
  const run = (browsers) => spawnSync(process.execPath, [`--import=${GUARD}`, "--input-type=module", "--eval", probe], {
    encoding: "utf8", env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers }
  });
  const kept = run("/opt/homebrew/guard-proof-browsers");
  assert.deepEqual(JSON.parse(kept.stdout), { browser: "ENOENT", sibling: "refused" }, kept.stderr);
  const root = run("/opt");
  assert.deepEqual(JSON.parse(root.stdout), { browser: "refused", sibling: "refused" }, root.stderr);
});

// A folder that holds a system location (/var holds /var/lib) is never the tests' own, however it is named: as TMPDIR,
// as the run's TMPDIR or as Playwright's browsers. A file below the system location it holds stays refused, written or
// started.
test("a folder above a system location is never the tests' own, as TMPDIR, the run's TMPDIR or the browsers' folder", () => {
  const probe = `
import childProcess from "node:child_process";
import fs from "node:fs";
const refused = (run) => { try { run(); return "ran"; } catch (error) { return error.message.includes("system location") ? "refused" : error.code; } };
console.log(JSON.stringify({
  write: refused(() => fs.writeFileSync("/var/lib/mysql/vibe64-guard-proof-missing/file", "")),
  start: refused(() => childProcess.spawnSync("/var/lib/mysql/vibe64-guard-proof-missing/chrome", ["--version"]))
}));
`;
  const run = (env) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], {
      encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--import=${GUARD}`, ...env }
    });
    return JSON.parse(result.stdout || "{}");
  };
  assert.deepEqual(run({ TMPDIR: "/var" }), { write: "refused", start: "refused" }, "TMPDIR");
  assert.deepEqual(run({ NODE_OPTIONS: withHostPathGuard({ TMPDIR: "/var" }).NODE_OPTIONS }), { write: "refused", start: "refused" },
    "the run's TMPDIR");
  assert.deepEqual(run({ PLAYWRIGHT_BROWSERS_PATH: "/var" }), { write: "refused", start: "refused" }, "the browsers' folder");
});

// The checkout the guard belongs to, and what a guarded process says when it starts a program: the program's start
// error code, or the guard's refusal.
const CHECKOUT = path.dirname(path.dirname(new URL(GUARD).pathname));
const startUnderGuard = (program) => {
  const probe = `
import childProcess from "node:child_process";
try { console.log(childProcess.spawnSync(${JSON.stringify(program)}, ["--version"]).error?.code || "ran"); }
catch (error) { console.log(error.message); }
`;
  const result = spawnSync(process.execPath, [`--import=${GUARD}`, "--input-type=module", "--eval", probe], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

// A host may keep a session's checkout below a system location; its tests still start the tools its own
// node_modules holds. The probe starts a missing program inside the guard's own checkout: ENOENT, never a refusal.
test("the test host path guard lets a test start a program inside its own checkout, wherever the checkout is kept", () => {
  assert.equal(startUnderGuard(path.join(CHECKOUT, "node_modules", ".vibe64-guard-proof-missing", "tool")), "ENOENT");
});

// The checkout's exemption ends at its own folder: a program in a sibling folder whose name merely starts with the
// checkout's is refused wherever a system location holds it (and, elsewhere, simply not found).
test("the test host path guard's checkout exemption does not reach a sibling folder that shares the checkout's name", () => {
  const program = path.join(`${CHECKOUT}-vibe64-guard-proof-sibling`, "tool");
  const systemLocation = ["/var/lib", "/var/cache", "/opt", "/etc", "/usr/lib", "/run"].some(root => program.startsWith(`${root}/`));
  const outcome = startUnderGuard(program);
  if (systemLocation) assert.match(outcome, /^test started a program from a system location: /u);
  else assert.equal(outcome, "ENOENT");
});

// The account's own Vibe64 state (7 and 8 Dec 2026: test runs in a workspace's session wrote their throwaway projects'
// session records into its real ~/.local/state/vibe64/projects). The state root here is one the test owns, named in the
// guard's entry as a runner names the account's, below a folder of the test's TMPDIR: a TMPDIR that holds a state root
// is not the tests' own there. Each change aims inside a folder that does not exist, so a missing guard fails with ENOENT.
const STATE_PROBE = (stateRoot, sibling) => `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const outcome = (run) => { try { run(); return "ran"; } catch (error) { return error.code || error.message; } };
const passwdState = path.join(os.userInfo().homedir, ".local", "state", "vibe64", "vibe64-guard-proof-missing", "file");
console.log(JSON.stringify({
  named: outcome(() => fs.writeFileSync(${JSON.stringify(path.join(stateRoot, "projects", "missing", "session.json"))}, "")),
  opened: outcome(() => fs.openSync(${JSON.stringify(path.join(stateRoot, "missing", "file"))}, "a")),
  made: outcome(() => fs.mkdirSync(${JSON.stringify(path.join(stateRoot, "projects", "project-a"))}, { recursive: true })),
  passwd: outcome(() => fs.writeFileSync(passwdState, "")).startsWith("test changed the account's own Vibe64 state: ") ? "refused" : "not refused",
  sibling: outcome(() => fs.writeFileSync(${JSON.stringify(path.join(sibling, "missing", "file"))}, "")),
  system: outcome(() => fs.writeFileSync("/etc/codex/vibe64-guard-proof-missing/file", ""))
}));
`;

test("the guard refuses a test's change to the account's own Vibe64 state, wherever the runner or the passwd home name it", async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-guard-proof-state-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const stateRoot = path.join(scratch, "account", ".local", "state", "vibe64");
  const sibling = path.join(scratch, "account", ".local", "state", "vibe64-other");
  const guard = (scope) => `--import=${GUARD}?${scope}state-root=${encodeURIComponent(stateRoot)}`;
  const run = (scope) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", STATE_PROBE(stateRoot, sibling)], {
      encoding: "utf8", env: { ...process.env, NODE_OPTIONS: guard(scope) }
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const refusal = (file, operation) => `test changed the account's own Vibe64 state: ${file} (${operation}). Tests keep ` +
    "Vibe64 state below their TMPDIR: give the code under test its own roots (systemRoot, projectRuntimeRoot).";
  const refused = {
    named: refusal(path.join(stateRoot, "projects", "missing", "session.json"), "writeFileSync"),
    opened: refusal(path.join(stateRoot, "missing", "file"), "openSync"),
    made: refusal(path.join(stateRoot, "projects", "project-a"), "mkdirSync"),
    passwd: "refused",
    sibling: "ENOENT"
  };
  assert.deepEqual(run(""), { ...refused, system: "test changed a system location: /etc/codex/vibe64-guard-proof-missing/file (writeFileSync). Tests change files only below their TMPDIR or their own checkout." });
  // The state scope alone (a host project's runners) refuses the same state, and leaves system locations to the project.
  const stateOnly = run("scope=state&");
  assert.deepEqual({ ...stateOnly, system: stateOnly.system === "ENOENT" || stateOnly.system === "EACCES" }, { ...refused, system: true });
});

// A test's own TMPDIR below a state root stays its own: the state a test gives itself there is the test's.
test("the guard lets a test change its own TMPDIR, even one below a state root", async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "vibe64-guard-proof-state-tmp-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const stateRoot = path.join(scratch, "state", "vibe64");
  const own = path.join(stateRoot, "tmp");
  await mkdir(own, { recursive: true });
  const probe = `
import fs from "node:fs";
try { fs.writeFileSync(${JSON.stringify(path.join(own, "file"))}, ""); console.log("ran"); } catch (error) { console.log(error.message); }
`;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", probe], {
    encoding: "utf8", env: { ...process.env, TMPDIR: own, NODE_OPTIONS: `--import=${GUARD}?state-root=${encodeURIComponent(stateRoot)}` }
  });
  assert.equal(result.stdout.trim(), "ran", result.stderr);
});

// The runner names the account's state roots in the guard's entry, from the environment it was started with, and the
// run home's own, which every test that names no state root would share: the tests' processes no longer see either.
test("the runner names the account's and the run home's Vibe64 state to the guard, and a host project's runs get its state scope", () => {
  const account = { HOME: "/home/person", XDG_STATE_HOME: "/home/person/.state", VIBE64_SYSTEM_ROOT: "/srv/vibe64/system",
    VIBE64_PROJECTS_ROOT: "/srv/vibe64/projects" };
  assert.deepEqual(accountStateRoots(account), ["/srv/vibe64/system", "/srv/vibe64/projects/.vibe64-demon",
    "/home/person/.state/vibe64", "/home/person/.local/state/vibe64"]);
  assert.deepEqual(accountStateRoots({ HOME: "relative", XDG_STATE_HOME: " " }), []);
  const named = (options) => new URL(options.split(/\s+/u).find((option) => option.startsWith(`--import=${GUARD}`))
    .slice("--import=".length)).searchParams;
  const whole = named(withHostPathGuard({ TMPDIR: "/tmp/scratch", HOME: "/tmp/scratch/vibe64-test-home-1" }, account).NODE_OPTIONS);
  assert.deepEqual(whole.getAll("state-root"), [...accountStateRoots(account), "/tmp/scratch/vibe64-test-home-1/.local/state/vibe64"]);
  assert.equal(whole.get("scope"), null);
  // A host project's runs: the guard's state scope, without the account's own system root or XDG state folder.
  const online = withStateRootGuard({ ...account, NODE_OPTIONS: "--no-warnings", PATH: "/bin" }, account);
  assert.deepEqual([online.VIBE64_SYSTEM_ROOT, online.XDG_STATE_HOME, online.PATH, online.HOME], [undefined, undefined, "/bin", "/home/person"]);
  assert.equal(named(online.NODE_OPTIONS).get("scope"), "state");
  assert.deepEqual(named(online.NODE_OPTIONS).getAll("state-root"), accountStateRoots(account));
  // Public's runner started from such a run replaces the state scope with the whole guard.
  const nested = withHostPathGuard({ NODE_OPTIONS: online.NODE_OPTIONS, TMPDIR: "/tmp/scratch" }, account).NODE_OPTIONS;
  assert.equal(nested.match(/test-host-path-guard/gu).length, 1, nested);
  assert.match(nested, /^--no-warnings --import=\S+\?run-tmpdir=/u);
});

// Every test file the runner starts refuses the run home's default state: a test that names no state root would share
// it with every other file of the run.
// Every public runner (tooling/run-targeted-tests.mjs, run-server-tests.mjs) loads the guard, so a process without it
// is a runner that stopped adding it: the test fails rather than skips. A bare `node --test` of this file is not a
// supported run; use `npm test -- <file>` in public/.
test("this test's own process refuses the run home's default Vibe64 state", () => {
  assert.match(String(process.env.NODE_OPTIONS || ""), /test-host-path-guard/u,
    "the runner loads the host path guard into every test process (run through tooling/run-targeted-tests.mjs)");
  const file = path.join(os.homedir(), ".local", "state", "vibe64", "vibe64-guard-proof-missing", "file");
  assert.throws(() => writeFileSync(file, ""), { message: new RegExp(`^test changed the account's own Vibe64 state: ${RegExp.escape(file)} `, "u") });
});
