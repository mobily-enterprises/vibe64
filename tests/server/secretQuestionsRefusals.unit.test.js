import assert from "node:assert/strict";
import test from "node:test";

import { SECRET_QUESTIONS_METADATA } from "@local/vibe64-terminals/shared/secretQuestions";
import { createSecretQuestionsService } from "../../packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsService.js";

const SESSION = "2026-12-05_10-00-00";
const TIME = "2026-12-05T10:00:00.000Z";

function serviceWith(questions) {
  const metadata = new Map([[SECRET_QUESTIONS_METADATA, JSON.stringify({ schema: "vibe64.secret-questions.v1", questions })]]);
  const store = {
    readSession: async () => ({ status: "active", metadata: {} }),
    readMetadataValue: async (_id, key) => metadata.get(key) ?? "",
    writeMetadataValue: async (_id, key, value) => { metadata.set(key, value); },
    deleteMetadataValue: async (_id, key) => { metadata.delete(key); }
  };
  return createSecretQuestionsService({
    project: { createRuntimeWithoutSource: async () => ({ store }) },
    publishSessionChanged: async () => null,
    noteMainChat: async () => ({ delivered: false, waiting: true })
  });
}

const question = (name, state) => ({ name, label: "A value", state, askedAt: TIME, askedBy: "agent", answeredAt: state === "asked" ? "" : TIME, answeredBy: state === "asked" ? "" : "ada" });

// A second tab, or a double submit, answers a question that was just answered: the refusal says so rather than
// claiming the AI never asked, which would make the person give a value again.
test("an answer to a secret already given or declined is refused as already answered", async () => {
  const service = serviceWith([question("STRIPE_KEY", "given"), question("NPM_TOKEN", "declined")]);
  await assert.rejects(service.give(SESSION, { name: "STRIPE_KEY", value: "x" }), (error) => {
    assert.equal(error.code, "vibe64_secret_question_not_asked");
    assert.equal(error.message, "STRIPE_KEY was already given to this session.");
    return true;
  });
  await assert.rejects(service.decline(SESSION, { name: "NPM_TOKEN" }), (error) => {
    assert.equal(error.code, "vibe64_secret_question_not_asked");
    assert.equal(error.message, "NPM_TOKEN was already declined for this session.");
    return true;
  });
  await assert.rejects(service.give(SESSION, { name: "NEVER_ASKED", value: "x" }), (error) => {
    assert.equal(error.code, "vibe64_secret_question_not_asked");
    assert.match(error.message, /isn't waiting for NEVER_ASKED: its AI asks for a value before it can be given\./u);
    return true;
  });
});
