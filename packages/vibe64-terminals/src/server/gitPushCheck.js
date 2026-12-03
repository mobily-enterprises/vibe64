// The check a push of the AI's that carries the session's GitHub token passes: it may publish only commits whose
// author and committer are people the session's commits named (codexGitCommandIdentity.js), or commits the remote
// already has, or that the editor itself made or found there (its Save, its Update, the session's work from before
// this check). It runs as Git's pre-push hook (gitPushCheckHooks/pre-push, which the editor names with
// core.hooksPath on that push alone), so it sees exactly the commits Git is about to send, after Git has resolved
// every refspec, option and config, and before it sends them: nothing can change what is sent in between.
//
// What the remote has is what the remote itself lists (ls-remote, with the push's own credential), never this
// repository's remote-tracking refs, which its own commands write; a listed commit missing here is fetched, without
// a ref, so its history counts as the remote's too. Git lists the commits with no replacement object and no graft
// in effect, so neither can hide one, and reads all of them, however many.
//
// Node's own modules only: Git runs it on every such push.

import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PUSH_CHECK_SCRIPT = fileURLToPath(import.meta.url);
const PUSH_CHECK_HOOKS_DIR = path.join(path.dirname(PUSH_CHECK_SCRIPT), "gitPushCheckHooks");
const PUSH_IDENTITY_REFUSED_CODE = "vibe64_codex_git_command_push_identity_refused";
// What the editor gives the hook, in the push's environment.
const PUSH_CHECK_ENV = Object.freeze({
  known: "VIBE64_PUSH_CHECK_KNOWN",
  node: "VIBE64_PUSH_CHECK_NODE",
  people: "VIBE64_PUSH_CHECK_PEOPLE",
  script: "VIBE64_PUSH_CHECK_SCRIPT"
});
// A line Git writes on the hook's stdin: `<local ref> <local object> <remote ref> <remote object>`. The local ref is
// the source as the push named it, which may hold spaces (`:/fix this`); the rest never do.
const PUSH_LINE = /^(.+) ([0-9a-f]{40}|[0-9a-f]{64}) (\S+) ([0-9a-f]{40}|[0-9a-f]{64})$/u;
const NO_OBJECT = /^0+$/u;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SHOWN_STRANGERS = 5;

function normalized(value) {
  return String(value ?? "").trim();
}

function identityKey(person = {}) {
  return `${normalized(person.name)}\u0000${normalized(person.email).toLowerCase()}`;
}

function personText(person = {}) {
  return `${person.name} <${person.email}>`;
}

/**
 * Runs Git and gives its result; `onLine` takes each stdout line as it comes, instead of keeping them.
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, input?: string, onLine?: (line: string) => void }} [options]
 */
function runGit(args, { env = {}, input = "", onLine = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn("git", args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let pending = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (!onLine) {
        stdout += chunk;
        return;
      }
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) onLine(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.on("error", () => {});
    child.once("error", (error) => resolve({ code: 127, stderr: String(error?.message || error), stdout }));
    child.once("close", (code) => {
      if (onLine && pending) onLine(pending);
      resolve({ code: code ?? 1, stderr, stdout });
    });
    child.stdin.end(input);
  });
}

function refusal(message) {
  return { message: `${PUSH_IDENTITY_REFUSED_CODE}: ${message}`, ok: false };
}

function readPeople(value) {
  try {
    const parsed = JSON.parse(String(value || ""));
    if (Array.isArray(parsed)) {
      return parsed.filter((entry) => typeof entry?.name === "string" && typeof entry?.email === "string");
    }
  } catch {
    // Not given: the push stops below.
  }
  return null;
}

/** The commits the remote lists for its branches and tags, each with the ref that names it. */
function remoteObjects(stdout = "") {
  const objects = new Map();
  for (const line of String(stdout).split("\n")) {
    const [object, ref] = line.split("\t");
    if (OBJECT_ID.test(object || "") && ref) objects.set(object, ref.replace(/\^\{\}$/u, ""));
  }
  return objects;
}

