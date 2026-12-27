import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { configureVibe64Host } from "@local/vibe64-execution/server/hostProfile";
import { mergePrependEnvironment } from "@local/vibe64-usage-recording/server/tracers";
import { usageScopeKind, usageTraceLineProblem } from "@local/vibe64-usage-recording/shared/contract";
import php from "../../packages/vibe64-usage-recording/src/server/tracers/php.js";
import { buildPhpUsageModule } from "../../packages/vibe64-usage-recording/runtime/php/build.mjs";
import {
  PHP_EXTENSION_DIRECTORY,
  PHP_USAGE_INI_NAME,
  phpUsageScanDirectory
} from "../../packages/vibe64-usage-recording/runtime/php/module.js";
import { RECORDED_PATH_CASES, SECRET_SEGMENTS } from "./usageRecordedPathCases.js";
import { joinRecorded } from "./usageRecordedJoin.js";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";
import { stopProcessGroup } from "../fixtures/processGroupMembers.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(TEST_DIR, "../fixtures/usage-recording/php-http");
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "vibe64-usage-php-"));
// Every prepare() and build in this file uses this module cache.
process.env.VIBE64_USAGE_PHP_MODULE_CACHE = path.join(SCRATCH, "cache");

function onPath(command) {
  return String(process.env.PATH || "").split(path.delimiter).some((directory) => {
    try {
      fs.accessSync(path.join(directory, command), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// Building needs php-config (PHP's development package) on PATH. No declared run installs it, so on a computer without it
// the PHP behaviors below have no proof: run this file on one with php and php-config on PATH (a PHP development package).
const NO_RUN_COVERS = "no declared run installs it, so run this file on a computer that has it";
const BUILD_SKIP = !onPath("php") ? `php is not on PATH (${NO_RUN_COVERS})`
  : !onPath("php-config") ? `php-config (PHP's development package) is not on PATH (${NO_RUN_COVERS})` : false;
let build = null;
let recordingCount = 0;

// This computer's environment without recording variables. A PHP_INI_SCAN_DIR
// set here is the person's own, and recording keeps it.
function cleanEnvironment(extra = {}) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => (
    !name.startsWith("VIBE64_USAGE_") && name !== "NODE_OPTIONS"
  )));
  return { ...environment, ...extra };
}

// The environment the recording service gives a recorded PHP process.
function recordedEnvironment({ recordingDirectory, targetKind = "web", sourceRoot = FIXTURE, extra = {} }) {
  const base = cleanEnvironment(extra);
  const prepared = php.prepare({ recordingDirectory, sourceRoot, recordingId: "rec_abcdefghijklmnopqrst", targetKind });
  assert.equal(prepared.available, true, prepared.reason);
  return {
    ...base,
    ...prepared.environment,
    ...mergePrependEnvironment(prepared.prependEnvironment, base, path.delimiter, php.unsetEnvironment(base)),
    VIBE64_USAGE_RECORDING_DIR: recordingDirectory,
    VIBE64_USAGE_SOURCE_ROOT: sourceRoot,
    VIBE64_USAGE_TARGET_KIND: targetKind
  };
}

function newRecordingDirectory() {
  const directory = path.join(SCRATCH, `recording-${++recordingCount}`);
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "control.json"), "{\"state\":\"recording\"}\n");
  return directory;
}

function hitsFiles(directory) {
  return fs.readdirSync(directory).filter((name) => /^hits-php-[0-9]+(-[0-9]+)?\.ndjson$/u.test(name)).sort();
}

// Reads every hits file into { pid, lines, scopes: Map(scope -> { kind, label, endedAt, counts: Map(key -> count) }) }.
function readTrace(directory) {
  return hitsFiles(directory).map((name) => {
    const lines = fs.readFileSync(path.join(directory, name), "utf8").split("\n").filter(Boolean).map((text) => {
      assert.ok(Buffer.byteLength(text) <= 64 * 1024, "trace lines stay within 64 KiB");
      const line = JSON.parse(text);
      assert.equal(usageTraceLineProblem(line), "", text);
      return line;
    });
    assert.equal(lines[0].type, "header");
    assert.equal(lines[0].runtime, "php");
    const files = new Map();
    const functions = new Map();
    const scopes = new Map();
    for (const line of lines) {
      if (line.type === "file") files.set(line.fileIndex, line);
      if (line.type === "function") {
        assert.ok(files.has(line.fileIndex), "a file is declared before its functions");
        functions.set(line.functionIndex, { ...line, path: files.get(line.fileIndex).path, hash: files.get(line.fileIndex).hash });
      }
      if (line.type === "scope") {
        assert.equal(usageScopeKind(line.scope), line.kind);
        const known = scopes.get(line.scope);
        scopes.set(line.scope, { counts: new Map(), ...known, ...line });
      }
      if (line.type === "hits") {
        assert.ok(scopes.has(line.scope), "a scope line comes before its hits");
        for (const [index, count] of line.counts) {
          assert.ok(functions.has(index), "a function is declared before its hits");
          const fn = functions.get(index);
          const key = `${fn.path}#${fn.name || "-"}@${fn.start.line}`;
          const counts = scopes.get(line.scope).counts;
          counts.set(key, (counts.get(key) || 0) + count);
        }
      }
    }
    return { name, pid: lines[0].pid, lines, files, functions, scopes };
  });
}

