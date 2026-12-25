import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { EDITOR_GIT_PURPOSES } from "../../packages/vibe64-execution/src/server/env/gitEnv.js";

// The editor's own Git runs no program a repository's files name (editorGitProgramsOff.unit.test.js) only under an
// editor purpose (gitEnv.js's EDITOR_GIT_PURPOSES: source, github): that purpose switches the programs off and has the
// gateway refuse a config naming one no environment can. Git the editor ran on a session's tree under another purpose
// (the Preview's restart check, purpose preview; session status's connected copy reads, none) started the fsmonitor
// the session planted, as the editor. This reads every package's source and refuses a request that starts Git
// (`command: "git"`) under any other purpose, outside the named exceptions below, each at the count it holds, and a
// connected adapter step handed the gateway's own runner, whose requests name no purpose.
const PACKAGES_ROOT = fileURLToPath(new URL("../../packages", import.meta.url));
const SKIPPED_FOLDERS = new Set(["dist", "node_modules", "tests"]);
const SOURCE_FILE = /\.(?:c?js|mjs)$/u;

const CALLER_RUNNER = "a connected adapter's request to the runner its caller hands it (workspace setup's connectedCommand, "
  + "Save's connected execution, session status's connectedStatusGit), which names purpose source";

/** Each file allowed Git under no editor purpose: how many such requests it holds, and why. */
const EXCEPTIONS = Object.freeze({
  "studio-health/src/server/service.js": { count: 2, reason: "`git --version` and `git var` in the studio's own root" },
  "vibe64-core/src/server/studioProjectRecords.js": {
    count: 1, reason: "a local project's rev-parse, symbolic-ref and remote reads, which start no program a repository names"
  },
  "vibe64-execution/src/server/env/gitRepositoryConfigCheck.js": {
    count: 1, reason: "the check's own config read, with editorGitProgramsOffEnv's environment"
  },
  "vibe64-project/src/server/connectedAdapters/derivedFiles.js": { count: 1, reason: CALLER_RUNNER },
  "vibe64-project/src/server/connectedAdapters/gomod.js": { count: 2, reason: CALLER_RUNNER },
  "vibe64-project/src/server/connectedAdapters/gradle.js": { count: 1, reason: CALLER_RUNNER },
  "vibe64-project/src/server/connectedAdapters/maven.js": { count: 2, reason: CALLER_RUNNER },
  "vibe64-project/src/server/connectedAdapters/npm.js": { count: 2, reason: CALLER_RUNNER },
  "vibe64-project/src/server/connectedAdapters/nuget.js": { count: 1, reason: CALLER_RUNNER },
  "vibe64-project/src/server/connectedAdapters/publishedSource.js": { count: 1, reason: CALLER_RUNNER },
  "vibe64-terminals/src/server/codexGitCommand.js": {
    count: 2, reason: "the AI's own Git (purpose codex), which runs the session's hooks with what its commands hold, and an "
      + "actor lookup that starts nothing"
  },
  "vibe64-terminals/src/server/codexGitCommandOperations.js": {
    count: 1, reason: "the person's Git identity read in their own credential home, as them (purpose account)"
  }
});

const COMMENTS = /^\s*\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu;
const GIT_REQUEST = /\bcommand:\s*(["'`])git\1/gu;
const PURPOSE = /\bpurpose:\s*(["'`])([\w-]+)\1/u;
const ADAPTER_STEP_WITH_GATEWAY = /\b(?:inspectConnectedAdapters|syncConnectedRepositories|bumpConnectedDependencies|runConnectedAdapterStep)\(\{[^)]*\brunCommand:\s*runVibe64Command\b/gu;

/** The object literal around `index`: from its own opening brace to its closing one. */
function enclosingObject(text, index) {
  let start = index;
  for (let depth = 0; start > 0;) {
    const character = text[--start];
    if (")]}".includes(character)) depth += 1;
    else if ("([{".includes(character) && depth-- === 0) break;
  }
  let end = index;
  for (let depth = 0; end < text.length; end += 1) {
    const character = text[end];
    if ("([{".includes(character)) depth += 1;
    else if (")]}".includes(character) && depth-- === 0) break;
  }
  return text.slice(start, end + 1);
}

/** Each Git request in `source` whose purpose is not an editor one, and each adapter step given the gateway's runner. */
function gitOutsideEditorPurposes(source) {
  const text = source.replace(COMMENTS, "");
  const found = [];
  for (const match of text.matchAll(GIT_REQUEST)) {
    const purpose = PURPOSE.exec(enclosingObject(text, match.index))?.[2] || "";
    if (!EDITOR_GIT_PURPOSES.has(purpose)) found.push(`git under ${purpose || "no purpose"}`);
  }
  for (const match of text.matchAll(ADAPTER_STEP_WITH_GATEWAY)) found.push(match[0].replace(/\s+/gu, " ").slice(0, 80));
  return found;
}

test("the Git purpose rule sees Git under another purpose or none, and passes the editor's own", () => {
  const caught = [
    "await runVibe64Command({ actor: \"daemon\", command: \"git\", args, cwd: root, purpose: \"preview\" });",
    "runCommand({\n  command: 'git',\n  args: [\"diff\"],\n  cwd\n});",
    "await project.inspectConnectedAdapters({ session, runCommand: runVibe64Command })"
  ];
  for (const text of caught) assert.notDeepEqual(gitOutsideEditorPurposes(text), [], text);
  const passed = [
    "await runVibe64Command({ actor: \"daemon\", command: \"git\", args, cwd: root, purpose: \"source\" });",
    "runCommand({ purpose: \"github\", env: { A: \"1\" }, command: \"git\", args: [\"push\"] });",
    "// runCommand({ command: \"git\", args });",
    "await project.inspectConnectedAdapters({ session, runCommand: connectedStatusGit })",
    "await runVibe64Command({ command: \"npm\", args, purpose: \"preview\" });"
  ];
  for (const text of passed) assert.deepEqual(gitOutsideEditorPurposes(text), [], text);
});

async function sourceFiles(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const at = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(at));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(at);
  }
  return files;
}

test("the editor starts Git on a repository only under an editor purpose", async () => {
  const offenders = [];
  const counted = {};
  for (const file of await sourceFiles(PACKAGES_ROOT)) {
    const relative = path.relative(PACKAGES_ROOT, file).split(path.sep).join("/");
    const found = gitOutsideEditorPurposes(await readFile(file, "utf8"));
    if (!found.length) continue;
    if (EXCEPTIONS[relative]) counted[relative] = found.length;
    else for (const request of found) offenders.push(`${relative}: ${request}`);
  }
  assert.deepEqual(offenders, [], "start the editor's Git with purpose source (or github), as gitEnv.js's EDITOR_GIT_PURPOSES says");
  // An exception holds exactly its count: a new request in its file is judged again, and a gone one leaves the list.
  assert.deepEqual(counted, Object.fromEntries(Object.entries(EXCEPTIONS).map(([file, { count }]) => [file, count])));
});