/**
 * Whether the push Git is about to make may go ahead.
 * @param {object} request
 * @param {string[]} request.args the hook's arguments: the remote's name (or its location) and its location
 * @param {Record<string, string | undefined>} request.env the push's environment, with PUSH_CHECK_ENV's names
 * @param {string} request.updates what Git wrote on the hook's stdin
 * @param {typeof runGit} [request.git]
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
async function checkPush({ args = [], env = {}, git = runGit, updates = "" }) {
  const sent = [];
  const known = new Set(normalized(env[PUSH_CHECK_ENV.known]).split(/\s+/u).filter((object) => OBJECT_ID.test(object)));
  for (const line of String(updates).split("\n")) {
    if (!line) continue;
    const match = PUSH_LINE.exec(line);
    if (!match) return refusal(`Vibe64 could not read what this push would send (${JSON.stringify(line)}), so it pushed nothing.`);
    if (!NO_OBJECT.test(match[2])) sent.push(match[2]);
    if (!NO_OBJECT.test(match[4])) known.add(match[4]);
  }
  if (!sent.length) return { ok: true };
  const people = readPeople(env[PUSH_CHECK_ENV.people]);
  if (!people) return refusal("Vibe64 did not say who this session's commits may name, so the push sent nothing.");
  const remote = normalized(args[1]) || normalized(args[0]);
  const listed = await git(["ls-remote", "--heads", "--tags", remote]);
  if (listed.code !== 0) {
    return refusal(`Vibe64 could not list what the remote already has, so the push sent nothing: ${normalized(listed.stderr)}`);
  }
  const objects = remoteObjects(listed.stdout);
  for (const object of objects.keys()) known.add(object);
  const present = await git(["cat-file", "--batch-check"], { input: `${[...objects.keys()].join("\n")}\n` });
  const missing = [...new Set(String(present.stdout).split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => objects.get(line.slice(0, -" missing".length)))
    .filter(Boolean))];
  // A commit the remote has that this repository lacks still counts as the remote's once it is here; one that
  // cannot be fetched counts as nobody's, and its commits are checked.
  if (missing.length) await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", remote, ...missing]);

  const allowed = new Set(people.map(identityKey));
  const strangers = [];
  let strangerCount = 0;
  const listedCommits = await git([
    "log", "--no-show-signature", "--ignore-missing", "--stdin", "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce"
  ], {
    // No replacement object and no graft file: Git lists the commits it really sends.
    env: { GIT_GRAFT_FILE: path.join(PUSH_CHECK_HOOKS_DIR, "no-grafts"), GIT_NO_REPLACE_OBJECTS: "1" },
    input: `${[...sent, ...[...known].map((object) => `^${object}`)].join("\n")}\n`,
    onLine(line) {
      if (!line) return;
      const [commit, authorName, authorEmail, committerName, committerEmail] = line.split("\u001f");
      const author = { email: authorEmail ?? "", name: authorName ?? "" };
      const committer = { email: committerEmail ?? "", name: committerName ?? "" };
      if (allowed.has(identityKey(author)) && allowed.has(identityKey(committer))) return;
      strangerCount += 1;
      if (strangers.length < SHOWN_STRANGERS) strangers.push({ author, commit, committer });
    }
  });
  if (listedCommits.code !== 0) {
    return refusal(`Vibe64 could not list the commits this push would send, so it sent nothing: ${normalized(listedCommits.stderr)}`);
  }
  if (!strangerCount) return { ok: true };
  const shown = strangers.map((entry) => `${entry.commit.slice(0, 12)} by ${personText(entry.author)}, ` +
    `committed by ${personText(entry.committer)}`);
  const more = strangerCount > shown.length ? ` and ${strangerCount - shown.length} more` : "";
  const named = people.length ? people.map(personText).join(", ") : "nobody yet";
  return refusal(
    `This push would publish ${strangerCount === 1 ? "a commit" : `${strangerCount} commits`} whose author or ` +
      `committer is not a person who spoke in this session: ${shown.join("; ")}${more}. The AI's commits here name the ` +
      `person who last spoke (this session has named ${named}). Rewrite them under that name and push again: for the ` +
      "last commit, git commit --amend --no-edit --reset-author; for several, git rebase --exec " +
      "'git commit --amend --no-edit --reset-author' <the commit before them>."
  );
}

async function readStdin() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main() {
  const result = await checkPush({ args: process.argv.slice(2), env: process.env, updates: await readStdin() });
  if (!result.ok) process.stderr.write(`${result.message}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === PUSH_CHECK_SCRIPT) {
  await main();
}

export {
  checkPush,
  identityKey,
  personText,
  PUSH_CHECK_ENV,
  PUSH_CHECK_HOOKS_DIR,
  PUSH_CHECK_SCRIPT,
  PUSH_IDENTITY_REFUSED_CODE
};
