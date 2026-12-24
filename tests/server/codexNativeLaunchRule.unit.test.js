import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A native test that wrote its own `codex app-server` arguments once dropped one of the features that call out
// (features.remote_plugin) from one of its three launches. Every native app-server a test starts takes its arguments
// from codexAppServerArguments (tests/fixtures/codexNativeNetwork.js), which holds them once. This reads every test
// and fixture file and refuses an app-server launch written anywhere else.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const OWNER = "tests/fixtures/codexNativeNetwork.js";
const ALLOWED = new Map([
  // Its runners are fakes that record the product's own launch arguments, which it compares; it starts no Codex.
  ["tests/server/codexAppServerProvider.unit.test.js", "asserts the product's launch arguments with fake runners"],
  // This rule's own samples of the launches it refuses, which it only reads as text.
  ["tests/server/codexNativeLaunchRule.unit.test.js", "holds the launch shapes it refuses as samples"]
]);
const SOURCE_FILE = /\.(?:c?js|mjs)$/u;
// A launch is "app-server" as a whole string, an argument wherever it stands (last, alone or followed by others), or
// the command word of a command string ("codex app-server", "${codex} app-server") followed by an option or the
// string's end. A mention launches nothing: prose ("Codex app-server turn failed."), a socket file ("app-server.sock"),
// an event or folder name ("codex-app-server-turn-idle"), or a comment line, which this skips.
const APP_SERVER_LAUNCH = /["'`]app-server["'`]|(?:\bcodex\s+|\}\s+|["'`])app-server(?=\s+-|["'`])/u;
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/u;

// Lines of a file that hold "app-server" as data, not a launch, each with its reason.
const NOT_LAUNCHES = new Map([
  ["tests/server/claudeStreamJson.unit.test.js", [
    { reason: "a session's recorded transport kind, which starts nothing", text: 'agent_transport_kind: "app-server"' }
  ]]
]);

// The line numbers of a file's text that launch a Codex app-server, but for the lines its `notLaunches` name.
function appServerLaunchLines(text, notLaunches = []) {
  const lines = [];
  text.split("\n").forEach((line, index) => {
    if (COMMENT_LINE.test(line) || notLaunches.some((known) => line.includes(known.text))) return;
    if (APP_SERVER_LAUNCH.test(line)) lines.push(index + 1);
  });
  return lines;
}

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

test("native tests start a Codex app-server only with the shared arguments that turn off what calls out", async () => {
  const found = [];
  for (const folder of ["tests/server", "tests/fixtures"]) {
    for (const file of await sourceFiles(path.join(REPO_ROOT, folder))) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      if (relative === OWNER || ALLOWED.has(relative)) continue;
      for (const line of appServerLaunchLines(await readFile(file, "utf8"), NOT_LAUNCHES.get(relative))) {
        found.push(`${relative}:${line}`);
      }
    }
  }
  assert.deepEqual(found, [], "start a native app-server with codexAppServerArguments from tests/fixtures/codexNativeNetwork.js");
});

// Review, 23 Dec 2026: the rule caught only "app-server" followed by a comma, so a bare `["app-server"]` launch, with none
// of the shared arguments, and a launch written as a command string both passed it.
test("the launch rule finds an app-server launch however it is written, and no mention that launches nothing", () => {
  const launches = [
    'spawn(codex, ["app-server"]);',
    "spawn(codex, ['app-server', '--listen', socket]);",
    "spawn(codex, [\n  \"app-server\" ,\n]);",
    'execFileSync("sh", ["-c", "codex app-server --listen unix:///tmp/app.sock"]);',
    "exec(`${codex} app-server --listen ${socket}`);",
    'const command = "codex app-server";'
  ];
  for (const sample of launches) assert.notDeepEqual(appServerLaunchLines(sample), [], sample);
  const mentions = [
    'const message = "Codex app-server turn failed.";',
    'const socketPath = path.join(root, "app-server.sock");',
    'publish("codex-app-server-turn-idle");',
    'assert.match(error.message, /managed Codex app-server/u);',
    "// A test once started `codex app-server --listen` with its own arguments.",
    " * Codex app-server's children can outlast its own prompt exit."
  ];
  for (const sample of mentions) assert.deepEqual(appServerLaunchLines(sample), [], sample);
});
