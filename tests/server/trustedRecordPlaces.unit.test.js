import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { TRUSTED_SESSION_RECORDS, trustedConversationRecordPath } from "../../packages/vibe64-core/src/server/trustedSessionRecords.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { metadataFilePath } from "../../packages/vibe64-runtime/src/server/sessionStoreLayout.js";
import { projectHelperExecutions } from "../../packages/vibe64-terminals/src/server/helperExecutions.js";
import { crashesRoot } from "../../packages/vibe64-core/src/server/crashRecords.js";
import { createPersonalAiProfileStore } from "../../packages/vibe64-core/src/server/personalAiProfile.js";
import { readProjectPromptHints } from "../../packages/vibe64-core/src/server/projectPromptHints.js";
import { repositoryWorkflowPath } from "../../packages/vibe64-core/src/server/projectRepository.js";
import { resolveProjectRecordPath } from "../../packages/vibe64-core/src/server/projectState.js";
import { plannedRestartRecordsRoot } from "../../packages/vibe64-terminals/src/server/servicePlannedRestart.js";
import { createTrainingLearnerState } from "../../packages/vibe64-training/src/server/learnerState.js";

// The rule: every store of a record that names the person the editor acts as, or the AI (and so the credential) it
// acts with, lies in the editor's private state, which every session, agent and Preview has hidden though each runs as
// the editor's own account. Anything below the state root outside it a session can rewrite. A store that joins these
// records joins this list, and a move of one that has values on hosts is a numbered state upgrade.

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-trusted-places-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects", "example");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const privateRoot = path.join(systemRoot, "editor-private");
  const isPrivate = (file) => !path.relative(privateRoot, file).startsWith("..") && path.isAbsolute(file);
  return { store, isPrivate, systemRoot };
}

test("every store of who a session's work acts as, or with which AI, lies in the editor's private state", async (t) => {
  const { store, isPrivate, systemRoot } = await workspace(t);
  const sessionPaths = store.paths("session-a");
  const places = {
    // The session-renewal workflow's record: the person a renewal resumes as.
    "session renewal record": await renewalRecordPlace(store, systemRoot),
    // A short helper's owner (its conversation and AI) and its execution, which its cleanup deletes and stops.
    "helper owner and execution": path.join(projectHelperExecutions(store.paths().stateRoot), "naming_0", "owner.json"),
    // A temporary chat's or AI task's record: its routing request and goal, and the AI task's startedBy.
    "temporary chat record": trustedConversationRecordPath(sessionPaths.trustedRecordsRoot, "chat-1"),
    // Each trusted session value: the GitHub actor, the session's AI, its routed request's person, and the rest.
    ...Object.fromEntries(TRUSTED_SESSION_RECORDS.map((name) => [`session value ${name}`, metadataFilePath(sessionPaths, name)]))
  };
  const outside = Object.entries(places).filter(([, file]) => !isPrivate(file)).map(([name, file]) => `${name}: ${file}`);
  assert.deepEqual(outside, []);
  for (const name of ["assistant_selection", "created_by", "session_git_command_actor_user_key"]) {
    assert.ok(TRUSTED_SESSION_RECORDS.includes(name), name);
  }
});

/** Where the store writes a renewal's record, found by writing one: the store names no other way to it. */
async function renewalRecordPlace(store, systemRoot) {
  await store.writeSessionRenewalStateRecord("session-a", { kind: "vibe64.session_renewal", schemaVersion: 1, sessionId: "session-a" });
  const found = (await readdir(systemRoot, { recursive: true })).filter((entry) => entry.endsWith("session-a.json"));
  assert.equal(found.length, 1, found.join(", "));
  return path.join(systemRoot, found[0]);
}

// The workspace's and a project's own records the editor trusts to decide what a person may do, or whose words lead a
// resumed turn: a project's record (project.json: which repository it is, and so who may open it and where its Save
// pushes), a project's pull-request requirement (which the publication gate trusts), the planned restarts' records
// (which lead each resumed turn), each learner's records and teacher notes (which only that learner and Colleague
// acting for them may read), and the crash records (which crash stopped a turn, who acknowledged it, and the markers
// that make the next start record a crash), and a local installation's personal AI profile (the preferred name the
// person's chat messages are recorded under), and a project's prompt-suggestion setting (the owner's choice).
test("every workspace or project record that decides what a person may do, or what a resumed turn is told, lies in the editor's private state", async (t) => {
  const { isPrivate, systemRoot } = await workspace(t);
  const projectRuntimeRoot = path.join(systemRoot, "projects", "example");
  await mkdir(systemRoot, { recursive: true, mode: 0o700 });
  const learners = createTrainingLearnerState({ systemRoot, content: {}, logger: silentLogger });
  await learners.saveTeacherNotes({ actor: { uid: 42 }, text: "notes", requestId: "r1", updatedBy: "learner" });
  const notes = (await readdir(systemRoot, { recursive: true })).filter((entry) => entry.endsWith("teacher-notes.json"));
  assert.equal(notes.length, 1, notes.join(", "));
  const places = {
    "a project's record": resolveProjectRecordPath({ projectRuntimeRoot }),
    "a project's pull-request requirement": repositoryWorkflowPath(projectRuntimeRoot),
    "the planned restarts' records": plannedRestartRecordsRoot(systemRoot),
    "a learner's records": path.join(systemRoot, notes[0]),
    "the crash records": crashesRoot(systemRoot),
    "the personal AI profile": createPersonalAiProfileStore({ systemRoot }).filePath,
    "a project's prompt-suggestion setting": (await readProjectPromptHints({ projectRuntimeRoot })).filePath
  };
  const outside = Object.entries(places).filter(([, file]) => !isPrivate(file)).map(([name, file]) => `${name}: ${file}`);
  assert.deepEqual(outside, []);
});
