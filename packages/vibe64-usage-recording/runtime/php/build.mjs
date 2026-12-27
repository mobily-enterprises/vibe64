#!/usr/bin/env node
// Builds the PHP usage recorder module for one PHP and makes it the one a
// recorded process loads.
//
//   node build.mjs [--php-config=/path/to/php-config] [--force] [--help]
//
// It needs php-config and PHP's headers (your PHP's development package, for
// example php8.3-dev) plus a C compiler. Without --php-config it builds for
// the php-config on PATH. A module already built for the same PHP API version
// and source is reused unless --force is given.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { writeFileAtomicSync } from "@local/vibe64-core/server/atomicFile";

import {
  PHP_EXTENSION_DIRECTORY,
  PHP_EXTENSION_SOURCES,
  PHP_USAGE_INI_NAME,
  PHP_USAGE_MODULE_NAME,
  phpUsageModuleCache,
  phpUsageModulePath,
  phpUsageScanDirectory
} from "./module.js";

const DEVELOPMENT_PACKAGE_HINT = "Install your PHP's development package (for example php8.3-dev), which provides php-config and PHP's headers.";

function findOnPath(command, env) {
  for (const directory of String(env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not in this directory.
    }
  }
  return "";
}

// The build never runs inside a recording, so the recorder stays inert in it.
function buildEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("VIBE64_USAGE_")));
}

function run(command, args, { cwd, env }) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) {
    throw new Error(`${path.basename(command)} could not run: ${result.error.message}`);
  }
  return { ok: result.status === 0, output: `${result.stdout || ""}${result.stderr || ""}` };
}

// One compiler run with the flags phpize's build gives a shared extension: the
// module is one C file, and configure's hundreds of checks only ever found the
// same answers while taking most of the build's time.
function compile({ phpConfig, compiler, cacheRoot, env }) {
  const includes = run(phpConfig, ["--includes"], { env });
  if (!includes.ok) {
    throw new Error(`${phpConfig} --includes failed:\n${includes.output.trim()}`);
  }
  fs.mkdirSync(cacheRoot, { recursive: true });
  const buildDirectory = fs.mkdtempSync(path.join(cacheRoot, ".build-"));
  try {
    const output = path.join(buildDirectory, PHP_USAGE_MODULE_NAME);
    const args = [
      "-shared", "-fPIC", "-O2", "-D_GNU_SOURCE", "-DCOMPILE_DL_VIBE64_USAGE",
      ...includes.output.trim().split(/\s+/u),
      // macOS resolves PHP's own symbols when PHP loads the module.
      ...(process.platform === "darwin" ? ["-undefined", "dynamic_lookup"] : []),
      "-o", output,
      ...PHP_EXTENSION_SOURCES.filter((name) => name.endsWith(".c")).map((name) => path.join(PHP_EXTENSION_DIRECTORY, name))
    ];
    const [command, ...compilerArgs] = compiler;
    const step = run(command, [...compilerArgs, ...args], { cwd: buildDirectory, env });
    if (!step.ok) {
      const logPath = path.join(cacheRoot, "build.log");
      fs.writeFileSync(logPath, `$ ${[...compiler, ...args].join(" ")}\n${step.output}\n`, "utf8");
      throw new Error(`${path.basename(command)} failed. Full log: ${logPath}\n${step.output.trim().split("\n").slice(-15).join("\n")}`);
    }
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(buildDirectory, { recursive: true, force: true });
  }
}

/**
 * The module of another PHP that the scan directory's ini file loads now, which
 * this build replaces: { modulePath, phpApi }, or null. A machine records one PHP
 * at a time (module.js).
 * @param {string} iniPath
 * @param {string} modulePath this build's module
 */
function replacedModule(iniPath, modulePath) {
  let text;
  try {
    text = fs.readFileSync(iniPath, "utf8");
  } catch {
    return null;
  }
  const named = /^extension="(.*)"$/mu.exec(text)?.[1] || "";
  if (!named || named === modulePath) return null;
  return { modulePath: named, phpApi: path.basename(path.dirname(named)).replace(/-[0-9a-f]{16}$/u, "") };
}

/**
 * Builds, or reuses, the PHP usage module for the PHP that php-config names,
 * proves PHP loads it, and writes the scan directory's ini file for it, saying
 * which other PHP's module it replaces there (switchedFrom).
 * @param {object} [options]
 * @param {string} [options.phpConfig] php-config's path; found on PATH when empty
 * @param {boolean} [options.force] rebuild a cached module
 * @param {NodeJS.ProcessEnv} [options.env]
 */
