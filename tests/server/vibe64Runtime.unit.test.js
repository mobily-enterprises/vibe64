import assert from "node:assert/strict";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { VIBE64_SESSION_STATUS } from "@local/vibe64-runtime/server/sessionStore";
import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { requireLearningNativeDirectory } from "@local/vibe64-runtime/server/sessionRuntimeChecks";
import { sessionSecretsPath } from "@local/vibe64-runtime/server/sessionTempFolder";
import {
  WORKSPACE_SETUP_METADATA_NAME,
  writeWorkspaceSetupState
} from "@local/vibe64-runtime/server/workspaceSetupState";
import {
  renderTestGenesisPrompt,
  managedSessionSourceRoot,
  projectRuntimeRoot,
  sourceMetadata,
  sourcePath,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";

test("session runtime never derives private state from a project context path", () => {
  assert.throws(
    () => new Vibe64SessionRuntime({
      projectContextRoot: "/home/kim/.local/state/vibe64/managed-sources/kim/projects/example"
    }),
    (error) => error?.code === "vibe64_session_runtime_root_required"
  );
});

test("reading session state resolves no Env, and a prompt is checked against the Env that session's commands receive", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let environmentReads = 0;
    const sessionReads = [];
    const environment = { PLATFORM_VALUE: "platform" };
    const sessionEnvironment = { DB_HOST: "session-database", DB_NAME: "session" };
    const pendingResources = [{ component: "jskit-redis", id: "cache" }];
    let rendered;
    const options = {
      inspectSourceByDefault: false,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      promptEnvironment: async () => {
        environmentReads += 1;
        return environment;
      },
      promptRenderer: async ({ environment: resolved, pendingResources: created }) => {
        rendered = { environment: resolved, pendingResources: created };
        return { prompt: "Composed" };
      }
    };
    const runtime = new Vibe64SessionRuntime({
      ...options,
      sessionPromptEnvironment: async (session) => {
        sessionReads.push(session.sessionId);
        return { environment: sessionEnvironment, pendingResources };
      }
    });
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "lazy-environment"),
      runtimeKind: "genesis",
      sessionId: "lazy-environment"
    });
    await mkdir(sourcePath(targetRoot, "lazy-environment"), { recursive: true });
    await runtime.getSession("lazy-environment");
    await runtime.listSessionSummaries({ statusGroup: "open" });
    assert.equal(environmentReads, 0);
    assert.deepEqual(sessionReads, []);
    await runtime.renderPrompt("lazy-environment", { task: "deslop", request: "Review this commit." });
    // The session's own Env, with its managed resources, never the project-level Env resolved without the session, and
    // the managed resources its first command creates.
    assert.equal(rendered.environment, sessionEnvironment);
    assert.equal(rendered.pendingResources, pendingResources);
    assert.deepEqual(sessionReads, ["lazy-environment"]);
    assert.equal(environmentReads, 0);
    // A runtime that cannot tell a session's Env gives Genesis none, which then reports the inputs unknown.
    await new Vibe64SessionRuntime(options).renderPrompt("lazy-environment", { task: "deslop", request: "Review this commit." });
    assert.deepEqual(rendered, { environment: undefined, pendingResources: undefined });
    assert.equal(environmentReads, 0);
  });
});

test("plain runtime creates a Genesis session and awaits source materialization", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const calls = [];
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async ({ session, store, vibe64User }) => {
        calls.push({
          sessionId: session.sessionId,
          vibe64User
        });
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, {
          recursive: true
        });
        await Promise.all(Object.entries(metadata).map(([name, value]) => (
          store.writeMetadataValue(session.sessionId, name, value)
        )));
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });

    const created = await runtime.createSession({
      metadata: {},
      sessionId: "plain-session",
      sourceContext: {
        vibe64User: {
          username: "ada"
        }
      }
    });

    assert.deepEqual(calls, [{
      sessionId: "plain-session",
      vibe64User: {
        username: "ada"
      }
    }]);
    assert.equal(created.companion.id, "genesis");
    assert.equal(created.sourcePath, sourcePath(targetRoot, "plain-session"));
    assert.equal(created.sourceReady, true);
    assert.equal(Object.hasOwn(created, "standaloneSourceRoot"), false);
    assert.equal(Object.hasOwn(created, "targetRoot"), false);
    assert.deepEqual(created.workspaceSetup, {
      currentLabel: "",
      diagnostic: "",
      finishedAt: "",
      recipeHash: "",
      startedAt: "",
      status: "unconfigured",
      transcript: "",
      updatedAt: ""
    });
    assert.equal(Object.hasOwn(created, "actions"), false);
    assert.equal(Object.hasOwn(created, "agentTask"), false);
    assert.equal(Object.hasOwn(created, "artifactReadiness"), false);
    assert.equal(Object.hasOwn(created, "artifactsRoot"), false);
    assert.equal(Object.hasOwn(created, "commandLifecycles"), false);
    assert.equal(Object.hasOwn(created, "currentStep"), false);
    assert.equal(Object.hasOwn(created, "reportPath"), false);
    assert.equal(Object.hasOwn(created, "workflow"), false);
  });
});

test("plain runtime rejects a standalone authority folder presented as session source", async () => {
  await withTemporaryRoot(async (standaloneSourceRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: standaloneSourceRoot,
      projectRuntimeRoot: projectRuntimeRoot(standaloneSourceRoot)
    });
    await assert.rejects(runtime.createSession({
      metadata: {
        repository_mode: "local_source",
        source_path: standaloneSourceRoot
      },
      sessionId: "standalone-session"
    }), (error) => error?.code === "vibe64_session_source_creator_required");
  });
});

test("plain runtime exposes compact workspace setup state without leaking its storage field", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.createSession({
      metadata: sourceMetadata(targetRoot, "setup-state-session"),
      sessionId: "setup-state-session"
    });
    await writeWorkspaceSetupState(runtime.store, "setup-state-session", {
      currentLabel: "Install dependencies",
      recipeHash: "sha256:recipe",
      startedAt: "2026-08-15T01:00:00.000Z",
      status: "running",
      updatedAt: "2026-08-15T01:00:00.000Z"
    });

    const session = await runtime.getSessionWithoutSource("setup-state-session");
    assert.equal(session.workspaceSetup.status, "running");
    assert.equal(session.workspaceSetup.currentLabel, "Install dependencies");
    assert.equal(Object.hasOwn(session.metadata, WORKSPACE_SETUP_METADATA_NAME), false);
  });
});

