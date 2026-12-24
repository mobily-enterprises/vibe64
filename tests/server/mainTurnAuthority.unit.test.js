// The authority a Main turn Vibe64 sends for a person carries (mainTurnAuthority.js): theirs while they may open the
// session; none, with the turn still running and the reason its tool calls are refused with, once they may not.
import assert from "node:assert/strict";
import test from "node:test";

import { createMainTurnAuthority } from "../../packages/vibe64-terminals/src/server/mainTurnAuthority.js";

const ADA = Object.freeze({ id: 7, username: "ada" });

function turnAuthorityWith({ actions, logs = [] }) {
  const resolved = [];
  const { turnAuthorityFor } = createMainTurnAuthority({
    actions,
    logger: { warn: (fields, message) => logs.push({ fields, message }) },
    sessionAccess: { projectRuntimeContext: () => ({ projectSlug: "shop" }) },
    state: {
      assistantRuntime: {
        createActionContext: async (actor) => ({ actor, channel: "assistant" }),
        resolveAssistantUser: async (person) => {
          resolved.push(person);
          return person;
        }
      }
    }
  });
  return { resolved, turnAuthorityFor };
}

test("a turn sent for a person who may open the session acts as them", async () => {
  const calls = [];
  const { turnAuthorityFor } = turnAuthorityWith({
    actions: {
      execute: async (call) => {
        calls.push(call);
        return { actor: { id: ADA.id } };
      }
    }
  });
  assert.deepEqual(await turnAuthorityFor("session-1", ADA), {
    browserAuthority: {
      actorId: ADA.id,
      projectSlug: "shop",
      requestContext: { actor: ADA, channel: "assistant" },
      sessionId: "session-1"
    }
  });
  assert.deepEqual(calls.map((call) => [call.actionId, call.input]), [
    ["vibe64.sessions.conversation.context.read", { projectSlug: "shop", sessionId: "session-1" }]
  ]);
});

test("a turn sent for a person who may no longer open the session runs without application tools, carries why, and says so once", async () => {
  const logs = [];
  const refusal = Object.assign(new Error("Forbidden."), { code: "forbidden", statusCode: 403 });
  const { turnAuthorityFor } = turnAuthorityWith({
    actions: { execute: async () => { throw refusal; } },
    logs
  });
  assert.deepEqual(await turnAuthorityFor("session-1", ADA), {
    turnAuthorityRefusal: { status: 403, code: "forbidden", message: "Forbidden." }
  });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].fields.event, "vibe64.agent_message.tool_authority_refused");
  assert.equal(logs[0].fields.code, "forbidden");
  assert.equal(logs[0].fields.sessionId, "session-1");
});

test("a turn whose person could not be checked carries a refusal that says so, never the failure's own text", async () => {
  const logs = [];
  const { turnAuthorityFor } = turnAuthorityWith({
    actions: { execute: async () => { throw new TypeError("Cannot read properties of undefined (reading 'id')"); } },
    logs
  });
  assert.deepEqual(await turnAuthorityFor("session-1", ADA), {
    turnAuthorityRefusal: {
      status: 403,
      code: "vibe64_main_turn_authority_unavailable",
      message: "Vibe64 could not confirm that the person this turn runs for may still use this session."
    }
  });
  assert.equal(logs.length, 1, "the failure itself is logged");
  assert.match(logs[0].fields.error, /reading 'id'/u);
});

test("without an action catalogue a turn carries no authority and resolves nobody", async () => {
  const logs = [];
  const { resolved, turnAuthorityFor } = turnAuthorityWith({ actions: undefined, logs });
  assert.deepEqual(await turnAuthorityFor("session-1", ADA), {});
  assert.deepEqual(resolved, []);
  assert.deepEqual(logs, []);
});
