import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// What a process has read and written is counted in one place, processIo (tests/server/processIo.js): only Linux
// counts it (/proc/self/io), so elsewhere (macOS, where public runs in local mode) every test that measures it skips,
// saying so. Each bounds test once read /proc/self/io on its own and failed on macOS with ENOENT. This reads every
// source and test file and refuses /proc/self/io anywhere else, and a test file that measures through processIo
// without skipping its measuring tests where nothing is counted.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOURCE_FOLDERS = Object.freeze(["bin", "packages", "server", "src", "tests", "tooling"]);
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules"]);
const SOURCE_FILE = /\.(?:c?js|mjs|ts|vue)$/u;
const Q = "[\"'`]";
// A read names the file as a string; comments, this one included, name it without quotes.
const PROC_SELF_IO = new RegExp(`${Q}/proc/self/io${Q}`, "u");
const RULE = "tests/server/processIo.js";
const MEASURES = /import\s*\{([^}]*)\}\s*from\s*"\.\/processIo\.js"/u;
const TEST_CALL = /(?<![\w.$])test\(/u;
const DECLARES = /^(?:export\s+)?(?:async\s+)?(?:function\s*\*?|const|let)\s*([\w$]+)/u;
// A piece of a file starts at each line at the left margin that is not a closing bracket, and at each test.
const PIECE_START = /^[^\s})\]]/u;

/**
 * The lines of the tests in a test file's source that measure through processIo, directly or through the file's own
 * functions that do, without taking IO_COUNTED. A test runs from its `test(` to the next test or the next line at the
 * left margin.
 * @param {string} source
 * @returns {number[]}
 */
function unskippedMeasuringTests(source) {
  const imported = (MEASURES.exec(source)?.[1] ?? "").split(",").map((name) => name.trim().split(/\s+as\s+/u).at(-1))
    .filter((name) => name && name !== "IO_COUNTED");
  if (imported.length === 0) return [];
  const pieces = [];
  source.split("\n").forEach((line, index) => {
    if (pieces.length === 0 || PIECE_START.test(line) || TEST_CALL.test(line)) pieces.push({ line: index + 1, text: "" });
    pieces.at(-1).text += `${line}\n`;
  });
  const calls = (text, names) => [...names].some((name) => new RegExp(`(?<![\\w.$])${name.replace(/\$/gu, "\\$")}\\(`, "u").test(text));
  const measuring = new Set(imported);
  for (let grew = true; grew;) {
    grew = false;
    for (const { text } of pieces) {
      const name = DECLARES.exec(text)?.[1];
      if (name && !measuring.has(name) && calls(text, measuring)) {
        measuring.add(name);
        grew = true;
      }
    }
  }
  return pieces.filter(({ text }) => TEST_CALL.test(text.split("\n")[0]) && calls(text, measuring) && !text.includes("IO_COUNTED"))
    .map(({ line }) => line);
}

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("only processIo reads /proc/self/io, and every test file measuring through it skips where nothing is counted", async () => {
  const readers = [];
  const unskipped = [];
  for (const folder of SOURCE_FOLDERS) {
    for (const file of await sourceFiles(path.join(REPO_ROOT, folder))) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      const source = await readFile(file, "utf8");
      if (PROC_SELF_IO.test(source)) readers.push(relative);
      for (const line of unskippedMeasuringTests(source)) unskipped.push(`${relative}:${line}`);
    }
  }
  assert.deepEqual(readers.filter((file) => file !== RULE), [], "every other reader asks processIo");
  assert.ok(readers.includes(RULE), "the scan finds the rule's own read");
  assert.deepEqual(unskipped, [], "each measuring test takes IO_COUNTED, so it skips, saying so, where nothing is counted");
});

// 23 Dec 2026 review: the rule once asked only that a measuring file name IO_COUNTED somewhere, its import included, so
// a second measuring test in that file without it passed, and failed on macOS. Each measuring test takes it.
test("a measuring test without IO_COUNTED is refused even when the file's other tests take it", () => {
  const source = [
    "import test from \"node:test\";",
    "import { IO_COUNTED, bytesRead, processIo } from \"./processIo.js\";",
    "",
    "function measured(work) {",
    "  const before = processIo().rchar;",
    "  work();",
    "  return processIo().rchar - before;",
    "}",
    "",
    "test(\"skips where nothing is counted\", IO_COUNTED, () => {",
    "  bytesRead();",
    "});",
    "",
    "test(\"measures without skipping\", () => {",
    "  bytesRead();",
    "});",
    "",
    "test(\"measures through a helper without skipping\", async () => {",
    "  measured(() => {});",
    "});",
    "",
    "test(\"measures nothing\", () => {",
    "  t.test(\"a subtest\", () => {});",
    "});",
    "",
    "for (const size of [1, 2]) {",
    "  test(`measures ${size} with the option among others`, { ...IO_COUNTED, timeout: 5000 }, () => {",
    "    measured(() => {});",
    "  });",
    "  test(`measures ${size} in a loop without skipping`, () => {",
    "    bytesRead();",
    "  });",
    "}",
    ""
  ].join("\n");
  assert.deepEqual(unskippedMeasuringTests(source), [14, 18, 30]);
  assert.deepEqual(unskippedMeasuringTests(source.replace("import { IO_COUNTED, bytesRead, processIo } from \"./processIo.js\";", "")), [],
    "a file that does not import processIo measures nothing through it");
});

// A bounds test once compared process.resourceUsage().maxRSS, the process's lifetime peak, after a small and a large
// run: an earlier test in the same file had already raised it, so growth below that peak passed unseen. The memory a
// piece of work takes is measured by processIo's rssGrowthDuring, which resets the peak first.
const LIFETIME_PEAK = /resourceUsage\(\)\.maxRSS/u;

test("no test bounds memory by the process's lifetime peak", async () => {
  const readers = [];
  for (const file of await sourceFiles(path.join(REPO_ROOT, "tests"))) {
    if (LIFETIME_PEAK.test(await readFile(file, "utf8"))) readers.push(path.relative(REPO_ROOT, file).split(path.sep).join("/"));
  }
  assert.deepEqual(readers.filter((file) => file !== "tests/server/processIoRule.unit.test.js"), [],
    "measure the work's own growth with rssGrowthDuring (tests/server/processIo.js)");
});