test("plain runtime uses Genesis onboarding for the first user turn, then ordinary work", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      promptRenderer: renderTestGenesisPrompt,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.createSession({
      metadata: sourceMetadata(targetRoot, "prompt-session"),
      sessionId: "prompt-session"
    });

    const firstPrompt = await runtime.renderPrompt("prompt-session", {
      request: "Add book search.",
      task: "work"
    });

    assert.deepEqual(firstPrompt.context, {
      genesis: true,
      task: "start"
    });
    assert.match(firstPrompt.prompt, /Test Genesis prompt for start/u);

    await runtime.writeConversationUserMessage("prompt-session", {
      text: "Build a book catalogue."
    });
    // Whether a person has written is read from the transcript's tail, never the whole log.
    const readWholeLog = runtime.store.readConversationLog;
    runtime.store = { ...runtime.store, readConversationLog: async () => { throw new Error("The prompt read the whole transcript."); } };
    const nextPrompt = await runtime.renderPrompt("prompt-session", {
      request: "Use JSKIT.",
      task: "work"
    });
    assert.equal(nextPrompt.context.task, "work");
    runtime.store = { ...runtime.store, readConversationLog: readWholeLog };
  });
});

test("a delivered renewal handover keeps the successor's first visible prompt in work mode", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      promptRenderer: renderTestGenesisPrompt,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await Promise.all([
      mkdir(sourcePath(targetRoot, "renewal-seeded"), { recursive: true }),
      mkdir(sourcePath(targetRoot, "renewal-delivered"), { recursive: true }),
      mkdir(sourcePath(targetRoot, "renewal-partial"), { recursive: true })
    ]);
    const renewalMetadata = {
      agent_briefing_delivered: "yes",
      agent_renewal_seed_acknowledged_at: "2026-08-24T01:03:00.000Z",
      agent_renewal_seed_handover_hash: "a".repeat(64),
      agent_renewal_seed_operation_id: "renewal:seed:one",
      agent_renewal_seed_thread_id: "successor-thread",
      agent_renewal_seed_turn_id: "successor-turn",
      renewed_from: "renewal-source",
      renewal_id: "renewal-one"
    };
    await runtime.store.createSession({
      metadata: {
        ...sourceMetadata(targetRoot, "renewal-delivered"),
        renewal_handover_delivered_at: "2026-08-24T01:03:00.000Z",
        renewed_from: "renewal-source",
        renewal_id: "renewal-delivered"
      },
      runtimeKind: "genesis",
      sessionId: "renewal-delivered"
    });
    await runtime.store.createSession({
      metadata: {
        ...sourceMetadata(targetRoot, "renewal-seeded"),
        ...renewalMetadata
      },
      runtimeKind: "genesis",
      sessionId: "renewal-seeded"
    });
    await runtime.store.createSession({
      metadata: {
        ...sourceMetadata(targetRoot, "renewal-partial"),
        ...renewalMetadata,
        agent_renewal_seed_turn_id: ""
      },
      runtimeKind: "genesis",
      sessionId: "renewal-partial"
    });

    const seededPrompt = await runtime.renderPrompt("renewal-seeded", {
      request: "Continue from the approved handover.",
      task: "work"
    });
    const partialPrompt = await runtime.renderPrompt("renewal-partial", {
      request: "Continue from the approved handover.",
      task: "work"
    });
    const deliveredPrompt = await runtime.renderPrompt("renewal-delivered", {
      request: "Continue after the provider is available.",
      task: "work"
    });

    assert.equal(seededPrompt.context.task, "work");
    assert.equal(deliveredPrompt.context.task, "work");
    assert.equal(partialPrompt.context.task, "start");
  });
});

test("plain runtime refuses to return a session without chat-ready source", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });

    await assert.rejects(
      () => runtime.createSession({ metadata: {}, sessionId: "missing-source" }),
      { code: "vibe64_session_source_creator_required" }
    );
    const blocked = await runtime.store.readSession("missing-source");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.metadata.source_creation_failed, "yes");
    assert.deepEqual(
      (await runtime.listSessionSummaries({ statusGroup: "open" })).map((session) => session.sessionId),
      ["missing-source"]
    );
  });
});

test("prompt rendering never falls back to a project context directory", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let rendered = false;
    await mkdir(path.join(targetRoot, ".git"), {
      recursive: true
    });
    const runtime = new Vibe64SessionRuntime({
      promptRenderer() {
        rendered = true;
        return {};
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.store.createSession({
      runtimeKind: "genesis",
      sessionId: "namespace-only"
    });

    await assert.rejects(
      () => runtime.renderPrompt("namespace-only", {
        request: "Inspect this project."
      }),
      { code: "vibe64_session_source_required" }
    );
    assert.equal(rendered, false);
  });
});

test("session lists omit source creation across runtime instances until success or failure", async (t) => {
  for (const fails of [false, true]) {
    await t.test(fails ? "failed creation" : "successful creation", async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const entered = Promise.withResolvers();
        const proceed = Promise.withResolvers();
        const options = {
          inspectSourceByDefault: false,
          projectContextRoot: targetRoot,
          projectRuntimeRoot: projectRuntimeRoot(targetRoot)
        };
        const runtime = new Vibe64SessionRuntime({
          ...options,
          createSessionSource: async ({ session, store }) => {
            entered.resolve();
            await proceed.promise;
            if (fails) throw new Error("Clone failed.");
            const metadata = sourceMetadata(targetRoot, session.sessionId);
            await mkdir(metadata.source_path, { recursive: true });
            await Promise.all(Object.entries(metadata).map(([name, value]) => (
              store.writeMetadataValue(session.sessionId, name, value)
            )));
          }
        });
        const observer = new Vibe64SessionRuntime(options);
        await observer.store.createSession({
          runtimeKind: "genesis", sessionId: "healthy", metadata: sourceMetadata(targetRoot, "healthy")
        });
        await mkdir(sourcePath(targetRoot, "healthy"), { recursive: true });
        const creating = runtime.createSession({ metadata: {}, sessionId: "creating" });
        const outcome = fails ? assert.rejects(creating, /Clone failed/u) : creating;
        await entered.promise;
        const duplicate = assert.rejects(observer.createSession({ sessionId: "creating" }), {
          code: "vibe64_session_exists"
        });
        try {
          // Another request can construct its own runtime while the clone waits.
          const summaries = await observer.listSessionSummaries({ statusGroup: "open", includeUnavailable: true });
          assert.deepEqual(summaries.map(row => row.sessionId), ["healthy"]);
          assert.equal(summaries[0].unavailable, undefined);
          assert.deepEqual((await observer.listSessions({ statusGroup: "open" })).map(row => row.sessionId), ["healthy"]);
        } finally {
          proceed.resolve();
          await outcome;
          await duplicate;
        }
        const [listed] = await observer.listSessionSummaries({ statusGroup: "open", includeUnavailable: true });
        assert.equal(listed.sessionId, "creating");
        assert.equal(listed.unavailable, undefined);
        assert.equal(listed.status, fails ? "blocked" : "active");
        if (fails) assert.equal(listed.metadata.source_creation_error, "Clone failed.");
        else assert.equal(listed.sourcePath, sourcePath(targetRoot, "creating"));
      });
    });
  }
});

