// Whom a session's AI command acts for (sessionCommandPerson), the one rule of vibe64-helper env and of a host's
// Preview launch that a start names no person for: the AI's `vibe64-helper preview ensure`, or the platform release
// check's dev:check, which the editor runs in the session the owner made (platform release attempt 2, 26 Dec 2026).
import assert from "node:assert/strict";
import test from "node:test";

import { sessionCommandPerson } from "../../packages/vibe64-terminals/src/server/sessionRequestPerson.js";

/** A session store holding `records` as the editor's trusted records (or, with `trusted: false`, in the session's own folder). */
function store(records, { trusted = true } = {}) {
  return {
    paths: () => ({ trustedRecordsRoot: trusted ? "/editor-private/sessions/s" : "" }),
    readMetadataValue: async (sessionId, name) => records[name] ?? ""
  };
}

test("an AI command with no open request acts for the session's trusted maker as the host knows them now, and for nobody else", async () => {
  const people = new Map([["kim", { username: "kim", role: "owner" }], ["geoff", { username: "geoff", role: "member" }]]);
  const resolvePerson = async ({ username }) => {
    const person = people.get(username);
    if (!person) throw Object.assign(new Error("No longer a member."), { code: "vibe64_assistant_actor_unavailable" });
    return person;
  };
  const ended = (by) => JSON.stringify({ status: "completed", submittedBy: { username: by } });
  // The owner's own session, between turns or in a job the editor runs in it (the release check's dev:check).
  assert.deepEqual(await sessionCommandPerson(store({ created_by: "kim" }), "s", resolvePerson), people.get("kim"));
  assert.deepEqual(await sessionCommandPerson(store({ created_by: "kim", assistant_routing_request: ended("kim") }), "s",
    resolvePerson), people.get("kim"));
  // A member's session acts as the member; a maker no longer a member, none recorded, a record the session's own
  // folder holds, and a last request someone else sent all act for nobody.
  assert.deepEqual(await sessionCommandPerson(store({ created_by: "geoff" }), "s", resolvePerson), people.get("geoff"));
  assert.equal(await sessionCommandPerson(store({ created_by: "gone" }), "s", resolvePerson), null);
  assert.equal(await sessionCommandPerson(store({}), "s", resolvePerson), null);
  assert.equal(await sessionCommandPerson(store({ created_by: "kim" }, { trusted: false }), "s", resolvePerson), null);
  assert.equal(await sessionCommandPerson(store({ created_by: "kim", assistant_routing_request: ended("geoff") }), "s",
    resolvePerson), null);
});
