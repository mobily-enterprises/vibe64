// The session's commit identity, kept in its durable speaker record: who its commits name, and the work that carries it.
//
// The same write that records who last spoke in a session (sessionGitCommandActor.js's recordSessionGitCommandActor,
// on each message or terminal instruction of a person's, on whichever server takes it) stores, beside them, the Git
// name and email their Account gives (vibe64-core's accountGitIdentities.js), or "<person> via Vibe64" when their
// Account has none, with that record's version, and adds them to the people a push of the session may name
// (codexGitCommandIdentity.js's push check). Nothing else decides whom a commit in the session names: no Git config is
// read, no cache is kept. An Account identity saved later reaches the session's commits at its next message or turn.
//
// Work that starts commands in the session's source (a turn's managed Git, a pass finish, Save, Update, a guidance
// refresh, a turn's checkpoint) has loaded the session's record already; it runs inside withSessionSpeaker, and every
// command it starts there takes that identity (Execution's sessionCommitIdentity.js). A record that names nobody (one
// written before records held an identity, or a session nobody has spoken in) names Vibe64 itself: its commits are
// made, never refused. The speaker's Account is not read to fill such a record when a command runs; the next speaker
// write fills it, and the commits after it name that person.
import {
  GITHUB_ACCOUNT_MODE_LOCAL,
  GITHUB_ACCOUNT_MODE_USER,
  normalizeGithubAccountMode,
  VIBE64_GITHUB_ACCOUNT_MODE_ENV
} from "@local/vibe64-execution/server";
import { normalizeText } from "@local/vibe64-execution/server/normalize";
import { vibe64CommitIdentity, withSessionCommitIdentity } from "@local/vibe64-execution/server/sessionCommitIdentity";
import { configureAccountCommitIdentities, personCommitIdentity } from "@local/vibe64-core/server/accountGitIdentities";
import { identityKey } from "./gitPushCheck.js";

const SESSION_COMMIT_IDENTITY_METADATA_NAME = "session_git_commit_identity";
const SESSION_GIT_IDENTITIES_METADATA_NAME = "session_git_identities";
// The most people one session remembers; those its commits named longest ago go first.
const SESSION_GIT_IDENTITIES_MAX = 100;
const RECORD_SCHEMA = 1;
const NOBODY_REASON = "no person has spoken in this session yet, so it records nobody to name";

/**
 * Sets, once at boot, where a speaker change reads the person's Account identity (vibe64-core's
 * configureAccountCommitIdentities): the editor's Account store, its account mode and the workspace a stand-in names.
 * @param {{ accountStore?: { read: (personKey: string) => Promise<{ name: string, email: string, version: number } | null> } | null,
 *   accountMode?: string, workspace?: string }} sources
 */
function configureSpeakerCommitIdentity(sources = {}) {
  configureAccountCommitIdentities(sources);
}

const person = (name = "", email = "") => ({ email: normalizeText(email), name: normalizeText(name) });

function parsePeople(value = "") {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.name === "string" && typeof entry?.email === "string") : [];
  } catch {
    return [];
  }
}

/** `stored` with `named` as its newest people, or null when they already are. */
function nextPeople(stored, named) {
  const keys = new Set(named.map(identityKey));
  const tail = new Set(stored.slice(-named.length).map(identityKey));
  if (named.every((entry) => tail.has(identityKey(entry)))) return null;
  return [...stored.filter((entry) => !keys.has(identityKey(entry))), ...named].slice(-SESSION_GIT_IDENTITIES_MAX);
}

/**
 * The commit identity of the person speaking: their Account's name and email, else "<person> via Vibe64"
 * (vibe64-core's personCommitIdentity, the one resolution every commit of a person's takes).
 * @param {{ accountMode: string, userKey: string }} speaker their account mode and Vibe64 username ("local" on a
 *   single-account install)
 */
function speakerCommitIdentity({ accountMode, userKey }) {
  return personCommitIdentity({ accountMode, userKey });
}

/** Whether a recorded identity is `identity`: the same person, names, emails and Account record version. */
function sameIdentity(recorded, identity) {
  if (!recorded) return false;
  return ["author", "committer"].every((role) => recorded[role].name === identity[role].name &&
    recorded[role].email === identity[role].email) &&
    recorded.personKey === identity.personKey && recorded.source === identity.source && recorded.version === identity.version;
}

/**
 * Writes `identity` as the session's commit identity, and its people among those a push may name, through `store`
 * (a session store; the caller holds its session's mutation). A null identity leaves the record as it is.
 * @param {{ readMetadataValue: Function, writeMetadataValue: Function }} store @param {string} sessionId
 * @param {Awaited<ReturnType<typeof speakerCommitIdentity>>} identity
 */
