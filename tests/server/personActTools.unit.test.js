// The acts only the person does (the owner, 22 Dec 2026) are never an assistant's tool: no tool catalogue, Colleague's or
// a remote client's, offers an action of this editor that saves the session's work or publishes the packages, nor the
// action the person's typed yes runs; and the one act this editor does through an action is the one PERSON_ACTS names
// (Staging and Production are a host's: the host's own guard test holds its actions).
import assert from "node:assert/strict";
import test from "node:test";

import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { PUBLISHING_ACTIONS, createPublishingActions } from "../../packages/vibe64-publishing/src/server/publishingActions.js";
import { ACTION_SAVE_SESSION_WORK, ACTION_START_SESSION_SAVE, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { PERSON_ACTS } from "../../packages/vibe64-terminals/src/server/personActs.js";

const PERSON_ONLY = Object.freeze([
  ACTION_SAVE_SESSION_WORK, ACTION_START_SESSION_SAVE,
  PUBLISHING_ACTIONS.CONFIRMATION_OPEN, PUBLISHING_ACTIONS.RELEASE_CONFIRM, PUBLISHING_ACTIONS.PUBLISH_ANSWERED
]);

test("no assistant tool of this editor does an act only the person does", () => {
  const service = new Proxy({}, { get: () => () => assert.fail("listing the tools runs no action") });
  const definitions = [...createSessionActions({ sessions: service }), ...createPublishingActions({ publishing: service })];
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "person-acts", domain: "vibe64", actions: definitions });
  // Every action a catalogue could offer: Colleague's (with an output schema) and a remote client's (without one too).
  const offered = new Set(createServiceToolCatalog(actions, { maxDirectTools: definitions.length, includeActionsWithoutOutput: true })
    .resolveToolSet({ surface: "app" }).tools.map((tool) => tool.actionId).filter(Boolean));
  assert.ok(offered.has(PUBLISHING_ACTIONS.PLAN_READ), "the catalogue offers this editor's other tools");
  for (const id of PERSON_ONLY) {
    assert.ok(definitions.some((definition) => definition.id === id), id);
    assert.equal(offered.has(id), false, `${id} is never an assistant's tool`);
  }
  assert.equal(definitions.some((definition) => definition.id === "vibe64.publication.publish.run"), false, "no assistant asks to publish");
  const answered = PERSON_ACTS.filter((act) => definitions.some((definition) => definition.id === act.actionId));
  assert.deepEqual(answered.map(({ act }) => act), ["publish-packages"]);
  assert.equal(definitions.find((definition) => definition.id === PUBLISHING_ACTIONS.PUBLISH_ANSWERED).extensions.vibe64.personOnly, true,
    "only the person's own request runs it");
});
