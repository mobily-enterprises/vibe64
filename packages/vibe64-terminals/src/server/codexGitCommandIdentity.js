// What a push of the AI's may publish besides commits the remote has.
//
// The session's commits name the person who last spoke in it, as its durable speaker record holds them
// (sessionCommitIdentityRecord.js): the same write that records a speaker stores their Account's Git name and email,
// and adds them to everyone the session's commits named, a trusted record the store keeps in the editor's private
// state (Core's trustedSessionRecords.js), where the session's AI can neither read nor change it. The session runs as
// the editor's own account, so nothing stops it naming someone else: a push that carries the session's GitHub token
// publishes only commits that name people the record lists (gitPushCheck.js).

import { normalizeText } from "@local/vibe64-execution/server/normalize";
import { parsePeople, SESSION_GIT_IDENTITIES_METADATA_NAME } from "./sessionCommitIdentityRecord.js";

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * @param {{ project: import("@local/vibe64-project/server/types").ProjectService }} dependencies
 */
function createSessionGitIdentities({ project }) {
  /**
   * What a push of the session's may publish besides commits the remote has: commits naming `people`, and the
   * `known` commits with their history: what the editor itself made or took, the session's base and canonical commits
   * (its start, and its last Save or Update).
   */
  async function pushRecords(session) {
    const metadata = session.metadata || {};
    const known = [normalizeText(metadata.canonical_commit), normalizeText(metadata.base_commit)]
      .filter((object) => OBJECT_ID.test(object));
    const store = await project.createSessionStore({ sessionId: session.sessionId });
    const people = parsePeople(await store.readMetadataValue(session.sessionId, SESSION_GIT_IDENTITIES_METADATA_NAME));
    return { known: [...new Set(known)], people };
  }

  return Object.freeze({
    pushRecords
  });
}

export {
  createSessionGitIdentities,
  SESSION_GIT_IDENTITIES_METADATA_NAME
};