function buildPhpUsageModule({ phpConfig = "", force = false, env = process.env } = {}) {
  const childEnv = buildEnvironment(env);
  const config = phpConfig ? path.resolve(phpConfig) : findOnPath("php-config", env);
  if (!config) {
    throw new Error(`php-config was not found on PATH. ${DEVELOPMENT_PACKAGE_HINT}`);
  }
  // CC may carry its own words, as make reads it ("ccache gcc").
  const fromEnv = String(env.CC || "").trim().split(/\s+/u).filter(Boolean);
  const found = ["cc", "gcc", "clang"].find((name) => findOnPath(name, env));
  const compiler = fromEnv.length ? fromEnv : [found].filter(Boolean);
  if (!compiler.length) {
    throw new Error("A C compiler is needed on PATH. Install one (for example build-essential).");
  }
  const phpBinary = run(config, ["--php-binary"], { env: childEnv }).output.trim();
  const info = phpBinary ? run(phpBinary, ["-n", "-i"], { env: childEnv }) : null;
  // A module must match the binary's extension build, for example API20230831,NTS.
  const phpVersion = /^PHP Version => (\S+)$/mu.exec(info?.output || "")?.[1] || "";
  const build = /^PHP Extension Build => API([0-9]+),(NTS|TS)(,debug)?$/mu.exec(info?.output || "");
  if (!build) {
    throw new Error(`${config} names PHP binary "${phpBinary}", which did not report its extension build.`);
  }
  if (build[2] !== "NTS") {
    throw new Error(`PHP ${phpVersion} at ${phpBinary} is thread-safe (ZTS). The usage recorder supports non-thread-safe PHP only.`);
  }
  const phpApi = `${build[1]}-nts${build[3] ? "-debug" : ""}`;

  const cacheRoot = phpUsageModuleCache(env);
  const modulePath = phpUsageModulePath(phpApi, env);
  const cached = !force && fs.existsSync(modulePath);
  if (!cached) {
    writeFileAtomicSync(modulePath, compile({ phpConfig: config, compiler, cacheRoot, env: childEnv }), { durable: false });
  }
  const check = run(phpBinary, ["-n", "-d", `extension=${modulePath}`, "-m"], { env: childEnv });
  if (!check.ok || !check.output.split("\n").includes("vibe64_usage")) {
    throw new Error(`PHP ${phpVersion} did not load ${modulePath}:\n${check.output.trim()}`);
  }
  const scanDirectory = phpUsageScanDirectory(env);
  const switchedFrom = replacedModule(path.join(scanDirectory, PHP_USAGE_INI_NAME), modulePath);
  writeFileAtomicSync(path.join(scanDirectory, PHP_USAGE_INI_NAME), [
    "; Written by Vibe64. Loads the usage recorder into recorded processes only.",
    `extension="${modulePath}"`,
    ""
  ].join("\n"), { durable: false });
  return { cached, modulePath, phpApi, phpBinary, phpVersion, scanDirectory, switchedFrom };
}

const USAGE = [
  "Usage: node build.mjs [--php-config=<path> | --php-config <path>] [--force]",
  "",
  "  --php-config  the php-config of the PHP to build for (default: the one on PATH)",
  "  --force       rebuild even when a module for this PHP already exists",
  "  --help        show this help",
  ""
].join("\n");

// The command's arguments: an unknown one, or a --php-config without its path, is an error rather than ignored.
function parseArguments(argv) {
  const parsed = { force: false, phpConfig: "", help: false, error: "" };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--force") parsed.force = true;
    else if (argument === "--help" || argument === "-h") parsed.help = true;
    else if (argument.startsWith("--php-config=")) parsed.phpConfig = argument.slice("--php-config=".length);
    else if (argument === "--php-config") parsed.phpConfig = argv[++index] ?? "";
    else {
      parsed.error = `Unknown argument ${argument}.`;
      break;
    }
    if ((argument === "--php-config" || argument.startsWith("--php-config=")) && !parsed.phpConfig) {
      parsed.error = "--php-config needs the path of a php-config.";
      break;
    }
  }
  return parsed;
}

function main(argv) {
  const { force, phpConfig, help, error: usageError } = parseArguments(argv);
  if (usageError) {
    process.stderr.write(`${usageError}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (help) {
    process.stdout.write(USAGE);
    return;
  }
  try {
    const result = buildPhpUsageModule({ force, phpConfig });
    process.stdout.write([
      `PHP usage recorder ${result.cached ? "already built" : "built"} for PHP ${result.phpVersion} (${result.phpApi}).`,
      `Module: ${result.modulePath}`,
      `Recorded processes load it from: ${result.scanDirectory}`,
      ...(result.switchedFrom ? [`It replaces the recorder built for PHP API ${result.switchedFrom.phpApi}: this machine records one PHP `
        + "at a time, so recording that PHP again needs this build run with its php-config."] : []),
      ""
    ].join("\n"));
  } catch (error) {
    process.stderr.write(`PHP usage recorder was not built: ${error.message}\n`);
    process.exitCode = 1;
  }
}

// Run as a command, also through a symlinked package folder.
function runAsCommand() {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (runAsCommand()) {
  main(process.argv.slice(2));
}

export { buildPhpUsageModule, parseArguments };
