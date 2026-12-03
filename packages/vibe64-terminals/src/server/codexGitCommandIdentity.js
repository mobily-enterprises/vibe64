// Who the AI's commits name, and which commits a push of the AI's may publish.
//
// The AI's commits in the source and its connected copies name the person who last spoke in the session: the
// session's recorded Git actor, as Save names them (commitAuthorOptions reads their own Git name and email where each
// person has their own account), resolved by the gateway as one of that person's commands would be. Real Git in the
// session takes it at command scope (codexGitCommandLocal.js), and every identity handed out is remembered in the
// session's metadata. The session runs as the editor's own account, so nothing stops it naming someone else: a push
// that carries the session's GitHub token refuses commits whose author or committer is not one of those people.

import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { normalizeText } from "@local/vibe64-execution/server/normalize";
import { resolveGithubHomeForStoredActor } from "@local/vibe64-execution/server";
import { commandFailure } from "./commandFailure.js";
import { commitAuthorOptions, gatewayGitIdentityUserKey } from "./codexGitCommandOperations.js";

// One answer serves the session's commands this long, as the gateway's own Git config read does: a name saved in
// Account reaches the AI's next commits within it.
const SESSION_GIT_IDENTITY_TTL_MS = 30_000;
const SESSION_GIT_IDENTITIES_METADATA_NAME = "session_git_identities";
// The most people one session remembers; the oldest go first.
const SESSION_GIT_IDENTITIES_MAX = 100;
// The most commits one push is checked for.
const PUSH_CHECK_MAX_COMMITS = 10_000;
const PUSH_IDENTITY_REFUSED_CODE = "vibe64_codex_git_command_push_identity_refused";

/** `Name <email> 1700000000 +0000` as Git prints an identity. */
function parseGitIdent(value = "") {
  const match = /^(.*?) <([^<>]*)> \d+ [+-]\d{4}$/u.exec(String(value).trim());
  return match ? { email: match[2], name: match[1] } : null;
}

function identityKey(person = {}) {
  return `${normalizeText(person.name)}\u0000${normalizeText(person.email).toLowerCase()}`;
}

function personText(person = {}) {
  return `${person.name} <${person.email}>`;
}