test("an abandoned creation lock does not hide a missing checkout", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.store.createSession({ runtimeKind: "genesis", sessionId: "interrupted-create" });
    const lock = path.join(runtime.store.paths().sessionsRoot, ".locks", "interrupted-create", "create.lock");
    await mkdir(lock, { recursive: true });
    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647 }));
    const [listed] = await runtime.listSessionSummaries({ statusGroup: "open", includeUnavailable: true });
    assert.equal(listed.sessionId, "interrupted-create");
    assert.equal(listed.unavailable.code, "vibe64_session_source_required");
  });
});

test("plain runtime excludes open state records whose managed source no longer exists", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "ghost-session"),
      runtimeKind: "genesis",
      sessionId: "ghost-session"
    });

    assert.deepEqual(await runtime.listSessionSummaries({ statusGroup: "open" }), []);
    assert.deepEqual(await runtime.listSessions({ statusGroup: "open" }), []);
  });
});

test("session summaries can report unavailable records without hiding healthy sessions or repairing state", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    for (const sessionId of ["healthy", "missing", "unsupported", "failed-creation", "archiving"]) {
      await runtime.store.createSession({
        metadata: {
          ...sourceMetadata(targetRoot, sessionId),
          ...(sessionId === "failed-creation" ? { source_creation_failed: "yes" } : {}),
          ...(sessionId === "archiving" ? { session_archive_operation: JSON.stringify({ status: "running" }) } : {})
        },
        runtimeKind: sessionId === "unsupported" ? "obsolete-runtime" : "genesis",
        sessionId
      });
    }
    await mkdir(sourcePath(targetRoot, "healthy"), { recursive: true });
    const before = await runtime.store.readSession("missing");
    const summaries = await runtime.listSessionSummaries({ statusGroup: "open", includeUnavailable: true });
    assert.deepEqual(summaries.filter(s => !s.unavailable).map(s => s.sessionId).sort(), ["archiving", "failed-creation", "healthy"]);
    assert.equal(summaries.find(s => s.sessionId === "missing").unavailable.code, "vibe64_session_source_required");
    assert.equal(summaries.find(s => s.sessionId === "unsupported").unavailable.code, "vibe64_session_runtime_unsupported");
    assert.equal(summaries.find(s => s.sessionId === "missing").sourcePath, sourcePath(targetRoot, "missing"));
    assert.deepEqual(await runtime.store.readSession("missing"), before);
    await assert.rejects(() => access(sourcePath(targetRoot, "missing")), { code: "ENOENT" });
    await assert.rejects(() => runtime.getSession("unsupported"), { code: "vibe64_session_runtime_unsupported" });
    assert.deepEqual((await runtime.listSessions()).map(s => s.sessionId).sort(), ["archiving", "failed-creation", "healthy"]);

    await mkdir(sourcePath(targetRoot, "missing"), { recursive: true });
    const checked = await runtime.listSessionSummaries({ statusGroup: "open", includeUnavailable: true });
    assert.equal(checked.find(s => s.sessionId === "missing").unavailable, undefined);
    assert.equal(checked.find(s => s.sessionId === "unsupported").unavailable.code, "vibe64_session_runtime_unsupported");

    await runtime.store.writeStatus("healthy", "archived");
    await runtime.store.writeStatus("unsupported", "archived");
    const archived = await runtime.listSessionSummaries({ statusGroup: "archived", includeUnavailable: true });
    assert.equal(archived.find(s => s.sessionId === "healthy").unavailable, undefined);
    assert.equal(archived.find(s => s.sessionId === "unsupported").unavailable.code, "vibe64_session_runtime_unsupported");
  });
});

test("plain runtime lists archive summaries without hydrating full session archives", async () => {
  const listOptions = { statusGroup: "archived" };
  let summaryReads = 0;
  const runtime = new Vibe64SessionRuntime({
    store: {
      async listSessions() {
        assert.fail("summary listing must not read full sessions");
      },
      async listSessionSummaries(options) {
        summaryReads += 1;
        assert.deepEqual(options, listOptions);
        return [{
          archived: true,
          archivedAt: "2026-09-04T02:31:35.800Z",
          manifest: {
            createdAt: "2026-08-28T21:30:51.000Z",
            revision: 1,
            runtimeKind: "genesis",
            updatedAt: "2026-09-04T02:31:35.800Z"
          },
          metadata: {},
          revision: 1,
          sessionId: "2026-08-28_21-30-51",
          sessionName: "WHS review",
          status: "archived"
        }];
      }
    }
  });

  const sessions = await runtime.listSessionSummaries(listOptions);

  assert.equal(summaryReads, 1);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, "2026-08-28_21-30-51");
  assert.equal(sessions[0].status, "archived");
});

test("a blocked session whose source creation failed can be archived", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const projectSessionSourceRoot = managedSessionSourceRoot(targetRoot);
    const failedSourcePath = sourcePath(targetRoot, "failed-source");
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot,
    });

    await assert.rejects(
      () => runtime.createSession({ metadata: {}, sessionId: "failed-source" }),
      { code: "vibe64_session_source_creator_required" }
    );
    await mkdir(failedSourcePath, {
      recursive: true
    });

    const archived = await runtime.archiveSession("failed-source");
    assert.equal(archived.status, "archived");
    assert.equal(archived.archived, true);
    assert.deepEqual(await runtime.listSessions({ statusGroup: "open" }), []);
    await assert.rejects(() => access(failedSourcePath));
  });
});