async function writeSessionCommitIdentity(store, sessionId, identity) {
  if (!identity) return null;
  // The same speaker with the same Account record version is already recorded: the record is not written again.
  const current = String(await store.readMetadataValue(sessionId, SESSION_COMMIT_IDENTITY_METADATA_NAME) || "");
  const held = sessionCommitIdentityRecord({ metadata: { [SESSION_COMMIT_IDENTITY_METADATA_NAME]: current } });
  const unchanged = sameIdentity(held.identity, identity);
  const recorded = unchanged ? current : JSON.stringify({ ...identity, recordedAt: new Date().toISOString(), schema: RECORD_SCHEMA });
  if (!unchanged) await store.writeMetadataValue(sessionId, SESSION_COMMIT_IDENTITY_METADATA_NAME, recorded);
  const named = [...new Map([identity.author, identity.committer].map((entry) => [identityKey(entry), entry])).values()];
  const stored = parsePeople(await store.readMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME));
  const people = nextPeople(stored, named);
  if (people) await store.writeMetadataValue(sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME, JSON.stringify(people));
  return { [SESSION_COMMIT_IDENTITY_METADATA_NAME]: recorded };
}

/**
 * The session's speaker record as its loaded metadata holds it: `{ sessionId, identity, reason }`, identity null (and
 * why) when it names nobody.
 * @param {{ sessionId?: string, metadata?: Record<string, string> }} session
 */
function sessionCommitIdentityRecord(session = {}) {
  const sessionId = normalizeText(session.sessionId);
  let value = null;
  try {
    value = JSON.parse(String(session.metadata?.[SESSION_COMMIT_IDENTITY_METADATA_NAME] || "null"));
  } catch {
    value = null;
  }
  const valid = value && value.schema === RECORD_SCHEMA && value.author && value.committer &&
    normalizeText(value.author.name) && normalizeText(value.author.email) &&
    normalizeText(value.committer.name) && normalizeText(value.committer.email);
  if (!valid) return { identity: null, reason: NOBODY_REASON, sessionId };
  return {
    identity: {
      author: person(value.author.name, value.author.email),
      committer: person(value.committer.name, value.committer.email),
      personKey: normalizeText(value.personKey),
      source: normalizeText(value.source),
      version: Number(value.version) || 0
    },
    reason: "",
    sessionId
  };
}

/**
 * The identity `session`'s commits name: its loaded record's speaker, else Vibe64 itself (vibe64CommitIdentity).
 * @param {{ sessionId?: string, metadata?: Record<string, string> }} session
 */
function sessionCommitIdentity(session) {
  return sessionCommitIdentityRecord(session).identity || vibe64CommitIdentity();
}

/**
 * Runs `operation` as work of `session`'s, its commands in the session's source naming the speaker its loaded record
 * holds.
 * @template T @param {{ sessionId?: string, metadata?: Record<string, string> }} session @param {() => T} operation @returns {T}
 */
function withSessionSpeaker(session, operation) {
  return withSessionCommitIdentity(sessionCommitIdentityRecord(session), operation);
}

/**
 * Runs `operation` as work of a message's: its commands in the session's source name the message's person, who
 * becomes the session's speaker with it (on a single-account install, its one person), else (no person behind the
 * message, where each person has their own account) the speaker `session`'s loaded record holds.
 * @template T
 * @param {{ session: { sessionId?: string, metadata?: Record<string, string> }, vibe64User?: object | null, env?: Record<string, string> }} message
 * @param {() => Promise<T>} operation @returns {Promise<T>}
 */
async function withMessageSpeaker({ session, vibe64User = null, env = {} }, operation) {
  const accountMode = normalizeGithubAccountMode(env[VIBE64_GITHUB_ACCOUNT_MODE_ENV], GITHUB_ACCOUNT_MODE_LOCAL);
  const userKey = normalizeText(vibe64User?.username || vibe64User?.osUsername);
  // On a single-account install the person is that account's whether or not the request names them (its local
  // transport names nobody); where each person has their own account, a message with no person keeps the speaker.
  if (accountMode === GITHUB_ACCOUNT_MODE_USER && !userKey) return withSessionSpeaker(session, operation);
  const identity = await speakerCommitIdentity({ accountMode, userKey });
  return withSessionCommitIdentity({ identity, sessionId: normalizeText(session?.sessionId) }, operation);
}

export {
  configureSpeakerCommitIdentity,
  withMessageSpeaker,
  parsePeople,
  SESSION_COMMIT_IDENTITY_METADATA_NAME,
  SESSION_GIT_IDENTITIES_METADATA_NAME,
  sessionCommitIdentity,
  sessionCommitIdentityRecord,
  speakerCommitIdentity,
  withSessionSpeaker,
  writeSessionCommitIdentity
};
