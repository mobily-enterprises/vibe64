// Who the AI's commits name, and what a push of the AI's may publish besides.
//
// The AI's commits in the source and its connected copies name the person who last spoke in the session: the
// session's recorded Git actor. Where each person has their own account (user account mode), their name and email
// are the person's own Git config, read as that person in their own account (commitAuthorOptions, as Save reads it),
// or else a stand-in made from their Vibe64 account, never config the AI can write (the repository's, or its own
// account's). On a single account (one person, the AI running as them) they are that account's own Git config, as Git
// reads it in the repository, as Save's are. Real Git in the session takes it at command scope
// (codexGitCommandLocal.js). The session runs as the editor's own account, so nothing stops it naming someone else:
// a push that carries the session's GitHub token publishes only commits that name people the session's commits have
// named (gitPushCheck.js).
//
// What the check takes from the session is one record, kept in one place here (readPeople, addPeople): everyone the
// session's commits named, a trusted record the store keeps in the editor's private state (Core's
// trustedSessionRecords.js), where the session's AI can neither read nor change it. A commit from before the check is
// judged like any other: the AI's named the person who spoke, as now, and the first command of theirs records them
// before any push reads the record.

import { normalizeText } from "@local/vibe64-execution/server/normalize";
import {
  fallbackGitIdentity,
  GITHUB_ACCOUNT_MODE_USER,
  normalizeGithubAccountMode,
  personGitConfigIdentity,
  resolveGithubHomeForStoredActor,
  VIBE64_GITHUB_ACCOUNT_MODE_ENV
} from "@local/vibe64-execution/server";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { commitAuthorOptions, gatewayGitIdentityUserKey } from "./codexGitCommandOperations.js";
import { identityKey } from "./gitPushCheck.js";

// One answer serves the session's commands this long, as Save's own read of the person's Git config does: a name
// saved in their Git config reaches the AI's next commits within it.
const SESSION_GIT_IDENTITY_TTL_MS = 30_000;
const SESSION_GIT_IDENTITIES_METADATA_NAME = "session_git_identities";
// The most people one session remembers; those its commits named longest ago go first.
const SESSION_GIT_IDENTITIES_MAX = 100;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function person(name = "", email = "") {
  return { email: normalizeText(email), name: normalizeText(name) };
}

function parsePeople(value = "") {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.name === "string" && typeof entry?.email === "string") : [];
  } catch {
    return [];
  }
}

async function readPeople(project, sessionId) {
  const store = await project.createSessionStore({ sessionId });
  return parsePeople(await store.readMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME));
}

/**
 * Records `people` as the session's newest: someone already recorded moves to the end, so the oldest to go is the one
 * named longest ago. Nothing is written while they already are the newest.
 */
async function addPeople(project, sessionId, people) {
  const named = [...new Map(people.map(({ email, name }) => [identityKey({ email, name }), { email, name }])).values()];
  const namedKeys = new Set(named.map(identityKey));
  const newest = (stored) => {
    const tail = new Set(stored.slice(-named.length).map(identityKey));
    return named.every((entry) => tail.has(identityKey(entry)));
  };
  const store = await project.createSessionStore({ sessionId });
  if (newest(await readPeople(project, sessionId))) return;
  await store.mutateSession(sessionId, async () => {
    const stored = parsePeople(await store.readMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME));
    if (newest(stored)) return;
    const next = [...stored.filter((entry) => !namedKeys.has(identityKey(entry))), ...named].slice(-SESSION_GIT_IDENTITIES_MAX);
    await store.writeMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME, JSON.stringify(next));
  });
}

/**
 * @param {object} dependencies
 * @param {Map<string, object>} dependencies.answeredAuthors each person's last answered Git identity read (commitAuthorOptions)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} dependencies.env
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} dependencies.logger
 * @param {() => number} [dependencies.now]
 * @param {Function} [dependencies.osUserResolver] finds a person's account (resolveGithubHomeForStoredActor's)
 * @param {import("@local/vibe64-project/server/types").ProjectService} dependencies.project
 */