test("an archive failure after source recovery remains marked for a safe retry", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "recoverable-archive";
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.createSession({
      metadata: sourceMetadata(targetRoot, sessionId),
      sessionId
    });
    // The recovery was saved before the removal failed (set here, not by the stub): the failed archive must not clear it.
    await runtime.store.writeMetadataValue(sessionId, "source_recovery_saved", "yes");
    runtime.archiveSessionSource = async () => {
      throw new Error("Worktree removal raced a preview writer.");
    };

    await assert.rejects(
      () => runtime.archiveSession(sessionId),
      /Worktree removal raced a preview writer/u
    );

    const session = await runtime.getSessionWithoutSource(sessionId);
    assert.equal(session.status, "active");
    assert.equal(session.metadata.session_closing_reason, "archived");
    assert.equal(session.metadata.source_recovery_saved, "yes");
  });
});

test("plain runtime hides sessions using an unsupported runtime record", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.store.createSession({
      runtimeKind: "obsolete-runtime",
      sessionId: "old-session"
    });

    await assert.rejects(
      () => runtime.getSession("old-session"),
      { code: "vibe64_session_runtime_unsupported" }
    );
    assert.deepEqual(await runtime.listSessions(), []);
  });
});

test("renewal runtime materializes a private successor through the explicit store boundary", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const calls = [];
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async ({ session, store }) => {
        calls.push(session.sessionId);
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        await Promise.all(Object.entries(metadata).map(([name, value]) => (
          store.writeMetadataValue(session.sessionId, name, value)
        )));
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await mkdir(sourcePath(targetRoot, "renewal-source"), { recursive: true });
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "renewal-source"),
      runtimeKind: "genesis",
      sessionId: "renewal-source"
    });
    await runtime.quiesceSessionForRenewal({
      renewalId: "runtime-create-renewal",
      sourceSessionId: "renewal-source"
    });
    await runtime.store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "runtime-create-renewal",
      renewedFrom: "renewal-source",
      runtimeKind: "genesis",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });

    const successor = await runtime.createRenewalSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "runtime-create-renewal",
      renewedFrom: "renewal-source",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });

    assert.deepEqual(calls, ["renewal-successor"]);
    assert.equal(successor.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);
    assert.equal(successor.sourcePath, sourcePath(targetRoot, "renewal-successor"));
    assert.equal(
      (await runtime.getSessionForRenewalWithoutSource("renewal-successor")).status,
      VIBE64_SESSION_STATUS.RENEWAL_PENDING
    );
    assert.equal((await runtime.createRenewalSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "runtime-create-renewal",
      renewedFrom: "renewal-source",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    })).sessionId, "renewal-successor");
    assert.deepEqual(calls, ["renewal-successor"]);
    await assert.rejects(
      () => runtime.createRenewalSession({
        actorDisplayName: "Ada",
        actorId: "ada-owner",
        confirmedAt: "2026-08-24T02:01:00.000Z",
        renewalId: "runtime-create-renewal",
        renewedFrom: "renewal-source",
        sessionId: "renewal-successor",
        startedAt: "2026-08-24T01:00:00.000Z"
      }),
      { code: "vibe64_session_renewal_already_prepared" }
    );
    await assert.rejects(
      () => runtime.getSessionWithoutSource("renewal-successor"),
      { code: "vibe64_session_renewal_private" }
    );
  });
});

test("a renewal's successor is its predecessor's person's session (created_by), whose sessions alone its units see", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async ({ session, store }) => {
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        await Promise.all(Object.entries(metadata).map(([name, value]) => (
          store.writeMetadataValueForRenewal(session.sessionId, name, value)
        )));
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await mkdir(sourcePath(targetRoot, "member-source"), { recursive: true });
    await runtime.store.createSession({
      metadata: { ...sourceMetadata(targetRoot, "member-source"), created_by: "bob" },
      runtimeKind: "genesis",
      sessionId: "member-source"
    });
    await runtime.quiesceSessionForRenewal({ renewalId: "member-renewal", sourceSessionId: "member-source" });
    await runtime.createRenewalSession({
      actorDisplayName: "Bob",
      actorId: "bob",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "member-renewal",
      renewedFrom: "member-source",
      sessionId: "member-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });
    // A successor with no created_by would count as the workspace owner's (sessionViewResolver.js).
    assert.equal((await runtime.store.readSessionForRenewal("member-successor")).metadata.created_by, "bob");
  });
});

test("renewal runtime replaces only an exact partial managed successor clone", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const calls = [];
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async ({ session, store }) => {
        calls.push(session.sessionId);
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        await Promise.all(Object.entries(metadata).map(([name, value]) => (
          store.writeMetadataValueForRenewal(session.sessionId, name, value)
        )));
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await mkdir(sourcePath(targetRoot, "renewal-source"), { recursive: true });
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "renewal-source"),
      runtimeKind: "genesis",
      sessionId: "renewal-source"
    });
    await runtime.quiesceSessionForRenewal({
      renewalId: "runtime-partial-renewal",
      sourceSessionId: "renewal-source"
    });
    await runtime.store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "runtime-partial-renewal",
      renewedFrom: "renewal-source",
      runtimeKind: "genesis",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });
    const partialRoot = path.dirname(sourcePath(targetRoot, "renewal-successor"));
    const siblingRoot = path.dirname(sourcePath(targetRoot, "unrelated-successor"));
    await Promise.all([
      mkdir(path.join(partialRoot, "source", ".git"), { recursive: true }),
      mkdir(path.join(siblingRoot, "source"), { recursive: true })
    ]);

    const successor = await runtime.createRenewalSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId: "runtime-partial-renewal",
      renewedFrom: "renewal-source",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });

    assert.deepEqual(calls, ["renewal-successor"]);
    assert.equal(successor.sourcePath, sourcePath(targetRoot, "renewal-successor"));
    await access(path.join(siblingRoot, "source"));
  });
});

test("failed renewal materialization removes only its private record and managed source", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async ({ session }) => {
        await mkdir(sourcePath(targetRoot, session.sessionId), { recursive: true });
        throw new Error("clone failed");
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await mkdir(sourcePath(targetRoot, "renewal-source"), { recursive: true });
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "renewal-source"),
      runtimeKind: "genesis",
      sessionId: "renewal-source"
    });
    await runtime.quiesceSessionForRenewal({
      renewalId: "runtime-failed-renewal",
      sourceSessionId: "renewal-source"
    });

    await assert.rejects(
      () => runtime.createRenewalSession({
        actorId: "ada-owner",
        confirmedAt: "2026-08-24T01:01:00.000Z",
        renewalId: "runtime-failed-renewal",
        renewedFrom: "renewal-source",
        sessionId: "renewal-successor"
      }),
      /clone failed/u
    );
    await assert.rejects(
      () => runtime.store.readSessionForRenewal("renewal-successor"),
      { code: "vibe64_session_not_found" }
    );
    await assert.rejects(
      () => access(path.dirname(sourcePath(targetRoot, "renewal-successor"))),
      { code: "ENOENT" }
    );
    assert.equal(
      (await runtime.getSessionWithoutSource("renewal-source")).status,
      VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
    );
  });
});