function rememberedPeople(value = "") {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed)
      ? parsed.filter((entry) => entry && typeof entry.name === "string" && typeof entry.email === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * @param {object} dependencies
 * @param {Map<string, object>} dependencies.answeredAuthors each person's last answered Git identity read (commitAuthorOptions)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now]
 * @param {import("@local/vibe64-project/server/types").ProjectService} dependencies.project
 */
function createSessionGitIdentities({ answeredAuthors, env, logger, now = Date.now, project }) {
  const answers = new Map();
  const remembered = new Set();

  /**
   * The options a command of the session's person takes: Save's (commitAuthorOptions), or none where Vibe64 runs as
   * the person or the session records nobody. A read that fails leaves none, which names the person's stand-in.
   */
  async function personOptions({ actor, runCommand, session }) {
    if (actor.githubRequired === false || !actor.actorUserKey) return {};
    let toolHome;
    try {
      toolHome = await resolveGithubHomeForStoredActor({ accountMode: actor.actorScope, env, ownerUserKey: actor.actorUserKey });
    } catch (error) {
      // A person with no account here (removed since they spoke) has no Git config of their own to read.
      logOperationalEvent(logger, "warn", {
        code: normalizeText(error?.code) || "vibe64_session_git_identity_person_unavailable",
        component: "vibe64.session_git_identity",
        event: "vibe64.session_git_identity.person_unavailable"
      });
      return {};
    }
    if (toolHome.ok === false) return {};
    const author = await commitAuthorOptions({ actor, answeredAuthors, gatewayCommandRunner: runCommand, logger, session, toolHome });
    return author.ok === false ? {} : author.options;
  }

  async function resolve({ actor, projectSlug, runCommand, session, sourceRoot }) {
    const options = await personOptions({ actor, runCommand, session });
    const result = await runCommand({
      actor: "app",
      allowedRoots: [sourceRoot],
      args: ["var", "-l"],
      command: "git",
      cwd: sourceRoot,
      envPolicy: "auth",
      execution: { label: "Reading who the AI's commits name", operationId: "agent-git-identity", projectSlug },
      gitSafeDirectories: [sourceRoot],
      gitTransport: "none",
      mode: "capture",
      project: {
        ownerUserKey: actor.githubRequired === false ? "" : actor.actorUserKey,
        workspace: env.VIBE64_WORKSPACE || env.VIBE64_RUNTIME_NAMESPACE || ""
      },
      purpose: "codex",
      runtimes: ["git"],
      session: { metadata: session.metadata || {}, sessionId: session.sessionId, sourcePath: sourceRoot },
      userKey: gatewayGitIdentityUserKey(session, actor, {}),
      ...options
    });
    const lines = String(result?.stdout || "").split("\n");
    const ident = (name) => parseGitIdent((lines.find((line) => line.startsWith(`${name}=`)) || "").slice(name.length + 1));
    const author = ident("GIT_AUTHOR_IDENT");
    const committer = ident("GIT_COMMITTER_IDENT");
    if (result?.ok !== true || !author || !committer) {
      return commandFailure(
        "Vibe64 could not work out whose name the AI's commits take just now, so the command was not run. Try again.",
        result?.timedOut ? "vibe64_codex_git_command_timed_out" : "vibe64_codex_git_identity_unavailable",
        { exitCode: 1, executionId: normalizeText(result?.execution?.id) || undefined, timedOut: result?.timedOut === true }
      );
    }
    return { author, committer, ok: true, options };
  }

  async function remember(sessionId, identity) {
    const people = [identity.author, identity.committer].filter((person) => !remembered.has(`${sessionId}\u0000${identityKey(person)}`));
    if (!people.length) return;
    const store = await project.createSessionStore({ sessionId });
    await store.mutateSession(sessionId, async () => {
      const known = rememberedPeople(await store.readMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME));
      const keys = new Set(known.map(identityKey));
      const added = [];
      for (const person of people) {
        if (keys.has(identityKey(person))) continue;
        keys.add(identityKey(person));
        added.push(person);
      }
      if (added.length) {
        const next = [...known, ...added.map(({ email, name }) => ({ email, name }))].slice(-SESSION_GIT_IDENTITIES_MAX);
        await store.writeMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME, JSON.stringify(next));
      }
    });
    for (const person of people) remembered.add(`${sessionId}\u0000${identityKey(person)}`);
  }

  /**
   * Who the session's commits name now: `{ author, committer, options }`, options being what a gateway command of
   * that person's takes, or a failure.
   * @param {{ actor: object, projectSlug?: string, runCommand: Function, session: object, sourceRoot: string }} request
   */
  async function current(request) {
    const { actor, session } = request;
    const key = JSON.stringify([session.sessionId, actor.actorScope || "", actor.actorUserKey || ""]);
    const at = now();
    for (const [entryKey, entry] of answers) {
      if (entry.expiresAt <= at) answers.delete(entryKey);
    }
    const cached = answers.get(key);
    if (cached) return cached.value;
    const value = await resolve(request);
    if (value.ok === false) return value;
    answers.set(key, { expiresAt: now() + SESSION_GIT_IDENTITY_TTL_MS, value });
    await remember(session.sessionId, value);
    return value;
  }

  /** Everyone the session's commits have named. */
  async function people(sessionId) {
    const store = await project.createSessionStore({ sessionId });
    return rememberedPeople(await store.readMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME));
  }

  return Object.freeze({
    current,
    people
  });
}