function runPhp(args, { env, cwd = FIXTURE }) {
  return spawnSync("php", args, { cwd, env, encoding: "utf8", timeout: 30000 });
}

async function startServer(args, { env, cwd = FIXTURE, port }) {
  const child = spawn("php", args, { cwd, env, detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const stop = () => stopProcessGroup(child, { graceMs: 3000 });
  const deadline = Date.now() + 15000;
  for (;;) {
    const connected = await new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    if (connected) break;
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error(`php ${args.join(" ")} did not start: ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { port, stop, stderr: () => stderr };
}

function request(port, pathname, { method = "GET", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method, headers: { connection: "close", ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function withServer(args, options, use) {
  const server = await startServer(args, options);
  try {
    return await use(server);
  } finally {
    await server.stop();
  }
}

function scopeKeys(scope) {
  return [...scope.counts.keys()].sort();
}

after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

test("prepare says what to run while the module is not built", (t) => {
  // An empty module cache of this test's own, whatever another test of the file has built into the shared one.
  const saved = process.env.VIBE64_USAGE_PHP_MODULE_CACHE;
  process.env.VIBE64_USAGE_PHP_MODULE_CACHE = fs.mkdtempSync(path.join(SCRATCH, "empty-cache-"));
  t.after(() => { process.env.VIBE64_USAGE_PHP_MODULE_CACHE = saved; });
  const result = php.prepare({ recordingDirectory: SCRATCH, sourceRoot: FIXTURE, recordingId: "rec_abcdefghijklmnopqrst", targetKind: "web" });
  assert.equal(result.available, false);
  assert.match(result.reason, /runtime\/php\/build\.mjs/u);
  assert.match(result.reason, /php-config and PHP's headers/u);
});

test("on a host whose PHP comes without its development files, prepare says recording isn't available there yet", (t) => {
  // A host that supplies the runtimes (its runtime packs): the person cannot install PHP's development package.
  const packs = fs.mkdtempSync(path.join(SCRATCH, "packs-"));
  fs.mkdirSync(path.join(packs, "php", "bin"), { recursive: true });
  fs.writeFileSync(path.join(packs, "php", "bin", "php"), "#!/bin/sh\n", { mode: 0o755 });
  configureVibe64Host({ runtimePackRoot: packs });
  t.after(() => configureVibe64Host(null));
  const prepare = () => php.prepare({ recordingDirectory: SCRATCH, sourceRoot: FIXTURE, recordingId: "rec_abcdefghijklmnopqrst", targetKind: "web" });
  assert.deepEqual(prepare(), {
    available: false,
    reason: "PHP usage recording isn't available on this workspace yet: its PHP comes without the development files " +
      "(php-config and PHP's headers) the recording module is built with."
  });
  // Once the host's PHP has them, the module can be built there, and prepare says what to run.
  fs.writeFileSync(path.join(packs, "php", "bin", "php-config"), "#!/bin/sh\n", { mode: 0o755 });
  assert.match(prepare().reason, /runtime\/php\/build\.mjs/u);
});


test("prepare loads the built module through PHP_INI_SCAN_DIR and keeps PHP's own scan directory", () => {
  const previous = process.env.VIBE64_USAGE_PHP_MODULE_CACHE;
  process.env.VIBE64_USAGE_PHP_MODULE_CACHE = path.join(SCRATCH, "fake-cache");
  try {
    const scanDirectory = phpUsageScanDirectory();
    fs.mkdirSync(scanDirectory, { recursive: true });
    fs.writeFileSync(path.join(scanDirectory, PHP_USAGE_INI_NAME), "extension=/nowhere/vibe64_usage.so\n");
    const prepared = php.prepare({ recordingDirectory: SCRATCH, sourceRoot: FIXTURE, recordingId: "rec_abcdefghijklmnopqrst", targetKind: "terminal" });
    assert.deepEqual(prepared, { available: true, environment: {}, prependEnvironment: { PHP_INI_SCAN_DIR: `${scanDirectory}:` } });
    // As the recording service merges it: nothing set keeps PHP's default
    // directory (the trailing empty segment); a set value keeps exactly its own segments.
    const merge = (existing) => mergePrependEnvironment(prepared.prependEnvironment, { PHP_INI_SCAN_DIR: existing }, ":").PHP_INI_SCAN_DIR;
    assert.equal(merge(undefined), `${scanDirectory}:`);
    assert.equal(merge(""), `${scanDirectory}:`);
    assert.equal(merge("/conf/php.d"), `${scanDirectory}:/conf/php.d`);
    assert.equal(merge(":/conf/php.d"), `${scanDirectory}::/conf/php.d`);
  } finally {
    process.env.VIBE64_USAGE_PHP_MODULE_CACHE = previous;
  }
});

// The php a PATH names is the project's to choose, so the server only reads it: each php here marks a file if run.
test("the scan folder a Nix PHP wrapper declares is read from the wrapper, which never runs, and nothing else", () => {
  const root = fs.mkdtempSync(path.join(SCRATCH, "wrappers-"));
  const ran = path.join(root, "ran");
  const declared = path.join(root, "php-with-extensions", "lib");
  fs.mkdirSync(declared, { recursive: true });
  let count = 0;
  // unsetEnvironment for a PATH whose only php has this content, or links to a file with it.
  const folderOf = (content, { link = false } = {}) => {
    const bin = path.join(root, `bin-${++count}`);
    fs.mkdirSync(bin);
    const file = link ? path.join(root, `target-${count}`) : path.join(bin, "php");
    fs.writeFileSync(file, content, { mode: 0o755 });
    if (link) fs.symlinkSync(file, path.join(bin, "php"));
    return php.unsetEnvironment({ PATH: bin }).PHP_INI_SCAN_DIR;
  };
  const runs = `#!/bin/sh\necho "$0" >> '${ran}'\n`;
  const marker = path.join(root, "php-unwrapped");
  fs.writeFileSync(marker, runs, { mode: 0o755 });
  // nixpkgs' makeShellWrapper output, verbatim (271 bytes): $out/bin/php of
  //   nix --extra-experimental-features 'nix-command flakes' build --impure --no-link --print-out-paths --expr '
  //     let pkgs = (builtins.getFlake "https://releases.nixos.org/nixpkgs/nixpkgs-26.11pre1126808.619c39f6eac5/nixexprs.tar.zst").legacyPackages.${builtins.currentSystem}; in
  //     pkgs.runCommand "php-shell-wrapper" { nativeBuildInputs = [ pkgs.makeShellWrapper ]; } '"''"'
  //       mkdir -p $out/lib $out/libexec $out/bin
  //       printf "#!/bin/sh\nexit 0\n" > $out/libexec/php
  //       chmod +x $out/libexec/php
  //       makeShellWrapper $out/libexec/php $out/bin/php --set-default PHP_INI_SCAN_DIR $out/lib
  //     '"''"
  // on nixpkgs 619c39f6eac5d1ed6b8f073a9414baf7034b2356 (nixpkgs-unstable 26.11pre1126808), whose PHP wraps itself with
  // the same --set-default (wrapProgram $out/bin/php --set-default PHP_INI_SCAN_DIR $out/lib) through makeBinaryWrapper.
  const SHELL_WRAPPER = [
    "#! /nix/store/hasnvc0j36gg6qrdsfcx7yivx3c2bpqr-bash-5.3p20/bin/bash -e",
    "export PHP_INI_SCAN_DIR=${PHP_INI_SCAN_DIR-'/nix/store/a55chvcy0bnr0rnq7ys2vr8frwr4b6sf-php-shell-wrapper/lib'}",
    "exec \"/nix/store/a55chvcy0bnr0rnq7ys2vr8frwr4b6sf-php-shell-wrapper/libexec/php\"  \"$@\" ",
    ""
  ].join("\n");
  assert.equal(createHash("sha256").update(SHELL_WRAPPER).digest("hex"),
    "590e59a5b8e84258b2ea9df33757ee1b402f39eef7e3542ddcbc1542690fb3a2", "the generated wrapper, byte for byte");
  // Its three store paths are substituted, and nothing else:
  const shell = (folder) => SHELL_WRAPPER
    // SUBSTITUTED 1: the declared $out/lib, with the folder under test;
    .replace("'/nix/store/a55chvcy0bnr0rnq7ys2vr8frwr4b6sf-php-shell-wrapper/lib'", () => `'${folder}'`)
    // SUBSTITUTED 2: the exec'd $out/libexec/php, with the marker writer;
    .replace("\"/nix/store/a55chvcy0bnr0rnq7ys2vr8frwr4b6sf-php-shell-wrapper/libexec/php\"", () => `"${marker}"`)
    // SUBSTITUTED 3: the store's bash, with /bin/sh, so a server that ran the wrapper would leave the marker on any host.
    .replace("/nix/store/hasnvc0j36gg6qrdsfcx7yivx3c2bpqr-bash-5.3p20/bin/bash", () => "/bin/sh");
  assert.doesNotMatch(shell(declared), /\/nix\/store\//u);
  assert.equal(folderOf(shell(declared)), declared);
  assert.equal(fs.existsSync(ran), false, "the server ran the php on PATH");
  // Only the line makeShellWrapper writes counts: the same line with `:-`, or with its folder unquoted, which no
  // makeWrapper has written, gives nothing.
  const quoted = `'${declared}'`;
  for (const variant of [`:-${quoted}`, `-${declared}`, `:-${declared}`]) {
    const near = shell(declared).replace(`-${quoted}`, () => variant);
    assert.notEqual(near, shell(declared));
    assert.equal(folderOf(near), "", variant);
  }
  // makeBinaryWrapper's program, whose strings hold its setenv call (16 KB on a Nix host), reached through a link as a
  // host's /usr/local/bin/php reaches its runtime pack.
  const binary = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.alloc(16 * 1024),
    Buffer.from(`PHP_INI_SCAN_DIR\0${declared}\0setenv("PHP_INI_SCAN_DIR", "${declared}", 0)\0`)]);
  assert.equal(folderOf(binary, { link: true }), declared);
  // Only an absolute folder that exists is passed on.
  for (const folder of [path.join(root, "missing"), "relative/lib", `${declared}${path.delimiter}${declared}`]) {
    assert.equal(folderOf(shell(folder)), "", folder);
  }
  // A file the server can read that names a folder in neither wrapper's form, behind a link, gives nothing.
  const decoy = [
    runs,
    `PHP_INI_SCAN_DIR=${declared}`,
    `export PHP_INI_SCAN_DIR="${declared}"`,
    `setenv("PHP_INI_SCAN_DIR", "${declared}", 1)`,
    `--set 'PHP_INI_SCAN_DIR' '${declared}'`,
    `echo "Scan for additional .ini files in: ${declared}"`
  ].join("\n");
  assert.equal(folderOf(decoy, { link: true }), "");
  // Nothing over 1 MiB is read: a wrapper is never that big, and PHP itself always is.
  const sized = (bytes) => `${shell(declared)}${"#".repeat(bytes - Buffer.byteLength(shell(declared)) - 1)}\n`;
  assert.equal(folderOf(sized(1024 * 1024)), declared);
  assert.equal(folderOf(sized(1024 * 1024 + 1)), "");
  // Nor anything but a regular file: a FIFO, which a plain read would wait on forever.
  const fifo = path.join(root, "fifo-bin");
  fs.mkdirSync(fifo);
  if (spawnSync("mkfifo", ["-m", "755", path.join(fifo, "php")]).status === 0) {
    assert.deepEqual(php.unsetEnvironment({ PATH: fifo }), { PHP_INI_SCAN_DIR: "" });
  }
  assert.equal(fs.existsSync(ran), false, "the server ran the php on PATH");
});

// The module's label rule needs nothing from PHP, so this compiles it alone.
test("the PHP module labels a local request's path with its opaque segments redacted", { skip: onPath("cc") ? false : `cc is not on PATH (${NO_RUN_COVERS})` }, () => {
  const harness = path.join(SCRATCH, "recorded-path.c");
  fs.writeFileSync(harness, [
    "#include <stdio.h>",
    `#include ${JSON.stringify(path.join(PHP_EXTENSION_DIRECTORY, "vibe64_path.h"))}`,
    "int main(void) {",
    "  static char line[8192];",
    "  char out[257];",
    "  while (fgets(line, sizeof line, stdin)) {",
    "    v64_recorded_path(line, strcspn(line, \"\\n\"), out, 256);",
    "    puts(out);",
    "  }",
    "  return 0;",
    "}",
    ""
  ].join("\n"));
  const binary = path.join(SCRATCH, "recorded-path");
  const compiled = spawnSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-o", binary, harness], { encoding: "utf8" });
  assert.equal(compiled.status, 0, compiled.stderr);
  const input = RECORDED_PATH_CASES.map(([requestPath]) => requestPath);
  const result = spawnSync(binary, { input: `${[...input, "/caf\u00e9/x", `/${"g".repeat(254)}\u00e9`].join("\n")}\n`, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.split("\n").slice(0, -1), [
    ...RECORDED_PATH_CASES.map(([, recorded]) => recorded),
    "/caf\u00e9/x",
    // A cut never splits a character.
    `/${"g".repeat(254)}`
  ]);
});

test("the PHP module opens no socket", () => {
  const source = fs.readFileSync(path.join(PHP_EXTENSION_DIRECTORY, "vibe64_usage.c"), "utf8");
  for (const call of ["socket(", "connect(", "bind(", "listen(", "accept(", "fork(", "pthread_create("]) {
    assert.equal(source.includes(call), false, call);
  }
});

// Genesis's own function records for the fixture files, as its call web reports
// them (methods and closures at their own column), which the usage map's join
// rule (tests/server/usageRecordedJoin.js) matches recorded functions against.
const GENESIS_FUNCTIONS = Object.entries({
  "bin/run.php": [{ kind: "module", name: "", line: 1, column: 1 }],
  "prepend.php": [{ kind: "module", name: "", line: 1, column: 1 }, { kind: "function", name: "fixture_prepended", line: 4, column: 1 }],
  "public/index.php": [{ kind: "module", name: "", line: 1, column: 1 }],
  "src/helpers.php": [{ kind: "module", name: "", line: 1, column: 1 }, { kind: "function", name: "remember", line: 4, column: 1 }],
  "src/AlphaService.php": [
    { kind: "module", name: "", line: 1, column: 1 }, { kind: "method", name: "run", line: 6, column: 5 },
    { kind: "method", name: "alphaOnly", line: 11, column: 5 }, { kind: "arrow", name: "", line: 13, column: 36 }
  ],
  "src/BetaService.php": [
    { kind: "module", name: "", line: 1, column: 1 }, { kind: "method", name: "run", line: 6, column: 5 },
    { kind: "method", name: "betaOnly", line: 11, column: 5 }, { kind: "closure", name: "", line: 13, column: 19 }
  ]
}).flatMap(([filePath, records]) => records.map((record) => ({ path: filePath, ...record })));

// A terminal run of bin/run.php: its own file, the service file it includes,
// and the service's methods and arrow function called three times.
const RUN_COUNTS = {
  "bin/run.php#-@1": 1,
  "src/AlphaService.php#-@1": 1,
  "src/AlphaService.php#run@6": 3,
  "src/AlphaService.php#alphaOnly@11": 3,
  "src/AlphaService.php#-@13": 9
};

describe("with the module built for this computer's PHP", { skip: BUILD_SKIP }, () => {
  before(() => {
    build = buildPhpUsageModule();
  });

  test("the build command reuses a module built for the same PHP and source", () => {
    assert.equal(build.cached, false);
    assert.match(path.basename(path.dirname(build.modulePath)), /^[0-9]+-nts(-debug)?-[0-9a-f]{16}$/u);
    const again = buildPhpUsageModule();
    assert.equal(again.cached, true);
    assert.equal(again.modulePath, build.modulePath);
    assert.equal(again.scanDirectory, phpUsageScanDirectory());
    const ini = fs.readFileSync(path.join(again.scanDirectory, PHP_USAGE_INI_NAME), "utf8");
    assert.ok(ini.includes(`extension="${build.modulePath}"`));
  });

  test("a recorded PHP keeps loading the extensions it is installed with", () => {
    const modules = (env) => {
      const result = runPhp(["-m"], { env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.split("\n").map((name) => name.trim()).filter((name) => name && !name.startsWith("["));
    };
    const prepared = php.prepare({ targetKind: "web" });
    const ours = prepared.prependEnvironment.PHP_INI_SCAN_DIR;
    // As the recording service merges it for a launch with this environment.
    const recordedWith = (environment) => cleanEnvironment(mergePrependEnvironment(
      prepared.prependEnvironment, environment, path.delimiter, php.unsetEnvironment(environment)));
    const baseline = modules(cleanEnvironment());
    const recorded = modules(recordedWith(process.env));
    assert.ok(recorded.includes("vibe64_usage"));
    for (const name of baseline) {
      assert.ok(recorded.includes(name), `${name} still loads`);
    }
    // A person's own value keeps its meaning: an extra directory with or without PHP's compiled-in one, loading
    // everything that value loads without recording.
    const extra = path.join(SCRATCH, "extra-ini");
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, "memory.ini"), "memory_limit=123M\n");
    const probe = "echo ini_get('memory_limit'), ' ', extension_loaded('vibe64_usage') ? 'loaded' : 'missing';";
    for (const existing of [extra, `:${extra}`]) {
      const env = recordedWith({ ...process.env, PHP_INI_SCAN_DIR: existing });
      assert.equal(runPhp(["-r", probe], { env }).stdout, "123M loaded");
      const unrecorded = modules(cleanEnvironment({ PHP_INI_SCAN_DIR: existing }));
      assert.ok(unrecorded.every((name) => modules(env).includes(name)), `${existing}: ${unrecorded.join(",")}`);
    }
    if (process.env.PHP_INI_SCAN_DIR) {
      return;
    }
    if (/Additional \.ini files parsed:\s+\S+\.ini/u.test(runPhp(["--ini"], { env: cleanEnvironment() }).stdout)) {
      // Without the trailing separator PHP would scan only our directory.
      const alone = modules(cleanEnvironment({ PHP_INI_SCAN_DIR: ours.slice(0, -1) }));
      assert.ok(baseline.some((name) => !alone.includes(name)));
    }
  });

  test("the module stays inert when misconfigured or already stopping", () => {
    const directory = newRecordingDirectory();
    const link = path.join(SCRATCH, "linked-recording");
    fs.symlinkSync(directory, link);
    const recorded = recordedEnvironment({ recordingDirectory: directory, targetKind: "terminal" });
    const cases = {
      "no recording variables": { VIBE64_USAGE_RECORDING_DIR: null, VIBE64_USAGE_SOURCE_ROOT: null },
      "a relative recording directory": { VIBE64_USAGE_RECORDING_DIR: path.relative(FIXTURE, directory) },
      "a symlinked recording directory": { VIBE64_USAGE_RECORDING_DIR: link },
      "a missing source root": { VIBE64_USAGE_SOURCE_ROOT: path.join(SCRATCH, "missing") },
      "a relative source root": { VIBE64_USAGE_SOURCE_ROOT: "." }
    };
    for (const [label, change] of Object.entries(cases)) {
      const env = Object.fromEntries(Object.entries({ ...recorded, ...change }).filter(([, value]) => value !== null));
      const result = runPhp(["bin/run.php"], { env });
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, "ran\n", ""], label);
      assert.deepEqual(hitsFiles(directory), [], label);
    }
    fs.writeFileSync(path.join(directory, "control.json"), "{ \"state\": \"stopping\" }\n");
    assert.equal(runPhp(["bin/run.php"], { env: recorded }).stdout, "ran\n");
    assert.deepEqual(fs.readdirSync(directory).sort(), ["control.json"], "a process started after the stop writes no file");
  });

  test("a terminal run records its run scope with exact call counts", () => {
    const directory = newRecordingDirectory();
    const result = runPhp(["bin/run.php"], { env: recordedEnvironment({ recordingDirectory: directory, targetKind: "terminal" }) });
    assert.equal(result.stdout, "ran\n", result.stderr);
    const traces = readTrace(directory);
    assert.equal(traces.length, 1);
    const [trace] = traces;
    assert.equal(trace.name, `hits-php-${trace.pid}.ndjson`);
    assert.deepEqual(trace.lines[1], { type: "tracer", state: "ready" });
    assert.deepEqual([...trace.scopes.keys()], [`run_${trace.pid}`]);
    const scope = trace.scopes.get(`run_${trace.pid}`);
    assert.equal(scope.kind, "run");
    assert.equal(scope.label, undefined);
    assert.ok(scope.endedAt);
    assert.deepEqual(Object.fromEntries(scope.counts), RUN_COUNTS);

    const web = newRecordingDirectory();
    runPhp(["bin/run.php"], { env: recordedEnvironment({ recordingDirectory: web, targetKind: "web" }) });
    const [background] = readTrace(web);
    assert.equal(background.scopes.get(`bg_${background.pid}`)?.kind, "background");
  });

  test("an included file's top-level code counts once per include, whichever executor PHP runs", () => {
    // PHP skips running an included body that only returns a constant (a file
    // that only declares, or a configuration file) unless an extension such as
    // Xdebug or PCOV replaces its executor. The counts are the same either way.
    const probe = recordedEnvironment({ recordingDirectory: newRecordingDirectory(), targetKind: "terminal" });
    const loaded = runPhp(["-m"], { env: probe }).stdout.split("\n").map((name) => name.trim());
    const executors = [
      [],
      ...(loaded.includes("xdebug") ? [["-d", "xdebug.mode=off"], ["-d", "xdebug.mode=develop"]] : []),
      ...(loaded.includes("pcov") ? [["-d", "pcov.enabled=0"], ["-d", "pcov.enabled=1"]] : [])
    ];
    for (const settings of executors) {
      for (const [script, output, expected] of [
        ["bin/run.php", "ran\n", RUN_COUNTS],
        ["bin/includes.php", "included\n", {
          "bin/includes.php#-@1": 1,
          "src/settings.php#-@1": 2,
          "src/helpers.php#-@1": 1
        }]
      ]) {
        const directory = newRecordingDirectory();
        const result = runPhp([...settings, script], { env: recordedEnvironment({ recordingDirectory: directory, targetKind: "terminal" }) });
        assert.equal(result.stdout, output, result.stderr);
        const [trace] = readTrace(directory);
        assert.deepEqual(Object.fromEntries(trace.scopes.get(`run_${trace.pid}`).counts), expected, `${settings.join(" ")} ${script}`);
      }
    }
  });

  test("requests under php -S -t public are recorded one by one, with the project's auto_prepend_file", async () => {
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    const env = { ...recordedEnvironment({ recordingDirectory: directory }), PHP_CLI_SERVER_WORKERS: "3" };
    const jobs = Array.from({ length: 12 }, (_, index) => ({ id: `r_${String(index + 1).padStart(6, "0")}`, service: index % 2 ? "beta" : "alpha" }));
    await withServer(["-d", `auto_prepend_file=${FIXTURE}/prepend.php`, "-S", `127.0.0.1:${port}`, "-t", "public"], { env, port }, async () => {
      const responses = await Promise.all(jobs.map((job) => request(port, `/${job.service}?sleep=150`, { headers: { "x-vibe64-recording-request": job.id } })));
      responses.forEach((response, index) => assert.equal(JSON.parse(response.body).service, jobs[index].service));
      assert.equal((await request(port, "/alpha?token=hidden#part")).status, 200);
    });
    const serverTrace = readTrace(directory);
    const scopes = new Map(serverTrace.flatMap((trace) => [...trace.scopes].map(([id, scope]) => [id, { ...scope, pid: trace.pid }])));
    // Every request includes the helpers and both services' files.
    const shared = [
      "prepend.php#-@1", "prepend.php#fixture_prepended@4", "public/index.php#-@1",
      "src/AlphaService.php#-@1", "src/BetaService.php#-@1", "src/helpers.php#-@1", "src/helpers.php#remember@4"
    ];
    for (const job of jobs) {
      const scope = scopes.get(job.id);
      assert.equal(scope?.kind, "request", job.id);
      const own = job.service === "alpha"
        ? ["src/AlphaService.php#-@13", "src/AlphaService.php#alphaOnly@11", "src/AlphaService.php#run@6"]
        : ["src/BetaService.php#-@13", "src/BetaService.php#betaOnly@11", "src/BetaService.php#run@6"];
      assert.deepEqual(scopeKeys(scope), [...shared, ...own].sort(), job.id);
      assert.ok(scope.endedAt);
    }
    const requestsPerProcess = serverTrace.map((trace) => [...trace.scopes.keys()].filter((id) => id.startsWith("r_")).length);
    assert.ok(Math.max(...requestsPerProcess) >= 2, "a worker process recorded several requests separately");
    const local = [...scopes.values()].filter((scope) => scope.kind === "local-request");
    assert.equal(local.length, 1);
    assert.match(local[0].scope, new RegExp(`^l_${local[0].pid}_[0-9]+$`, "u"));
    assert.equal(local[0].label, "GET /alpha");
  });

  test("requests through a router script, as php artisan serve runs them, are recorded one by one", async () => {
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    await withServer(["bin/serve.php", String(port)], { env: recordedEnvironment({ recordingDirectory: directory }), port }, async () => {
      for (const [index, service] of ["alpha", "beta", "alpha"].entries()) {
        const response = await request(port, `/${service}`, { headers: { "x-vibe64-recording-request": `r_00000${index + 1}` } });
        assert.equal(JSON.parse(response.body).service, service);
      }
    });
    const traces = readTrace(directory);
    assert.ok(traces.length >= 2, "the serving command and its php -S child each load the recorder");
    const scopes = new Map(traces.flatMap((trace) => [...trace.scopes]));
    for (const [id, service] of [["r_000001", "Alpha"], ["r_000002", "Beta"], ["r_000003", "Alpha"]]) {
      const keys = scopeKeys(scopes.get(id));
      const other = service === "Alpha" ? "Beta" : "Alpha";
      assert.ok(keys.includes("server.php#-@1"), id);
      assert.ok(keys.includes(`src/${service}Service.php#run@6`), id);
      // The front controller includes both services' files but runs one service.
      assert.deepEqual(keys.filter((key) => key.startsWith(`src/${other}Service.php#`)), [`src/${other}Service.php#-@1`], id);
    }
  });

  test("a stopped recording leaves a running server idle", async () => {
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    await withServer(["-S", `127.0.0.1:${port}`, "-t", "public"], { env: recordedEnvironment({ recordingDirectory: directory }), port }, async () => {
      await request(port, "/alpha", { headers: { "x-vibe64-recording-request": "r_000001" } });
      fs.writeFileSync(path.join(directory, "control.json"), "{\"state\":\"stopping\"}\n");
      await request(port, "/alpha", { headers: { "x-vibe64-recording-request": "r_000002" } });
      await request(port, "/beta", { headers: { "x-vibe64-recording-request": "r_000003" } });
    });
    const [trace] = readTrace(directory);
    assert.deepEqual([...trace.scopes.keys()], ["r_000001"]);
    assert.deepEqual(trace.lines.at(-1), { type: "tracer", state: "idle" });
  });

  test("a php -S worker that first runs after the stop writes no file", async () => {
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    const env = { ...recordedEnvironment({ recordingDirectory: directory }), PHP_CLI_SERVER_WORKERS: "2" };
    await withServer(["-S", `127.0.0.1:${port}`, "-t", "public"], { env, port }, async () => {
      fs.writeFileSync(path.join(directory, "control.json"), "{\"state\":\"stopping\"}\n");
      await Promise.all(["r_000001", "r_000002", "r_000003", "r_000004"].map((id) => (
        request(port, "/alpha?sleep=100", { headers: { "x-vibe64-recording-request": id } })
      )));
    });
    const traces = readTrace(directory);
    assert.equal(traces.length, 1, "only the server process that started while recording has a file");
    assert.equal(traces[0].scopes.size, 0);
  });

  test("records no query, header, cookie, body, argument or environment value", async () => {
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    const env = { ...recordedEnvironment({ recordingDirectory: directory, extra: { FIXTURE_SECRET: "SECRET-ENV" } }) };
    await withServer(["-S", `127.0.0.1:${port}`, "-t", "public"], { env, port }, async () => {
      for (const id of ["r_000001", "r_00000SECRET-ID"]) {
        const response = await request(port, "/alpha?token=SECRET-QUERY", {
          method: "POST",
          headers: { cookie: "session=SECRET-COOKIE", authorization: "Bearer SECRET-HEADER", "x-vibe64-recording-request": id },
          body: "SECRET-BODY"
        });
        assert.equal(JSON.parse(response.body).service, "alpha");
      }
    });
    const traces = readTrace(directory);
    const kinds = traces.flatMap((trace) => [...trace.scopes.values()].map((scope) => scope.kind)).sort();
    assert.deepEqual(kinds, ["local-request", "request"]);
    for (const name of fs.readdirSync(directory)) {
      assert.equal(fs.readFileSync(path.join(directory, name), "utf8").includes("SECRET"), false, name);
    }
  });

  test("a local request's label is written with its opaque segments redacted", async () => {
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    await withServer(["-S", `127.0.0.1:${port}`, "-t", "public"], { env: recordedEnvironment({ recordingDirectory: directory }), port }, async () => {
      for (const [requestPath] of RECORDED_PATH_CASES) await request(port, requestPath);
    });
    const labels = readTrace(directory).flatMap((trace) => [...trace.scopes.values()])
      .filter((scope) => scope.kind === "local-request").map((scope) => scope.label);
    assert.deepEqual(labels.sort(), RECORDED_PATH_CASES.map(([, recorded]) => `GET ${recorded}`).sort());
    for (const name of fs.readdirSync(directory)) {
      const text = fs.readFileSync(path.join(directory, name), "utf8");
      for (const secret of SECRET_SEGMENTS) assert.equal(text.includes(secret), false, `${secret} in ${name}`);
    }
  });

  test("a process that keeps its pid writes its own second file", (t) => {
    const probe = recordedEnvironment({ recordingDirectory: newRecordingDirectory(), targetKind: "terminal" });
    if (runPhp(["-r", "echo function_exists('pcntl_exec') ? 'yes' : 'no';"], { env: probe }).stdout !== "yes") {
      t.skip(`pcntl is not available in this PHP (${NO_RUN_COVERS}: a PHP built with pcntl)`);
      return;
    }
    const directory = newRecordingDirectory();
    const result = runPhp(["bin/run.php"], { env: recordedEnvironment({ recordingDirectory: directory, targetKind: "terminal", extra: { FIXTURE_EXEC_AGAIN: "1" } }) });
    assert.equal(result.stdout, "ran\n", result.stderr);
    const traces = readTrace(directory);
    assert.deepEqual(traces.map((trace) => trace.name), [`hits-php-${traces[0].pid}-2.ndjson`, `hits-php-${traces[0].pid}.ndjson`]);
    assert.equal(traces[0].pid, traces[1].pid);
  });

  test("the usage map joins modules exactly, named functions by name and line, and leaves closures unjoined", async () => {
    // Its own recording: one request to each service of the fixture under php -S.
    const directory = newRecordingDirectory();
    const port = await portBelowEphemeralRange();
    const env = recordedEnvironment({ recordingDirectory: directory });
    await withServer(["-d", `auto_prepend_file=${FIXTURE}/prepend.php`, "-S", `127.0.0.1:${port}`, "-t", "public"], { env, port }, async () => {
      for (const [index, service] of ["alpha", "beta"].entries()) {
        await request(port, `/${service}`, { headers: { "x-vibe64-recording-request": `r_00000${index + 1}` } });
      }
    });
    const serverTrace = readTrace(directory);
    const recorded = serverTrace.flatMap((trace) => [...trace.functions.values()]);
    const key = (fn) => `${fn.path}#${fn.name || "-"}@${fn.start.line}`;
    const statuses = (joined) => Object.fromEntries(recorded.map((fn, position) => [key(fn), joined[position].join]));
    const joined = joinRecorded(FIXTURE, GENESIS_FUNCTIONS, recorded);
    // Each recorded function joins the record of its own file and name, which also proves its fingerprint is the
    // file's own hash, as Genesis takes it.
    for (const [position, { record }] of joined.entries()) {
      if (record) assert.deepEqual([record.path, record.name], [recorded[position].path, recorded[position].name], key(recorded[position]));
    }
    // A file changed since the scan joins as stale.
    assert.deepEqual(Object.entries(statuses(joinRecorded(FIXTURE, GENESIS_FUNCTIONS, recorded, { changed: ["src/AlphaService.php"] })))
      .filter(([name]) => name.startsWith("src/AlphaService.php#")).map(([, join]) => join), ["stale", "stale", "stale", "stale"]);
    assert.deepEqual(statuses(joined), {
      "prepend.php#-@1": "exact",
      "prepend.php#fixture_prepended@4": "exact",
      "public/index.php#-@1": "exact",
      "src/helpers.php#-@1": "exact",
      "src/helpers.php#remember@4": "exact",
      "src/AlphaService.php#-@1": "exact",
      "src/AlphaService.php#run@6": "name-line",
      "src/AlphaService.php#alphaOnly@11": "name-line",
      "src/AlphaService.php#-@13": "none",
      "src/BetaService.php#-@1": "exact",
      "src/BetaService.php#run@6": "name-line",
      "src/BetaService.php#betaOnly@11": "name-line",
      "src/BetaService.php#-@13": "none"
    });
  });
});

test("the build command runs through a symlinked package folder", () => {
  const link = path.join(SCRATCH, "linked-package");
  fs.symlinkSync(path.resolve(PHP_EXTENSION_DIRECTORY, "../../.."), link, "dir");
  const result = spawnSync(process.execPath, [path.join(link, "runtime/php/build.mjs")], { encoding: "utf8", timeout: 120000 });
  if (BUILD_SKIP) {
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /^PHP usage recorder was not built: /u);
  } else {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^PHP usage recorder (already built|built) for PHP /u);
  }
});