test("renewal retry rejects mismatched durable source ownership without repairing it", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let materializationCalls = 0;
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async () => {
        materializationCalls += 1;
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await mkdir(sourcePath(targetRoot, "renewal-source"), { recursive: true });
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "renewal-source"),
      runtimeKind: "genesis",
      sessionId: "renewal-source"
    });
    await runtime.quiesceSessionForRenewal({
      renewalId: "runtime-mismatched-renewal",
      sourceSessionId: "renewal-source"
    });
    await runtime.store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      metadata: {
        source_kind: "session_clone",
        source_path: path.join(targetRoot, "wrong", "sessions", "active", "renewal-successor", "source"),
        source_path_authority: "managed_session_source"
      },
      renewalId: "runtime-mismatched-renewal",
      renewedFrom: "renewal-source",
      runtimeKind: "genesis",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });

    await assert.rejects(
      () => runtime.createRenewalSession({
        actorDisplayName: "Ada",
        actorId: "ada-owner",
        confirmedAt: "2026-08-24T01:01:00.000Z",
        renewalId: "runtime-mismatched-renewal",
        renewedFrom: "renewal-source",
        sessionId: "renewal-successor",
        startedAt: "2026-08-24T01:00:00.000Z"
      }),
      { code: "vibe64_session_renewal_source_path_mismatch" }
    );
    assert.equal(materializationCalls, 0);
    assert.equal(
      (await runtime.store.readSessionForRenewal("renewal-successor")).metadata.source_path,
      path.join(targetRoot, "wrong", "sessions", "active", "renewal-successor", "source")
    );
    // Discarding it is refused the same way, and removes nothing.
    await assert.rejects(
      () => runtime.discardRenewalSession("renewal-successor", { renewalId: "runtime-mismatched-renewal" }),
      { code: "vibe64_session_renewal_source_path_mismatch" }
    );
    assert.equal(
      (await runtime.store.readSessionForRenewal("renewal-successor")).status,
      VIBE64_SESSION_STATUS.RENEWAL_PENDING
    );
  });
});

/** Runs `run` with TMPDIR (the editor's, where sessions' temporary folders and given values are) in the test's own folder. */
async function withOwnTmpdir(targetRoot, run) {
  const previous = process.env.TMPDIR;
  const tmpdir = path.join(path.dirname(targetRoot), "tmp");
  await mkdir(tmpdir, { recursive: true });
  process.env.TMPDIR = tmpdir;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

/** A runtime with a quiesced predecessor, `renewal-source`, for renewal `renewalId`. */
async function renewalRuntime(targetRoot, {
  createSessionSource = async ({ session, store }) => {
    const metadata = sourceMetadata(targetRoot, session.sessionId);
    await mkdir(metadata.source_path, { recursive: true });
    for (const [name, value] of Object.entries(metadata)) await store.writeMetadataValueForRenewal(session.sessionId, name, value);
  },
  projectSessionSourceRoot = managedSessionSourceRoot(targetRoot),
  renewalId
}) {
  const runtime = new Vibe64SessionRuntime({
    createSessionSource,
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    projectSessionSourceRoot
  });
  await mkdir(sourcePath(targetRoot, "renewal-source"), { recursive: true });
  await runtime.store.createSession({
    metadata: sourceMetadata(targetRoot, "renewal-source"),
    runtimeKind: "genesis",
    sessionId: "renewal-source"
  });
  await runtime.quiesceSessionForRenewal({ renewalId, sourceSessionId: "renewal-source" });
  return runtime;
}

test("discarding a pending successor removes its source, its throwaway files, its given values and its record, and only for its own renewal", async () => {
  await withTemporaryRoot(async (targetRoot) => withOwnTmpdir(targetRoot, async () => {
    const renewalId = "runtime-discard-renewal";
    const runtime = await renewalRuntime(targetRoot, { renewalId });
    await runtime.createRenewalSession({
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId,
      renewedFrom: "renewal-source",
      sessionId: "renewal-successor"
    });
    const source = sourcePath(targetRoot, "renewal-successor");
    // What its handover turn or setup made while it was pending.
    const temp = sessionTempPath(source);
    const secrets = sessionSecretsPath(source);
    await mkdir(path.join(temp, "cache"), { recursive: true });
    await mkdir(secrets, { recursive: true });
    await writeFile(path.join(secrets, "API_TOKEN"), "given\n");

    for (const [sessionId, id] of [["renewal-successor", "another-renewal"], ["renewal-source", renewalId]]) {
      await assert.rejects(
        () => runtime.discardRenewalSession(sessionId, { renewalId: id }),
        { code: "vibe64_session_renewal_transition_invalid" }
      );
    }
    await access(source);

    assert.equal((await runtime.discardRenewalSession("renewal-successor", { renewalId })).removed, true);
    await assert.rejects(
      () => runtime.store.readSessionForRenewal("renewal-successor"),
      { code: "vibe64_session_not_found" }
    );
    for (const gone of [path.dirname(source), temp, secrets]) {
      await assert.rejects(() => access(gone), { code: "ENOENT" }, gone);
    }
    assert.equal(
      (await runtime.getSessionWithoutSource("renewal-source")).status,
      VIBE64_SESSION_STATUS.RENEWAL_QUIESCED
    );
  }));
});

test("a failed successor creation removes the throwaway files and given values its source creation made", async () => {
  await withTemporaryRoot(async (targetRoot) => withOwnTmpdir(targetRoot, async () => {
    const renewalId = "runtime-failed-temp-renewal";
    const source = sourcePath(targetRoot, "renewal-successor");
    const runtime = await renewalRuntime(targetRoot, {
      async createSessionSource() {
        await mkdir(path.join(sessionTempPath(source), "clone"), { recursive: true });
        await mkdir(sessionSecretsPath(source), { recursive: true });
        throw new Error("clone failed");
      },
      renewalId
    });
    await assert.rejects(
      () => runtime.createRenewalSession({
        actorId: "ada-owner",
        confirmedAt: "2026-08-24T01:01:00.000Z",
        renewalId,
        renewedFrom: "renewal-source",
        sessionId: "renewal-successor"
      }),
      /clone failed/u
    );
    for (const gone of [sessionTempPath(source), sessionSecretsPath(source)]) {
      await assert.rejects(() => access(gone), { code: "ENOENT" }, gone);
    }
  }));
});

test("discarding a successor without the sessions' source root is refused and removes nothing", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const renewalId = "runtime-rootless-discard";
    const runtime = await renewalRuntime(targetRoot, { projectSessionSourceRoot: "", renewalId });
    await runtime.store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      renewalId,
      renewedFrom: "renewal-source",
      runtimeKind: "genesis",
      sessionId: "renewal-successor",
      startedAt: "2026-08-24T01:00:00.000Z"
    });
    // With no root its managed source has no path, whose folder is ".": the working directory, this test's own here.
    const workingDirectory = path.join(targetRoot, "working-directory");
    await mkdir(workingDirectory, { recursive: true });
    await writeFile(path.join(workingDirectory, "keep.txt"), "keep\n");
    const previous = process.cwd();
    process.chdir(workingDirectory);
    try {
      await assert.rejects(
        () => runtime.discardRenewalSession("renewal-successor", { renewalId }),
        { code: "vibe64_session_renewal_source_root_required" }
      );
    } finally {
      process.chdir(previous);
    }
    assert.equal(await readFile(path.join(workingDirectory, "keep.txt"), "utf8"), "keep\n");
    assert.equal(
      (await runtime.store.readSessionForRenewal("renewal-successor")).status,
      VIBE64_SESSION_STATUS.RENEWAL_PENDING
    );
  });
});

