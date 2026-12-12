import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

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

// A host's test machine keeps its check account's home and XDG folders below /var/cache (11 Dec 2026: Git's identity
// read in the home was refused 207 times). They are the account's own wherever they are kept, as on a person's computer;
// a sibling of them, or a system root given as one, stays refused.
// A system location the guard refuses writes in; the folders the test names under it are its own probes.
const SYSTEM_CACHE = "/var/cache";

test("the test host path guard lets tests use the account's own home and XDG folders wherever the host keeps them", () => {
  const probe = `
import fs from "node:fs";
const outcome = (file) => { try { fs.writeFileSync(file, ""); return "ran"; } catch (error) { return error.message.includes("system location") ? "refused" : "allowed"; } };
console.log(JSON.stringify({
  home: outcome(process.env.HOME + "/vibe64-guard-proof-missing/file"),
  xdgCache: outcome(process.env.XDG_CACHE_HOME + "/vibe64-guard-proof-missing/file"),
  sibling: outcome("${SYSTEM_CACHE}/guard-proof-other/vibe64-guard-proof-missing/file")
}));
`;
  const run = (env) => spawnSync(process.execPath, [`--import=${GUARD}`, "--input-type=module", "--eval", probe], {
    encoding: "utf8", env: { ...process.env, ...env }
  });
  const kept = run({ HOME: `${SYSTEM_CACHE}/guard-proof/home`, XDG_CACHE_HOME: `${SYSTEM_CACHE}/guard-proof/xdg` });
  assert.deepEqual(JSON.parse(kept.stdout), { home: "allowed", xdgCache: "allowed", sibling: "refused" }, kept.stderr);
  const root = run({ HOME: SYSTEM_CACHE, XDG_CACHE_HOME: SYSTEM_CACHE });
  assert.deepEqual(JSON.parse(root.stdout), { home: "refused", xdgCache: "refused", sibling: "refused" }, root.stderr);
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
