import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyCodexAppServerEvent,
  codexAppServerErrorText,
  codexAppServerNotificationUsageLimitExceeded,
  codexAppServerOutputOwnerTurnId
} from "@jskit-ai/assistant-core/testing/native-codex";
import {
  codexAppServerContextRefreshReason,
  codexAppServerProviderThreadAssistantSegments
} from "@jskit-ai/assistant-core/server/codex-events";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { createCodexBackgroundItems } from "../../packages/vibe64-terminals/src/server/backgroundItems.js";

test("Codex output belongs to the active Vibe64 turn across internal provider turns", () => {
  assert.equal(codexAppServerOutputOwnerTurnId({
    notificationThreadId: "thread-1",
    notificationTurnId: "codex-internal-turn-2",
    trackedActive: true,
    trackedState: "active",
    trackedThreadId: "thread-1",
    trackedTurnId: "vibe64-provider-turn-1"
  }), "vibe64-provider-turn-1");

  assert.equal(codexAppServerOutputOwnerTurnId({
    notificationThreadId: "thread-1",
    notificationTurnId: "codex-goal-turn-3",
    trackedActive: true,
    trackedState: "finalizing",
    trackedThreadId: "thread-1",
    trackedTurnId: "vibe64-goal-successor-turn-2"
  }), "vibe64-goal-successor-turn-2");

  assert.equal(codexAppServerOutputOwnerTurnId({
    notificationThreadId: "thread-stale",
    notificationTurnId: "codex-stale-turn",
    trackedActive: true,
    trackedState: "active",
    trackedThreadId: "thread-current",
    trackedTurnId: "vibe64-current-turn"
  }), "codex-stale-turn");
});

test("Codex app-server errors retain structured provider details", () => {
  const notification = {
    method: "error",
    params: {
      error: {
        additionalDetails: JSON.stringify({
          error: {
            code: "invalid_value",
            message: "Invalid value: 'max'. Use 'medium'."
          },
          status: 400,
          type: "error"
        }),
        message: "Codex app-server turn failed."
      },
      threadId: "thread-1",
      turnId: "turn-1",
      willRetry: false
    }
  };
  assert.equal(
    codexAppServerErrorText(notification.params.error),
    "Codex app-server turn failed. Invalid value: 'max'. Use 'medium'."
  );
  assert.deepEqual(classifyCodexAppServerEvent(notification), {
    itemId: "",
    kind: "provider_error",
    source: "error",
    text: "Codex app-server turn failed. Invalid value: 'max'. Use 'medium'.",
    threadId: "thread-1",
    turnId: "turn-1"
  });
});

test("Codex usage-limit recovery relies on the structured provider error code", () => {
  assert.equal(codexAppServerNotificationUsageLimitExceeded({
    method: "turn/completed",
    params: {
      turn: {
        error: {
          codexErrorInfo: "usageLimitExceeded",
          message: "You've hit your usage limit. Try again at 10:30 AM."
        },
        status: "failed"
      }
    }
  }), true);
  assert.equal(codexAppServerNotificationUsageLimitExceeded({
    method: "turn/completed",
    params: {
      turn: {
        error: {
          message: "You've hit your usage limit."
        },
        status: "failed"
      }
    }
  }), false);
});