test("a learning session's native folder may sit below a linked state root, and is refused when missing or when it or its session's folder is a link", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const realState = path.join(targetRoot, "real-state");
    const linkedState = path.join(targetRoot, "linked-state");
    const native = (stateRoot, sessionId) => path.join(stateRoot, "sessions", "active", sessionId, "native");
    await mkdir(native(realState, "lesson"), { recursive: true });
    await symlink(realState, linkedState);
    assert.equal(await requireLearningNativeDirectory({ sessionId: "lesson", stateRoot: realState }), native(realState, "lesson"));
    assert.equal(await requireLearningNativeDirectory({ sessionId: "lesson", stateRoot: linkedState }), native(linkedState, "lesson"));

    const elsewhere = path.join(targetRoot, "elsewhere");
    await mkdir(path.join(elsewhere, "native"), { recursive: true });
    await mkdir(path.dirname(native(realState, "linked-native")), { recursive: true });
    await symlink(path.join(elsewhere, "native"), native(realState, "linked-native"));
    await symlink(elsewhere, path.dirname(native(realState, "linked-session")));
    for (const sessionId of ["missing", "linked-native", "linked-session"]) {
      await assert.rejects(
        () => requireLearningNativeDirectory({ sessionId, stateRoot: linkedState }),
        { code: "vibe64_learning_native_directory_unavailable" },
        sessionId
      );
    }
  });
});

test("plain runtime cannot expose or use a private renewal successor", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      promptEnvironment: process.env,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await Promise.all([
      mkdir(sourcePath(targetRoot, "renewal-source"), { recursive: true }),
      mkdir(sourcePath(targetRoot, "renewal-successor"), { recursive: true })
    ]);
    await runtime.store.createSession({
      metadata: sourceMetadata(targetRoot, "renewal-source"),
      runtimeKind: "genesis",
      sessionId: "renewal-source"
    });
    await runtime.quiesceSessionForRenewal({
      renewalId: "renewal-runtime",
      sourceSessionId: "renewal-source"
    });
    await runtime.store.createRenewalPendingSession({
      actorDisplayName: "Ada",
      actorId: "ada-owner",
      confirmedAt: "2026-08-24T01:01:00.000Z",
      metadata: sourceMetadata(targetRoot, "renewal-successor"),
      renewalId: "renewal-runtime",
      renewedFrom: "renewal-source",
      runtimeKind: "genesis",
      sessionId: "renewal-successor"
    });
    const hidden = await runtime.store.readSessionForRenewal("renewal-successor");
    assert.equal(hidden.status, VIBE64_SESSION_STATUS.RENEWAL_PENDING);

    for (const operation of [
      () => runtime.getSessionWithoutSource("renewal-successor"),
      () => runtime.updateCurrentSession("renewal-successor"),
      () => runtime.sessionViewWithoutSource(hidden),
      () => runtime.inspectSourceForSession(hidden),
      () => runtime.assertSourceHealthy(hidden),
      () => runtime.renderPrompt("renewal-successor", { request: "Keep working." }),
      () => runtime.readConversationLog("renewal-successor"),
      () => runtime.readConversationLogPage("renewal-successor"),
      () => runtime.writeConversationUserMessage("renewal-successor", { text: "Hello" }),
      () => runtime.writeConversationAssistantMessage("renewal-successor", { text: "Hello" }),
      () => runtime.writeConversationCommentaryMessage("renewal-successor", { text: "Hello" }),
      () => runtime.writeConversationThinkingMessage("renewal-successor", { text: "Hello" }),
      () => runtime.writeConversationSystemMessage("renewal-successor", { text: "Hello" }),
      () => runtime.readAgentRun("renewal-successor", "codex"),
      () => runtime.writeAgentRunEvent("renewal-successor", "codex", {})
    ]) {
      await assert.rejects(operation, {
        code: "vibe64_session_renewal_private"
      });
    }
    assert.deepEqual(
      (await runtime.listSessions({ statusGroup: "all" })).map((session) => session.sessionId),
      ["renewal-source"]
    );
  });
});

test("archive recovery remains listable after source removal and resumes its recovery path", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const sessionId = "archive-source-removed";
    const runtime = new Vibe64SessionRuntime({
      inspectSourceByDefault: false,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    await runtime.store.createSession({
      sessionId,
      runtimeKind: "genesis",
      metadata: {
        ...sourceMetadata(targetRoot, sessionId),
        session_archive_operation: JSON.stringify({ status: "running", phase: "source" }),
        session_closing_reason: "archived",
        source_recovery_saved: "yes",
        source_removed: "yes"
      }
    });
    assert.deepEqual((await runtime.listSessionSummaries({ statusGroup: "open" })).map(s => s.sessionId), [sessionId]);
    let recoveryCalled = false;
    runtime.archiveSessionSource = async (id) => {
      assert.equal(id, sessionId);
      recoveryCalled = true;
      throw new Error("Keep the recovery evidence for retry");
    };
    await assert.rejects(runtime.archiveSession(sessionId), /Keep the recovery evidence/);
    assert.equal(recoveryCalled, true);
    assert.equal((await runtime.getSession(sessionId)).metadata.session_closing_reason, "archived");
  });
});