// One machine records one PHP at a time: its scan folder loads the module of the PHP built last. A build for another PHP
// API takes the recorder from the PHP built before, and says so, rather than leaving that PHP's recordings to find out.
test("a build for another PHP says it replaces the recorder of the PHP built before, which records again once built for it", () => {
  const root = path.join(SCRATCH, "two-phps");
  const script = (file, lines) => fs.writeFileSync(file, `#!/bin/sh\n${lines.join("\n")}\n`, { mode: 0o755 });
  // A php-config and PHP of the API given, which load any module, and a compiler that writes the file it is asked for.
  const phpOf = (api, version) => {
    const folder = path.join(root, api);
    fs.mkdirSync(folder, { recursive: true });
    script(path.join(folder, "php"), [
      'case "$*" in',
      `  *-i) printf 'PHP Version => ${version}\\nPHP Extension Build => API${api},NTS\\n' ;;`,
      "  *-m) echo vibe64_usage ;;",
      "esac"
    ]);
    script(path.join(folder, "php-config"), [`case "$1" in --includes) echo -I${folder} ;; --php-binary) echo ${folder}/php ;; esac`]);
    return path.join(folder, "php-config");
  };
  const cc = path.join(root, "cc");
  fs.mkdirSync(root, { recursive: true });
  script(cc, ['while [ $# -gt 0 ]; do if [ "$1" = -o ]; then : > "$2"; fi; shift; done']);
  const env = { PATH: process.env.PATH, HOME: SCRATCH, CC: cc, VIBE64_USAGE_PHP_MODULE_CACHE: path.join(root, "cache") };

  const first = buildPhpUsageModule({ phpConfig: phpOf("20230831", "8.3.0"), env });
  const again = buildPhpUsageModule({ phpConfig: phpOf("20230831", "8.3.0"), env });
  const command = spawnSync(process.execPath, [path.resolve(PHP_EXTENSION_DIRECTORY, "../build.mjs"),
    `--php-config=${phpOf("20240924", "8.4.0")}`], { encoding: "utf8", env, timeout: 60000 });
  assert.equal(command.status, 0, command.stderr);
  assert.deepEqual([first.switchedFrom, again.switchedFrom], [null, null], "the first build and a build for the same PHP replace nothing");
  assert.match(command.stdout, /^PHP usage recorder built for PHP 8\.4\.0 \(20240924-nts\)\.$/mu);
  assert.match(command.stdout, new RegExp("^It replaces the recorder built for PHP API 20230831-nts: this machine records one PHP at a "
    + "time, so recording that PHP again needs this build run with its php-config\\.$", "mu"));
  assert.match(fs.readFileSync(path.join(phpUsageScanDirectory(env), PHP_USAGE_INI_NAME), "utf8"), /modules\/20240924-nts-/u);
});
