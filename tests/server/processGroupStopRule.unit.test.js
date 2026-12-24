import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A test stops a process group it started through one helper, stopProcessGroup (tests/fixtures/processGroupMembers.js):
// SIGTERM to the group, then SIGKILL to what of it still runs after the grace time, the leader exited or not. Stops
// written in place once timed their SIGKILL from SIGTERM and dropped it (clearTimeout, or a timer left unref'd) as soon
// as the leader exited, so a member that ignored SIGTERM outlived the test. This reads every test file and refuses a
// timed group SIGKILL anywhere else, so a new stop written that way fails here.
const TESTS_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIPPED_FOLDERS = new Set(["node_modules", "test-results"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts)$/u;
const SET_TIMEOUT = /(?<![\w.$])setTimeout\(/gu;
// A SIGKILL to a whole group: `process.kill(-pid, "SIGKILL")`, or a helper that signals its group (`signalGroup("SIGKILL")`).
const GROUP_SIGKILL = /(?:\bkill\(\s*-[^;]*?|\b\w*[Gg]roup\w*\(\s*)["'`]SIGKILL["'`]/u;
const ALLOWED = Object.freeze({
  "fixtures/processGroupMembers.js": "the helper itself",
  "server/testFileStops.unit.test.js": "a give-up kill of a run's whole group with no SIGTERM before it, which a clean exit of the run clears: no stop's grace time to drop"
});

/**
 * The text of the call that opens at `open` (the index of its "("), to its closing ")": strings, template text and
 * comments do not count their brackets.
 * @param {string} source
 * @param {number} open
 */
function callText(source, open) {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "/" && source[index + 1] === "/") index = source.indexOf("\n", index) === -1 ? source.length : source.indexOf("\n", index);
    else if (char === "/" && source[index + 1] === "*") index = source.indexOf("*/", index + 2) === -1 ? source.length : source.indexOf("*/", index + 2) + 1;
    else if (char === "\"" || char === "'" || char === "`") {
      for (index += 1; index < source.length && source[index] !== char; index += 1) if (source[index] === "\\") index += 1;
    } else if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return source.slice(open, index + 1);
  }
  return source.slice(open);
}

/**
 * The lines of a file's source where a timer's callback kills a process group with SIGKILL, however the call is laid out
 * over lines.
 * @param {string} source
 * @returns {number[]}
 */
function timedGroupKills(source) {
  const lines = [];
  for (const match of source.matchAll(SET_TIMEOUT)) {
    const call = callText(source, match.index + match[0].length - 1);
    if (GROUP_SIGKILL.test(call)) lines.push(source.slice(0, match.index).split("\n").length);
  }
  return lines;
}

async function testFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await testFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("only stopProcessGroup times a SIGKILL to a test's process group", async () => {
  const self = path.relative(TESTS_ROOT, fileURLToPath(import.meta.url)).split(path.sep).join("/");
  const found = [];
  for (const file of await testFiles(TESTS_ROOT)) {
    const relative = path.relative(TESTS_ROOT, file).split(path.sep).join("/");
    if (relative === self || ALLOWED[relative]) continue;
    const source = await readFile(file, "utf8");
    const lines = source.split("\n");
    for (const line of timedGroupKills(source)) found.push(`tests/${relative}:${line}: ${lines[line - 1].trim()}`);
  }
  assert.deepEqual(found, [], "stop a process group with stopProcessGroup (tests/fixtures/processGroupMembers.js)");
});

test("the rule finds a timed group SIGKILL however it is laid out, and none that is not one", () => {
  const stops = {
    "one line": 'setTimeout(() => process.kill(-child.pid, "SIGKILL"), 500);',
    "over lines": 'const timer = setTimeout(() => {\n  try {\n    process.kill(-child.pid, "SIGKILL");\n  } catch {}\n}, 500);',
    "through a group helper": 'setTimeout(() => signalGroup("SIGKILL"), grace);',
    "with a template and a comment before it": 'setTimeout(() => {\n  // ) ( not brackets\n  log(`(${pid})`);\n  process.kill(-pid, \'SIGKILL\');\n}, 5);'
  };
  for (const [name, source] of Object.entries(stops)) assert.deepEqual(timedGroupKills(`// first line\n${source}`), [2], name);
  const fine = {
    "a kill right away": 'try { process.kill(-child.pid, "SIGKILL"); } catch {}\nsetTimeout(() => done(), 5);',
    "a timer of something else": 'setTimeout(() => resolve(), 5);\nt.after(() => { process.kill(-pid, "SIGKILL"); });',
    "a timed kill of one process": 'setTimeout(() => process.kill(child.pid, "SIGKILL"), 5);',
    "a timed SIGTERM to a group": 'setTimeout(() => process.kill(-child.pid, "SIGTERM"), 5);'
  };
  for (const [name, source] of Object.entries(fine)) assert.deepEqual(timedGroupKills(source), [], name);
});
