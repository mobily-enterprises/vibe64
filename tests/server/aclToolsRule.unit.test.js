import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { linuxAclToolsPresent } from "./linuxAclTestHelpers.js";

// Managed source permissions are a startup contract (docs/managed-session-filesystem-contract.md), and a missing tool
// is a defect to fix, never a reason to pass. Two tests of that contract (the renewal draft's atomic replacement and
// the practice space's folders) skipped themselves on Linux when getfacl or setfacl was missing, and the secrets
// folder test only wrote a diagnostic, so a host without the acl package passed them without their proof. Every test
// that runs an ACL tool now asks linuxAclToolsPresent first, which throws on such a host, naming the tool; this reads
// every test file and refuses one that runs getfacl or setfacl without it.
const TESTS_ROOT = fileURLToPath(new URL("..", import.meta.url));
const OWNER = "server/linuxAclTestHelpers.js";
const SELF = "server/aclToolsRule.unit.test.js";
// A tool named as a command inside any string literal of one line: the whole literal (`"getfacl"`), or the command word of
// a command line (`getfacl -R ${dir}`, `sh -c "setfacl -m ..."`), which an option, a path or a variable follows. A message
// that only names the tool ("setfacl was cut off") runs nothing.
const ACL_COMMAND = /(["'`])(?:(?!\1)[^\n])*?(?<![\w-])(?:get|set)facl(?![\w-])(?=\s+[-$/.~"'`]|\s*\1)/u;
// Comments, which name the tools in prose: whole-line `//` comments and `/* */` blocks.
const COMMENTS = /^[ \t]*\/\/.*$|\/\*[\s\S]*?\*\//gmu;
// The helper is imported, from whichever folder the test is in, and called: importing only ACL_TOOLS asks nothing.
const IMPORTS_OWNER = /from\s+["'](?:\.{1,2}\/)+(?:[\w.-]+\/)*linuxAclTestHelpers\.js["']/u;
const CALLS_OWNER = /\blinuxAclToolsPresent\s*\(/u;

// True when a test file's text runs getfacl or setfacl without asking linuxAclToolsPresent first.
function runsAclToolUnasked(text = "") {
  return ACL_COMMAND.test(text.replace(COMMENTS, "")) && !(IMPORTS_OWNER.test(text) && CALLS_OWNER.test(text));
}

async function testFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") files.push(...await testFiles(entryPath));
    if (entry.isFile() && /\.(?:c?js|mjs)$/u.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("linuxAclToolsPresent is false off Linux, true with both tools, and throws naming a missing tool on Linux", async () => {
  const calls = [];
  const run = async (command, args) => { calls.push([command, ...args]); };
  assert.equal(await linuxAclToolsPresent({ platform: "darwin", run }), false);
  assert.deepEqual(calls, [], "no tool is looked for where Linux ACLs do not apply");
  assert.equal(await linuxAclToolsPresent({ platform: "linux", run }), true);
  assert.deepEqual(calls, [["getfacl", "--version"], ["setfacl", "--version"]]);
  const missing = (tool) => async (command) => {
    if (command === tool) throw Object.assign(new Error(`spawn ${tool} ENOENT`), { code: "ENOENT" });
  };
  for (const tool of ["getfacl", "setfacl"]) {
    await assert.rejects(linuxAclToolsPresent({ platform: "linux", run: missing(tool) }),
      new RegExp(`^Error: This Linux test host lacks ${tool} \\(the acl package\\).*\\(ENOENT\\)\\.$`, "u"));
  }
});

test("every test that runs getfacl or setfacl asks linuxAclToolsPresent first, so a host without them fails", async () => {
  const found = [];
  for (const file of await testFiles(TESTS_ROOT)) {
    const relative = path.relative(TESTS_ROOT, file).split(path.sep).join("/");
    if (relative === OWNER || relative === SELF) continue;
    if (runsAclToolUnasked(await readFile(file, "utf8"))) found.push(`tests/${relative}`);
  }
  assert.deepEqual(found, [], "a test that runs an ACL tool asks linuxAclToolsPresent (tests/server/linuxAclTestHelpers.js) " +
    "first: on a Linux host without the acl package it must fail naming the tool, never skip or pass without its proof");
});

test("the rule refuses a file that only imports from the helper, and accepts the call from any folder", () => {
  assert.equal(runsAclToolUnasked('import { ACL_TOOLS } from "./linuxAclTestHelpers.js";\nawait run("setfacl", ["-m", "u:kim:rwx", folder]);'),
    true, "importing ACL_TOOLS alone asks nothing");
  assert.equal(runsAclToolUnasked('import { linuxAclToolsPresent } from "./linuxAclTestHelpers.js";\nawait run("getfacl", [folder]);'),
    true, "importing linuxAclToolsPresent without calling it asks nothing");
  assert.equal(runsAclToolUnasked('import { linuxAclToolsPresent } from "../server/linuxAclTestHelpers.js";\n' +
    'if (await linuxAclToolsPresent()) await run("getfacl", [folder]);'), false, "a test in another folder asks the same helper");
  assert.equal(runsAclToolUnasked('if (await linuxAclToolsPresent()) await run("getfacl", [folder]);'), true,
    "a linuxAclToolsPresent of the file's own is not the helper");
  assert.equal(runsAclToolUnasked('await run("ls", [folder]);'), false, "a file that runs no ACL tool is not the rule's");
});

test("the rule finds a tool named inside a longer command string, and not a message or a comment that only names it", () => {
  assert.equal(runsAclToolUnasked("execSync(`getfacl -R ${dir}`);"), true, "a command line in a template literal");
  assert.equal(runsAclToolUnasked('await run("sh", ["-c", "cd x && setfacl -m u:kim:rwx y"]);'), true, "a command line run through a shell");
  assert.equal(runsAclToolUnasked("await run('sudo setfacl -b /srv');"), true, "a tool after a word of the command line");
  assert.equal(runsAclToolUnasked('throw new Error("setfacl was cut off");'), false, "a message names the tool and runs nothing");
  assert.equal(runsAclToolUnasked("// Run getfacl -R on it, and 'setfacl -m' too.\nawait run(\"ls\", [folder]);"), false, "a comment");
  assert.equal(runsAclToolUnasked("/* the `setfacl` tool\n   getfacl */\nawait run(\"ls\", [folder]);"), false, "a block comment");
});