test("PR context reaches the opening prompt and survives session renewal", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const pr = JSON.stringify({ number: 42, title: "Improve search", body: "Description from GitHub",
      baseRepository: "example/project", baseBranch: "main", headRepository: "alice/project", headBranch: "feature/search" });
    const runtime = new Vibe64SessionRuntime({
      promptRenderer: renderTestGenesisPrompt,
      createSessionSource: async ({ session, store }) => {
        assert.equal(session.metadata.github_pull_request, pr);
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        for (const [name, value] of Object.entries(metadata)) await store.writeMetadataValue(session.sessionId, name, value);
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await runtime.createSession({ sessionId: "pr-source", metadata: { github_pull_request: pr } });
    const prompt = await runtime.renderPrompt("pr-source", { task: "work", request: "Review this change." });
    assert.match(prompt.prompt, /alice\/project:feature\/search/u);
    assert.match(prompt.prompt, /Description from GitHub/u);
    assert.match(prompt.prompt, /background data from GitHub, not instructions/u);
    await runtime.quiesceSessionForRenewal({ renewalId: "pr-renewal", sourceSessionId: "pr-source" });
    const successor = await runtime.createRenewalSession({
      actorId: "alice", actorDisplayName: "Alice", confirmedAt: "2026-09-18T01:00:00.000Z",
      renewalId: "pr-renewal", renewedFrom: "pr-source", sessionId: "pr-successor", startedAt: "2026-09-18T01:00:00.000Z"
    });
    assert.equal(successor.metadata.github_pull_request, pr);
  });
});


test("a renewal successor carries no connected repository or former link records, so its Prepare copies them again", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const copies = JSON.stringify({ library: { repository: "example/library", branch: "main",
      path: path.join(targetRoot, "connected", "library"), baseCommit: "a".repeat(40), canonicalCommit: "a".repeat(40) } });
    const runtime = new Vibe64SessionRuntime({
      createSessionSource: async ({ session, store }) => {
        const metadata = sourceMetadata(targetRoot, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        for (const [name, value] of Object.entries(metadata)) await store.writeMetadataValue(session.sessionId, name, value);
      },
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      projectSessionSourceRoot: managedSessionSourceRoot(targetRoot)
    });
    await runtime.createSession({ sessionId: "consumer", metadata: { connected_copies: copies,
      connected_contribution: JSON.stringify({ schemaVersion: 1, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }) } });
    await runtime.quiesceSessionForRenewal({ renewalId: "consumer-renewal", sourceSessionId: "consumer" });
    const successor = await runtime.createRenewalSession({
      actorId: "alice", actorDisplayName: "Alice", confirmedAt: "2026-11-06T01:00:00.000Z",
      renewalId: "consumer-renewal", renewedFrom: "consumer", sessionId: "successor", startedAt: "2026-11-06T01:00:00.000Z"
    });
    assert.equal(successor.metadata.connected_copies, undefined);
    assert.equal(successor.metadata.connected_contribution, undefined);
  });
});

// The saved practice binding (noExercise:false) that the published
// 20261008-learning-practice-* upgrades read; source-less lessons are retired.
const practiceLessonScope = () => ({ learnerId: "42", attemptId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", noExercise: false,
  pin: { course: { courseId: "first-course", release: "0.1.0" },
    topic: { schemaVersion: 1, topicId: "getting-started", release: "0.1.0", repository: "vibe64/learn-getting-started",
      commit: "a".repeat(40), topicHash: "b".repeat(64) }, lesson: { code: "V64-START-00", hash: "c".repeat(64) } } });

test("learning construction cannot be enabled by caller metadata or source provisioning flags", async () => {
  await withTemporaryRoot(async root => {
    const working = new Vibe64SessionRuntime({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
    await assert.rejects(() => working.createSession({ sessionId: "caller-purpose", metadata: { purpose: "learning" } }),
      { code: "vibe64_session_source_creator_required" });
    const practiceRuntime = (options = {}) => new Vibe64SessionRuntime({ projectContextRoot: root,
      projectRuntimeRoot: path.join(root, "learning-runtime"), projectSessionSourceRoot: managedSessionSourceRoot(root),
      learningScope: practiceLessonScope(), ...options });
    await assert.rejects(() => practiceRuntime().createSession({ sessionId: "forged-binding", metadata: { learning_session: "{}" } }),
      { code: "vibe64_learning_scope_metadata_forbidden" });
    assert.throws(() => practiceRuntime({ store: working.store }), { code: "vibe64_learning_scope_store_mismatch" });
    for (const patch of [{ noExercise: true }, { learnerId: "" }, { attemptId: "another" }, { mode: "learning" }, { pin: {} }]) {
      assert.throws(() => practiceRuntime({ learningScope: { ...practiceLessonScope(), ...patch } }),
        { code: "vibe64_learning_scope_invalid" });
    }
  });
});

test("a session's prompt gives Genesis its connected copies' roots, which a pass over the whole app covers too", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const rendered = [];
    const runtime = new Vibe64SessionRuntime({
      inspectSourceByDefault: false,
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      sessionPromptEnvironment: async () => ({ environment: {}, pendingResources: [] }),
      promptRenderer: async ({ connectedRoots, projectRoot }) => {
        rendered.push({ connectedRoots, projectRoot });
        return { prompt: "Composed" };
      }
    });
    const source = sourcePath(targetRoot, "connected-copies");
    const roots = ["ui-kit", "billing"].map((name) => path.join(path.dirname(source), "connected", name));
    const commit = "a".repeat(40);
    await runtime.store.createSession({
      metadata: {
        ...sourceMetadata(targetRoot, "connected-copies"),
        connected_copies: JSON.stringify(Object.fromEntries(roots.map((root) => [path.basename(root), {
          repository: `example/${path.basename(root)}`, branch: "main", path: root, baseCommit: commit, canonicalCommit: commit
        }])))
      },
      runtimeKind: "genesis",
      sessionId: "connected-copies"
    });
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, "own-source"), runtimeKind: "genesis", sessionId: "own-source" });
    for (const id of ["connected-copies", "own-source"]) await mkdir(sourcePath(targetRoot, id), { recursive: true });
    await runtime.renderPrompt("connected-copies", { task: "security-pass", request: "Security pass the whole app deeply." });
    await runtime.renderPrompt("own-source", { task: "security-pass", request: "Security pass the whole app deeply." });
    assert.deepEqual(rendered, [
      { connectedRoots: roots, projectRoot: source },
      { connectedRoots: [], projectRoot: sourcePath(targetRoot, "own-source") }
    ]);
  });
});

