import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// node:test's t.skip() only marks a test skipped: "Calling skip() does not terminate execution of the test function".
// Two Linux-only cases once called t.skip("needs /proc") off Linux and went on to read /proc anyway, so a test reported
// as skipped still ran and threw. This reads every server test file and refuses a context's skip() that the test does
// not leave at once: `return t.skip(...)`, or a `return` right after the call.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TEST_FOLDER = path.join(REPO_ROOT, "tests", "server");
const SKIPPED_FOLDERS = new Set(["fixtures", "node_modules"]);
const SOURCE_FILE = /\.(?:c?js|mjs)$/u;
// test.skip(), it.skip(), describe.skip() and suite.skip() declare a skipped test; they run no body.
const CONTEXT_SKIP = /(?<![\w$.])(?!(?:test|it|describe|suite)\.)[A-Za-z_$][\w$]*\.skip\(/gu;

async function sourceFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

// Where the call opened at lines[line][column] closes: its line and the text after it.
function callEnd(lines, line, column) {
  let depth = 1;
  for (let index = line; index < lines.length; index += 1) {
    const text = lines[index];
    for (let at = index === line ? column : 0; at < text.length; at += 1) {
      if (text[at] === "(") depth += 1;
      if (text[at] === ")") depth -= 1;
      if (depth === 0) return { line: index, rest: text.slice(at + 1) };
    }
  }
  return { line: lines.length, rest: "" };
}

function skipsThatContinue(lines) {
  const found = [];
  lines.forEach((text, line) => {
    if (/^\s*(?:\/\/|\*)/u.test(text)) return;
    for (const match of text.matchAll(CONTEXT_SKIP)) {
      if (/\breturn\s*$/u.test(text.slice(0, match.index))) continue;
      const end = callEnd(lines, line, match.index + match[0].length);
      if (/\breturn\b/u.test(end.rest)) continue;
      const next = lines.slice(end.line + 1).find((candidate) => candidate.trim());
      if (/^\s*return\b/u.test(next || "")) continue;
      found.push({ line: line + 1, text: text.trim() });
    }
  });
  return found;
}

test("the rule finds a skip() the test goes on past, and accepts one it returns from", () => {
  assert.deepEqual(skipsThatContinue([
    "  if (platform === \"linux\") t.skip(\"needs /proc\");",
    "  await readProc();"
  ]), [{ line: 1, text: "if (platform === \"linux\") t.skip(\"needs /proc\");" }]);
  assert.deepEqual(skipsThatContinue([
    "  if (platform === \"linux\") return t.skip(\"needs /proc\");",
    "  if (!tool) {",
    "    t.skip(`missing (${(probe.stderr || \"\").trim()}); ` +",
    "      \"a test host runs it\");",
    "    return;",
    "  }",
    "  if (!other) { context.skip(\"no other\"); return; }",
    "test.skip(\"declared skipped\", () => {});"
  ]), []);
});

test("every server test leaves its body when it calls skip()", async () => {
  const self = fileURLToPath(import.meta.url);
  const continuing = [];
  for (const file of await sourceFiles(TEST_FOLDER)) {
    if (file === self) continue;
    const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
    for (const found of skipsThatContinue((await readFile(file, "utf8")).split("\n"))) {
      continuing.push(`${relative}:${found.line}: ${found.text}`);
    }
  }
  assert.deepEqual(continuing, [], "write `return t.skip(...)`, or return right after the call");
});