/** The pushes a `git push --dry-run --porcelain` lists: each local source and the remote's old commit, where known. */
function porcelainPushes(stdout = "") {
  const pushes = [];
  for (const line of String(stdout).split("\n")) {
    const match = /^([ +*])\t([^\t:]*):[^\t]*\t(.*)$/u.exec(line);
    if (!match || !match[2]) continue;
    const old = /^([0-9a-f]{4,})\.\.\.?[0-9a-f]{4,}/u.exec(match[3])?.[1] || "";
    pushes.push({ old, source: match[2] });
  }
  return pushes;
}

/**
 * Why a push that carries the session's GitHub token may not publish what it would, or null: a commit it would add to
 * the remote (on none of this repository's remote branches yet) whose author or committer is not someone the
 * session's commits have named.
 * @param {object} request
 * @param {string[]} request.args the push's arguments
 * @param {number} request.operationIndex where `push` is in them
 * @param {Array<{ name: string, email: string }>} request.people who may be named
 * @param {(args: string[]) => Promise<object>} request.runDryRun runs Git as the push would run, with the token
 * @param {(args: string[]) => Promise<object>} request.runLocal runs plain local Git in the push's repository
 */
async function pushIdentityRefusal({ args, operationIndex, people, runDryRun, runLocal }) {
  const options = args.slice(operationIndex + 1);
  if (options.some((arg) => arg === "--dry-run" || arg === "-n")) return null;
  const dryRun = await runDryRun([...args.slice(0, operationIndex + 1), "--dry-run", "--porcelain", ...options]);
  const pushes = porcelainPushes(dryRun?.stdout ? Buffer.from(dryRun.stdout, dryRun.outputEncoding === "base64" ? "base64" : "utf8").toString("utf8") : "");
  if (!pushes.length) return dryRun?.ok === true ? null : { result: dryRun };
  const log = await runLocal(["log", `--max-count=${PUSH_CHECK_MAX_COMMITS}`, "--ignore-missing",
    "--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce", ...pushes.map((push) => push.source), "--not",
    ...pushes.map((push) => push.old).filter(Boolean), "--remotes", "--"]);
  if (log?.ok !== true) return { result: log };
  const text = Buffer.from(String(log.stdout || ""), log.outputEncoding === "base64" ? "base64" : "utf8").toString("utf8");
  const known = new Set(people.map(identityKey));
  const strangers = text.split("\n").filter(Boolean).map((line) => {
    const [commit, authorName, authorEmail, committerName, committerEmail] = line.split("\u001f");
    return { author: { email: authorEmail, name: authorName }, commit, committer: { email: committerEmail, name: committerName } };
  }).filter((entry) => !known.has(identityKey(entry.author)) || !known.has(identityKey(entry.committer)));
  if (!strangers.length) return null;
  const shown = strangers.slice(0, 5).map((entry) => `${entry.commit.slice(0, 12)} by ${personText(entry.author)}, ` +
    `committed by ${personText(entry.committer)}`);
  const more = strangers.length > shown.length ? ` and ${strangers.length - shown.length} more` : "";
  const named = people.length ? people.map(personText).join(", ") : "nobody yet";
  return {
    failure: commandFailure(
      `This push would publish ${strangers.length === 1 ? "a commit" : `${strangers.length} commits`} whose author or ` +
        `committer is not a person who spoke in this session: ${shown.join("; ")}${more}. The AI's commits here name the ` +
        `person who last spoke (this session has named ${named}). Rewrite them under that name and push again: for the ` +
        "last commit, git commit --amend --no-edit --reset-author; for several, git rebase --exec " +
        "'git commit --amend --no-edit --reset-author' <the commit before them>.",
      PUSH_IDENTITY_REFUSED_CODE,
      { exitCode: 1, statusCode: 403 }
    )
  };
}

export {
  createSessionGitIdentities,
  parseGitIdent,
  porcelainPushes,
  PUSH_IDENTITY_REFUSED_CODE,
  pushIdentityRefusal,
  SESSION_GIT_IDENTITIES_METADATA_NAME
};