function createSessionGitIdentities({ answeredAuthors, env, logger, now = Date.now, osUserResolver, project }) {
  const answers = new Map();

  /**
   * The options a command of the session's person takes: Save's (commitAuthorOptions), with their own Git name and
   * email where they have their own account, or none.
   */
  async function personOptions({ actor, runCommand, session }) {
    if (actor.githubRequired === false || !actor.actorUserKey) return {};
    let toolHome;
    try {
      toolHome = await resolveGithubHomeForStoredActor({
        accountMode: actor.actorScope, env, osUserResolver, ownerUserKey: actor.actorUserKey
      });
    } catch (error) {
      // An account lookup that failed reads no Git config of the person's.
      logOperationalEvent(logger, "warn", {
        code: normalizeText(error?.code) || "vibe64_session_git_identity_person_unavailable",
        component: "vibe64.session_git_identity",
        event: "vibe64.session_git_identity.person_unavailable"
      });
      return {};
    }
    // A person with no account here (removed since they spoke) has no Git config of their own to read.
    if (toolHome.ok === false) return {};
    // A read that fails (not one that finds no name) stops the command, as it stops Save.
    const author = await commitAuthorOptions({ actor, answeredAuthors, gatewayCommandRunner: runCommand, logger, session, toolHome });
    return author.ok === false ? { failure: author } : author.options;
  }

  // Each person has their own account here, and the AI runs as none of them.
  function multiPerson(actor) {
    return actor.actorScope === GITHUB_ACCOUNT_MODE_USER ||
      normalizeGithubAccountMode(env[VIBE64_GITHUB_ACCOUNT_MODE_ENV]) === GITHUB_ACCOUNT_MODE_USER;
  }

  async function resolve({ actor, cwd, runCommand, session }) {
    if (!multiPerson(actor)) {
      const own = await personGitConfigIdentity({ cwd, env });
      if (own) {
        return {
          author: person(own.authorName, own.authorEmail),
          committer: person(own.committerName, own.committerEmail),
          ok: true,
          options: {}
        };
      }
      return standIn(session, actor, {});
    }
    const options = await personOptions({ actor, runCommand, session });
    if (options.failure) return options.failure;
    const own = options.personGitIdentity;
    if (own?.name && own?.email) {
      const named = person(own.name, own.email);
      return { author: named, committer: named, ok: true, options };
    }
    return standIn(session, actor, options);
  }

  // A stand-in made from the person's Vibe64 account, for someone with no Git name and email of their own.
  function standIn(session, actor, options) {
    const stand = fallbackGitIdentity({
      userKey: gatewayGitIdentityUserKey(session, actor, {}),
      workspace: env.VIBE64_WORKSPACE || env.VIBE64_RUNTIME_NAMESPACE || ""
    });
    return {
      author: person(stand.authorName, stand.authorEmail),
      committer: person(stand.committerName, stand.committerEmail),
      ok: true,
      options
    };
  }

  /**
   * Who the session's commits name now: `{ author, committer, options }`, options being what a gateway command of
   * that person's takes.
   * @param {{ actor: object, cwd: string, runCommand: Function, session: object }} request `cwd` is the repository's root
   */
  async function current(request) {
    const { actor, cwd, session } = request;
    const key = JSON.stringify([session.sessionId, actor.actorScope || "", actor.actorUserKey || "", cwd]);
    const at = now();
    for (const [entryKey, entry] of answers) {
      if (entry.expiresAt <= at) answers.delete(entryKey);
    }
    const cached = answers.get(key);
    if (cached) return cached.value;
    const value = await resolve(request);
    if (value.ok === false) return value;
    // Recorded before the command runs, so a push reads it with its own; once per answer, as the newest.
    await addPeople(project, session.sessionId, [value.author, value.committer]);
    answers.set(key, { expiresAt: now() + SESSION_GIT_IDENTITY_TTL_MS, value });
    return value;
  }

  /**
   * What a push of the session's may publish besides commits the remote has: commits naming `people`, and the
   * `known` commits with their history: what the editor itself made or took, the session's base and canonical commits
   * (its start, and its last Save or Update).
   */
  async function pushRecords(session) {
    const metadata = session.metadata || {};
    const known = [normalizeText(metadata.canonical_commit), normalizeText(metadata.base_commit)]
      .filter((object) => OBJECT_ID.test(object));
    return { known: [...new Set(known)], people: await readPeople(project, session.sessionId) };
  }

  return Object.freeze({
    current,
    pushRecords
  });
}

export {
  createSessionGitIdentities,
  SESSION_GIT_IDENTITIES_METADATA_NAME
};
