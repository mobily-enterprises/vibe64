// Loaded into every test process (node --import, vitest setupFiles). Tests run
// on a person's own computer and must never change system locations: a write,
// a program started from one, or a command run inside one throws instead.
// Reading stays allowed (tests read /etc/passwd and find Homebrew tools).
// Child Node processes inherit the guard through NODE_OPTIONS; a child started
// with an environment rebuilt from scratch, and Playwright browser tests, run
// without it, but the command that starts such a child is still checked here.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SYSTEM_ROOTS = Object.freeze(["/var/lib", "/var/cache", "/opt", "/etc", "/usr/lib", "/run"]);
// The person's own runtime folder is theirs to use.
// readable-check: allow optional-call - platform object: process.getuid() and process.getgid() exist only on POSIX
const OWN_RUNTIME_ROOT = `/run/user/${process.getuid?.() ?? os.userInfo().uid}`;
// So is the temporary folder the tests were given (TMPDIR), wherever the host keeps it, even in a system location
// (a host may keep a session's TMPDIR below /var/lib), unless it is a system root itself.
const OWN_TEMP_ROOT = path.resolve(os.tmpdir());
// And the checkout whose tests these are, wherever it is kept: a host may keep a session's checkout below /var/lib.
// Its tests start the tools its own node_modules holds (esbuild) and change files below it, as they may wherever a
// checkout lives; everything else in a system location stays refused.
const OWN_CHECKOUT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
// And the account's own home and cache folders, wherever the host keeps them: a host's test machine keeps its check
// account's home and XDG folders below /var/cache (11 Dec 2026: Git's identity read in the home was refused 207 times).
// On a person's computer they are their own folders, which no system root holds, so nothing more is allowed there.
const OWN_ACCOUNT_ROOTS = [os.homedir(), process.env.XDG_CACHE_HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_DATA_HOME,
  process.env.XDG_STATE_HOME].filter(Boolean).map((root) => path.resolve(root));
// The Node running the tests, and the npm and npx beside it, are the tests'
// own runtime wherever it is installed: CI keeps it under /opt.
const OWN_NODE_FOLDER = path.dirname(process.execPath);
// Functions that change a path, with the argument indexes of the paths they change.
const WRITES = Object.freeze({
  appendFile: [0], chmod: [0], chown: [0], copyFile: [1], cp: [1], createWriteStream: [0], lchmod: [0],
  lchown: [0], link: [1], lutimes: [0], mkdir: [0], mkdtemp: [0], rename: [0, 1], rm: [0], rmdir: [0],
  symlink: [1], truncate: [0], unlink: [0], utimes: [0], writeFile: [0]
});
const CHILD_PROCESS_FUNCTIONS = ["exec", "execSync", "execFile", "execFileSync", "fork", "spawn", "spawnSync"];
const GUARDED = Symbol.for("vibe64.testHostPathGuard");

function pathText(value) {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : "";
  return "";
}

function systemPathOf(value) {
  const text = pathText(value);
  if (!text || text.includes("\0")) return "";
  const resolved = path.resolve(text);
  const inside = (root) => resolved === root || resolved.startsWith(`${root}/`);
  const own = root => !SYSTEM_ROOTS.includes(root) && root !== "/" && inside(root);
  return SYSTEM_ROOTS.some(inside) && !inside(OWN_RUNTIME_ROOT) && !own(OWN_TEMP_ROOT) && !own(OWN_CHECKOUT) &&
    !OWN_ACCOUNT_ROOTS.some(own) ? resolved : "";
}

// Each refusal says what the test did in the system location and where tests may do it instead.
const REFUSALS = Object.freeze({
  change: ["changed a system location", "Tests change files only below their TMPDIR or their own checkout."],
  start: ["started a program from a system location",
    "Tests start only the Node running them and programs below their TMPDIR or their own checkout."],
  cwd: ["ran a command inside a system location", "Tests run commands only below their TMPDIR or their own checkout."],
  env: ["loaded an env file from a system location",
    "It would configure the test as that machine: give the test its own file below TMPDIR."]
});

function refuse(systemPath, operation, kind) {
  const [what, instead] = REFUSALS[kind];
  throw new Error(`test ${what}: ${systemPath} (${operation}). ${instead}`);
}

function guardFunction(original, operation, check) {
  if (typeof original !== "function" || original[GUARDED]) return original;
  const guarded = function guardedSystemPathCall(...args) {
    check(args, operation);
    return Reflect.apply(original, this, args);
  };
  for (const key of Reflect.ownKeys(original)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    Object.defineProperty(guarded, key, Object.getOwnPropertyDescriptor(original, key));
  }
  Object.defineProperty(guarded, "name", { value: original.name });
  Object.defineProperty(guarded, GUARDED, { value: true });
  return guarded;
}

function checkWrite(args, operation) {
  for (const index of WRITES[operation.replace(/Sync$/u, "")]) {
    const systemPath = systemPathOf(args[index]);
    if (systemPath) refuse(systemPath, operation, "change");
  }
}

function opensForWriting(flags) {
  if (typeof flags === "number") return (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0;
  return /[wa+]/u.test(String(flags ?? "r"));
}

function checkOpen(args, operation) {
  const systemPath = opensForWriting(args[1]) && systemPathOf(args[0]);
  if (systemPath) refuse(systemPath, operation, "change");
}

function checkChildProcess(args, operation) {
  const [command, second, third] = args;
  const options = Array.isArray(second) ? third : second;
  // exec runs a shell command line; its program is the first word.
  const program = operation === "exec" || operation === "execSync"
    ? String(command || "").trim().split(/\s+/u)[0]
    : pathText(command);
  const systemPath = program.startsWith("/") && path.dirname(program) !== OWN_NODE_FOLDER && systemPathOf(program);
  if (systemPath) refuse(systemPath, operation, "start");
  const cwd = options && typeof options === "object" ? systemPathOf(options.cwd) : "";
  if (cwd) refuse(cwd, `${operation} cwd`, "cwd");
}

function guardFs(target) {
  for (const name of Object.keys(target)) {
    const base = name.replace(/Sync$/u, "");
    const check = Object.hasOwn(WRITES, base) ? checkWrite : base === "open" ? checkOpen : null;
    const descriptor = Object.getOwnPropertyDescriptor(target, name);
    if (!check || !descriptor || !descriptor.writable) continue;
    target[name] = guardFunction(descriptor.value, name, check);
  }
}

if (!globalThis[GUARDED]) {
  globalThis[GUARDED] = true;
  guardFs(fs);
  guardFs(fs.promises);
  for (const name of CHILD_PROCESS_FUNCTIONS) {
    childProcess[name] = guardFunction(childProcess[name], name, checkChildProcess);
  }
  // An env file from a system location would configure tests as that machine.
  process.loadEnvFile = guardFunction(process.loadEnvFile, "loadEnvFile", (args, operation) => {
    const systemPath = systemPathOf(args[0] ?? ".env");
    if (systemPath) refuse(systemPath, operation, "env");
  });
  syncBuiltinESMExports();
  // Nor the person's own live session state: a test that names no session
  // state root keeps its agent helpers and uploads in a private temporary one,
  // which the process that chose it removes when it exits.
  if (!process.env.VIBE64_CODEX_ATTACHMENTS_ROOT) {
    const testStateRoot = path.join(os.tmpdir(), `vibe64-test-${process.pid}`);
    process.env.VIBE64_CODEX_ATTACHMENTS_ROOT = path.join(testStateRoot, "attachments");
    process.on("exit", () => fs.rmSync(testStateRoot, { force: true, recursive: true }));
  }
}