test("Codex app-server event classifier keeps final answers explicit", () => {
  assert.deepEqual(classifyCodexAppServerEvent({
    method: "codex/event",
    params: {
      event: {
        payload: {
          message: "Working through the verification.",
          phase: "progress",
          type: "agent_message"
        },
        type: "event_msg"
      },
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }), {
    itemId: "",
    kind: "live_progress",
    source: "event_msg",
    text: "Working through the verification.",
    threadId: "thread-1",
    turnId: "turn-1"
  });

  assert.deepEqual(classifyCodexAppServerEvent({
    method: "codex/event",
    params: {
      event: {
        payload: {
          message: "Ambiguous assistant text must not become final.",
          type: "agent_message"
        },
        type: "event_msg"
      },
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }), {
    itemId: "",
    kind: "ignored",
    source: "event_msg",
    text: "",
    threadId: "thread-1",
    turnId: "turn-1"
  });

  assert.equal(classifyCodexAppServerEvent({
    method: "codex/event",
    params: {
      event: {
        payload: {
          message: "Final result.",
          phase: "final_answer",
          type: "agent_message"
        },
        type: "event_msg"
      },
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }).kind, "final_assistant_result");
});

test("Codex app-server event classifier recognizes task completion final text", () => {
  assert.deepEqual(classifyCodexAppServerEvent({
    method: "codex/event",
    params: {
      event: {
        id: "task-complete-event-1",
        payload: {
          id: "task-complete-payload-1",
          last_agent_message: "Task complete final result.",
          turn_id: "turn-1"
        },
        type: "task_complete"
      },
      threadId: "thread-1"
    }
  }), {
    itemId: "task-complete-payload-1",
    kind: "final_assistant_result",
    source: "task_complete",
    text: "Task complete final result.",
    threadId: "thread-1",
    turnId: "turn-1"
  });

  assert.equal(classifyCodexAppServerEvent({
    method: "codex/event",
    params: {
      event: {
        id: "response-item-event-1",
        payload: {
          id: "assistant-item-1",
          phase: "final_answer",
          text: "Response item final result.",
          type: "agentMessage"
        },
        type: "response_item"
      },
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }).itemId, "assistant-item-1");

  assert.deepEqual(classifyCodexAppServerEvent({
    method: "task_complete",
    params: {
      lastAgentMessage: "Direct task completion final result.",
      thread_id: "thread-2",
      turn_id: "turn-2"
    }
  }), {
    itemId: "",
    kind: "final_assistant_result",
    source: "task_complete",
    text: "Direct task completion final result.",
    threadId: "thread-2",
    turnId: "turn-2"
  });
});

test("Codex app-server identifies native hook prompts without filtering assistant results", () => {
  const hookPrompt = {
    fragments: [{
      hookRunId: "stop:1",
      text: "This is an automatic cleanup follow-up."
    }],
    id: "hook-prompt-1",
    type: "hookPrompt"
  };
  assert.deepEqual(classifyCodexAppServerEvent({
    method: "item/completed",
    params: {
      item: hookPrompt,
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }), {
    itemId: "hook-prompt-1",
    kind: "hook_prompt",
    source: "item/completed",
    text: "This is an automatic cleanup follow-up.",
    threadId: "thread-1",
    turnId: "turn-1"
  });
  assert.deepEqual(codexAppServerProviderThreadAssistantSegments({
    turns: [{
      id: "turn-1",
      items: [
        { id: "main-answer", phase: "final_answer", text: "Here is the answer.", type: "agentMessage" },
        hookPrompt,
        { id: "second-answer", phase: "final_answer", text: "Another answer.", type: "agentMessage" },
        { id: "cleanup", phase: "final_answer", text: "Cleanup corrected one helper.", type: "agentMessage" },
        { id: "summary", phase: "final_answer", text: "The requested change is complete and verified.", type: "agentMessage" }
      ]
    }]
  }, "turn-1"), [
    { itemId: "main-answer", text: "Here is the answer." },
    { itemId: "second-answer", text: "Another answer." },
    { itemId: "cleanup", text: "Cleanup corrected one helper." },
    { itemId: "summary", text: "The requested change is complete and verified." }
  ]);
});

test("Codex app-server context refresh classification uses structured protocol signals only", () => {
  assert.equal(codexAppServerContextRefreshReason({
    method: "codex/event",
    params: {
      event: {
        payload: {
          message: "This text mentions context_compacted but is not a protocol signal.",
          type: "status"
        },
        type: "event_msg"
      }
    }
  }), "");

  assert.equal(codexAppServerContextRefreshReason({
    method: "codex/event",
    params: {
      event: {
        payload: {
          reason: "token_budget",
          type: "context_compacted"
        },
        type: "context_compacted"
      }
    }
  }), "context_compacted");

  assert.equal(codexAppServerContextRefreshReason({
    method: "item/completed",
    params: {
      item: {
        id: "compaction-1",
        type: "contextCompaction"
      },
      threadId: "thread-1",
      turnId: "turn-1"
    }
  }), "context_compacted");

  assert.equal(codexAppServerContextRefreshReason({
    method: "codex/event",
    params: {
      event: {
        payload: {
          type: "context-refresh-required"
        },
        type: "event_msg"
      }
    }
  }), "context_refresh_required");
});

test("a Codex Main turn snapshot carries its background commands, and a changed list republishes it under a new revision", async () => {
  let revision = 7;
  const codex = createCodexBackgroundItems({ createStore: async () => ({
    async mutateSession(sessionId, operation) { return { ...await operation(), sessionId, revision: ++revision }; }
  }) });
  const turnState = { reason: "codex-app-server-turn-state", session: { sessionId: "s1", revision: 7 }, payload: {
    agentRun: { active: true }, agentSession: { providerId: "codex", transportId: "codex_app_server", thread: { id: "thread-1" },
      turn: { active: true, id: "turn-1", state: "active" } } } };
  // JSKIT's diagnostic for the thread's background commands: Codex's description is the command.
  const listed = (...tasks) => ({ type: "diagnostic", stage: "background_tasks", nativeEvent: "item/started", threadId: "thread-1",
    backgroundTasks: tasks.length, tasks });
  const watch = { id: "watch", kind: "command", description: "npm run watch", startedAt: "2026-12-11T10:00:00.000Z", status: "running" };

  // With nothing listed, the turn snapshot goes on exactly as Codex's publisher made it.
  assert.equal(await codex.applicationEvent("s1", turnState), turnState);

  const started = await codex.applicationEvent("s1", listed(watch));
  assert.deepEqual(started, { reason: "codex-background-items", session: { sessionId: "s1", revision: 8 }, payload: { agentSession: {
    providerId: "codex", transportId: "codex_app_server", thread: { id: "thread-1" }, turn: { active: true, id: "turn-1", state: "active",
      backgroundItems: [{ id: "watch", kind: "command", label: "npm run watch", startedAt: "2026-12-11T10:00:00.000Z", status: "running" }] }
  } } });
  assert.equal(await codex.applicationEvent("s1", listed(watch)), null, "an unchanged list publishes nothing");
  assert.equal(await codex.applicationEvent("s1", { ...listed(), threadId: "helper-thread" }), null, "another thread's commands are not Main's");

  const stopping = await codex.applicationEvent("s1", { ...listed({ ...watch, status: "stopping" }), nativeEvent: "stop_requested" });
  assert.equal(stopping.session.revision, 9);
  assert.deepEqual(stopping.payload.agentSession.turn.backgroundItems.map(({ id, status }) => [id, status]), [["watch", "stopping"]]);
  // The next turn snapshot keeps the list it was given.
  assert.deepEqual((await codex.applicationEvent("s1", turnState)).payload.agentSession.turn.backgroundItems.map(({ status }) => status),
    ["stopping"]);
  assert.deepEqual((await codex.applicationEvent("s1", listed())).payload.agentSession.turn.backgroundItems, []);
  // Events without a turn snapshot pass as they are.
  const goal = { reason: "codex-goal" };
  assert.equal(await codex.applicationEvent("s1", goal), goal);
});

// Before this server's first Main turn snapshot of a session (a server start, or after a Main turn ended with nothing
// listed), Main's thread is not known yet: each list waits, and the snapshot takes only its own thread's.
test("a Codex background list that waits for Main's first turn snapshot is Main's only when it is Main's thread's", async () => {
  let revision = 7;
  const codex = createCodexBackgroundItems({ createStore: async () => ({
    async mutateSession(sessionId, operation) { return { ...await operation(), sessionId, revision: ++revision }; }
  }) });
  const turnState = (active = true) => ({ reason: "codex-app-server-turn-state", session: { sessionId: "s1", revision: 7 }, payload: {
    agentRun: { active }, agentSession: { providerId: "codex", transportId: "codex_app_server", thread: { id: "thread-1" },
      turn: { active, id: "turn-1", state: active ? "active" : "completed" } } } });
  const listed = (threadId, ...tasks) => ({ type: "diagnostic", stage: "background_tasks", nativeEvent: "item/started", threadId,
    backgroundTasks: tasks.length, tasks });
  const watch = { id: "watch", kind: "command", description: "npm run watch", startedAt: "2026-12-11T10:00:00.000Z", status: "running" };
  const helper = { id: "helper-tests", kind: "command", description: "npm test", startedAt: "2026-12-11T10:01:00.000Z", status: "running" };
  const shown = event => event.payload.agentSession.turn.backgroundItems?.map(({ id }) => id);

  // Main's own list, before its first snapshot, waits for it.
  assert.equal(await codex.applicationEvent("s1", listed("thread-1", watch)), null);
  assert.deepEqual(shown(await codex.applicationEvent("s1", turnState())), ["watch"]);

  // A helper's list, before Main's first snapshot, is never Main's: neither on its snapshot nor in a session read.
  const fresh = createCodexBackgroundItems({ createStore: async () => ({ async mutateSession() { return { revision: 1 }; } }) });
  assert.equal(await fresh.applicationEvent("s1", listed("helper-thread", helper)), null);
  const first = turnState();
  assert.equal(await fresh.applicationEvent("s1", first), first, "a helper's commands are not Main's");
  assert.equal(fresh.readTurn("s1", first.payload.agentSession.turn), first.payload.agentSession.turn);

  // Main's turn ended with nothing listed, then a helper listed its commands: Main's next turn shows none of them.
  assert.equal(await fresh.applicationEvent("s1", listed("thread-1")), null);
  const ended = turnState(false);
  assert.equal(await fresh.applicationEvent("s1", ended), ended);
  assert.equal(await fresh.applicationEvent("s1", listed("helper-thread", helper)), null);
  const next = turnState();
  assert.equal(await fresh.applicationEvent("s1", next), next, "a helper's commands after Main's turn ended are not Main's");
  // Main's own list still reaches it.
  assert.deepEqual(shown(await fresh.applicationEvent("s1", listed("thread-1", watch))), ["watch"]);
});

// 23 Dec 2026: lists that waited for a turn snapshot stayed for the server's lifetime when the session never got one (it
// closed after a Main turn ended with nothing listed); they now keep only the newest sessions' lists.
test("Codex background lists waiting for a turn snapshot are kept for the newest sessions only, not every session seen", async () => {
  const listed = (threadId, ...tasks) => ({ type: "diagnostic", stage: "background_tasks", nativeEvent: "item/started", threadId,
    backgroundTasks: tasks.length, tasks });
  const turnState = (sessionId) => ({ reason: "codex-app-server-turn-state", session: { sessionId, revision: 7 }, payload: {
    agentRun: { active: true }, agentSession: { providerId: "codex", transportId: "codex_app_server", thread: { id: "thread-1" },
      turn: { active: true, id: "turn-1", state: "active" } } } });
  const watch = { id: "watch", kind: "command", description: "npm run watch", startedAt: "2026-12-11T10:00:00.000Z", status: "running" };
  const shown = (event) => event.payload.agentSession.turn.backgroundItems?.map(({ id }) => id) || [];
  // Sessions that each list Main's commands before any turn snapshot, then (all but the last) never get one.
  async function waitingSessions(count) {
    const codex = createCodexBackgroundItems({ createStore: async () => ({ async mutateSession() { return { revision: 1 }; } }) });
    for (let index = 0; index < count; index += 1) {
      assert.equal(await codex.applicationEvent(`s${index}`, listed("thread-1", watch)), null);
    }
    return { first: shown(await codex.applicationEvent("s0", turnState("s0"))),
      last: shown(await codex.applicationEvent(`s${count - 1}`, turnState(`s${count - 1}`))) };
  }
  assert.deepEqual(await waitingSessions(1), { first: ["watch"], last: ["watch"] });
  assert.deepEqual(await waitingSessions(64), { first: ["watch"], last: ["watch"] }, "the newest 64 sessions' lists wait");
  assert.deepEqual(await waitingSessions(65), { first: [], last: ["watch"] }, "an older session's list is dropped");
});

// 24 Dec 2026 (security pass): the lists and turn snapshots were kept by session id alone, and one editor serves every
// project, whose session ids (start times) are unique only within it. Project-b's session "same-second" read showed
// project-a's background commands, and a list of its own republished project-a's turn snapshot to it.
test("a Codex session's background commands and turn snapshot never reach another project's session of the same id", async () => {
  const codex = createCodexBackgroundItems({ createStore: async () => ({
    async mutateSession(sessionId, operation) { return { ...await operation(), sessionId, revision: 1 }; }
  }) });
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const turnState = (turnId) => ({ reason: "codex-app-server-turn-state", session: { sessionId: "same-second", revision: 7 }, payload: {
    agentRun: { active: true }, agentSession: { providerId: "codex", transportId: "codex_app_server", thread: { id: "thread-1" },
      turn: { active: true, id: turnId, state: "active" } } } });
  const listed = (...tasks) => ({ type: "diagnostic", stage: "background_tasks", nativeEvent: "item/started", threadId: "thread-1",
    backgroundTasks: tasks.length, tasks });
  const secret = { id: "deploy", kind: "command", description: "project-a's own command", startedAt: "2026-12-11T10:00:00.000Z", status: "running" };

  await inProject("project-a", () => codex.applicationEvent("same-second", turnState("turn-a")));
  await inProject("project-a", () => codex.applicationEvent("same-second", listed(secret)));
  const theirTurn = { active: true, id: "turn-b", state: "active" };
  assert.equal(await inProject("project-b", () => codex.readTurn("same-second", theirTurn)), theirTurn,
    "project-b's session read carries none of project-a's commands");
  // Project-b's own list, before its own first snapshot, waits for it: it never republishes project-a's turn.
  assert.equal(await inProject("project-b", () => codex.applicationEvent("same-second", listed())), null);
  assert.deepEqual((await inProject("project-a", () => codex.readTurn("same-second", { active: true, id: "turn-a" }))).backgroundItems
    .map(({ label }) => label), ["project-a's own command"], "project-a's session keeps its own");
});