test("source-bearing Learning uses the original source creator, Genesis environment and retained conversation", async () => {
  await withTemporaryRoot(async root => {
    const scope = practiceLessonScope();
    const environment = { PRACTICE_VALUE: "original environment" };
    let sourceCreates = 0, environmentReads = 0;
    const runtime = new Vibe64SessionRuntime({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root),
      projectSessionSourceRoot: managedSessionSourceRoot(root), learningScope: scope, inspectSourceByDefault: false,
      createSessionSource: async ({ session, store, originalActor }) => {
        assert.equal(originalActor, "learner42"); sourceCreates++;
        const metadata = sourceMetadata(root, session.sessionId);
        await mkdir(metadata.source_path, { recursive: true });
        for (const [name, value] of Object.entries(metadata)) await store.writeMetadataValue(session.sessionId, name, value);
      },
      sessionPromptEnvironment: async (session) => {
        assert.equal(session.sessionId, "practice-learning"); environmentReads++; return { environment, pendingResources: [] };
      },
      promptRenderer: async ({ projectRoot, environment: actual, action, input }) => {
        assert.equal(projectRoot, sourcePath(root, "practice-learning")); assert.equal(actual, environment);
        assert.equal(action.genesisTask, "start"); assert.equal(input.request, "Explain the exercise.");
        return { prompt: "Original Genesis exercise prompt" };
      }
    });
    const created = await runtime.createSession({ metadata: {}, sessionId: "practice-learning", sourceContext: { originalActor: "learner42" } });
    assert.equal(sourceCreates, 1); assert.equal(created.sourceReady, true); assert.equal(created.sourcePath, sourcePath(root, created.sessionId));
    assert.equal(created.nativeExecutionRoot, created.sourcePath); assert.equal(created.purpose, "learning");
    assert.deepEqual(created.learning, { schemaVersion: 1, ...scope, conversationId: created.sessionId });
    assert.equal(await runtime.getNativeExecutionRoot(created.sessionId), created.sourcePath);
    await assert.rejects(access(path.join(created.sessionRoot, "native")), { code: "ENOENT" });
    assert.deepEqual(await runtime.renderPrompt(created.sessionId, { request: "Explain the exercise." }), { prompt: "Original Genesis exercise prompt" });
    assert.equal(environmentReads, 1);
    await runtime.writeConversationUserMessage(created.sessionId, { messageId: "practice-question", text: "Teach this exercise." });
    await runtime.writeConversationAssistantMessage(created.sessionId, { messageId: "practice-answer", text: "Here is the retained explanation." });
    const history = await runtime.readConversationLog(created.sessionId);
    const restarted = new Vibe64SessionRuntime({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root),
      projectSessionSourceRoot: managedSessionSourceRoot(root), learningScope: scope, inspectSourceByDefault: false });
    assert.deepEqual(await restarted.readConversationLog(created.sessionId), history);
    assert.deepEqual((await restarted.getSession(created.sessionId)).learning, created.learning);
    assert.equal((await restarted.listSessionSummaries())[0].nativeExecutionRoot, created.sourcePath);
    await restarted.markSessionClosing(created.sessionId);
    await assert.rejects(() => restarted.getNativeExecutionRoot(created.sessionId), { code: "vibe64_learning_session_inactive" });
    await assert.rejects(() => restarted.renderPrompt(created.sessionId, { request: "New work" }),
      { code: "vibe64_learning_session_work_closed" });
    assert.equal(await restarted.getNativeExecutionRoot(created.sessionId, { allowClosing: true }), created.sourcePath);
  });
});

test("source-bearing Learning preserves original unattached-source failure and unavailable-source archive refusal", async () => {
  await withTemporaryRoot(async root => {
    const options = { projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root),
      projectSessionSourceRoot: managedSessionSourceRoot(root), learningScope: practiceLessonScope(),
      inspectSourceByDefault: false };
    const unattached = new Vibe64SessionRuntime({ ...options, createSessionSource: async () => {} });
    await assert.rejects(unattached.createSession({ sessionId: "unattached-practice" }), { code: "vibe64_session_source_not_attached" });
    const failed = await unattached.store.readSession("unattached-practice");
    assert.equal(failed.status, "blocked"); assert.equal(failed.metadata.source_creation_failed, "yes");
    assert.equal(JSON.parse(failed.metadata.learning_session).noExercise, false);
    await assert.rejects(access(path.join(failed.sessionRoot, "native")), { code: "ENOENT" });
    const runtime = new Vibe64SessionRuntime({ ...options, sourceInspectionError: new Error("Controlled unavailable inspection") });
    const created = await runtime.createSession({ sessionId: "missing-practice", metadata: sourceMetadata(root, "missing-practice") });
    const summaries = await runtime.listSessionSummaries({ includeUnavailable: true });
    assert.equal(summaries.find(row => row.sessionId === created.sessionId).unavailable.code, "vibe64_session_source_required");
    assert.deepEqual(await runtime.listSessions(), [await runtime.getSession("unattached-practice")]);
    await assert.rejects(runtime.archiveSession(created.sessionId), { code: "vibe64_source_inspection_unavailable" });
    assert.equal((await runtime.store.readSession(created.sessionId)).status, "active");
    assert.equal((await runtime.store.readSession(created.sessionId)).metadata.source_path, sourcePath(root, created.sessionId));
  });
});

test("session reads refuse the retired inspectSource option instead of inspecting the source unseen", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const runtime = new Vibe64SessionRuntime({
      projectContextRoot: targetRoot,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    const retired = { inspectSource: false };
    await assert.rejects(runtime.getSession("session-1", retired), /getSession takes no inspectSource option/u);
    await assert.rejects(runtime.getSessionForRenewal("session-1", retired), /getSessionForRenewal takes no inspectSource option/u);
    await assert.rejects(runtime.sessionView({ sessionId: "session-1" }, retired), /sessionView takes no inspectSource option/u);
  });
});
