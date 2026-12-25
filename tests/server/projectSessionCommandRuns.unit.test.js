import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { createAgentCommandRepeats } from "../../packages/vibe64-terminals/src/server/agentCommandRepeats.js";
import { createAgentSessionCommandService } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { createSessionCommandRuns } from "../../packages/vibe64-terminals/src/server/sessionCommandRuns.js";

// 24 Dec 2026 (security pass, G24): one editor serves every project, and a session's id (its start time) is unique only
// within its project. Editor-wide maps kept by session id alone let one project's session wait for, interrupt or lose
// the state of another project's session of the same id. Each test acts in project-a's session and expects project-b's
// session of the same id to be left alone.
const SAME_ID = "2026-12-24_10-00-00";

test("closing one project's session never cancels the commands of another project's session of the same id", () => {
  const runs = createSessionCommandRuns();
  const inShop = runs.track(SAME_ID, undefined, "project-a");
  const inBlog = runs.track(SAME_ID, undefined, "project-b");
  const unknown = runs.track(SAME_ID);
  runs.cancelSession(SAME_ID, "project-b");
  assert.equal(inShop.signal.aborted, false, "project-a's command runs on");
  assert.equal(inBlog.signal.aborted, true);
  assert.equal(unknown.signal.aborted, true, "a run of no known project ends with any close of its id");
  runs.cancelSession(SAME_ID);
  assert.equal(inShop.signal.aborted, true, "a close that knows no project ends every run of its id");
});

test("a command of a session whose id another project's session shares counts toward its own project's turn", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-command-repeats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A short TMPDIR of its own holds the session's temporary folder, as the other session command tests keep it.
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-pscr-"));
  t.after(() => rm(editorTemp, { recursive: true, force: true }));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sourceRoot = path.join(root, "sessions", "active", SAME_ID, "source");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = {
    metadata: { source_kind: "session_clone", source_path: sourceRoot, source_path_authority: "managed_session_source" },
    sessionId: SAME_ID
  };
  let clock = Date.parse("2026-12-24T10:00:00Z");
  let currentProject = "project-a";
  const notes = [];
  const commandRepeats = createAgentCommandRepeats();
  const service = createAgentSessionCommandService({
    waitForWorkspaceSetup: () => null,
    logger: silentLogger,
    now: () => clock,
    commandRepeats,
    noteAgent: async (_sessionId, _message, options) => { notes.push(options.projectSlug); },
    publishSessionChanged: async () => {},
    project: {
      async createSessionStore() {
        return {
          async readSessionSourceDescriptor() { return descriptor; },
          async readMetadataValue(_sessionId, name) {
            return name === "assistant_routing_request" ? JSON.stringify({ status: "working", turnId: "turn-1" }) : "";
          }
        };
      },
      async readCurrentProject() { return { projectRoot: path.join(root, currentProject), slug: currentProject }; },
      async runInProjectContext(slug, operation) {
        const previous = currentProject;
        currentProject = slug;
        try {
          return await operation();
        } finally {
          currentProject = previous;
        }
      }
    },
    async runCommand(request) {
      clock += 3 * 60_000;
      await writeFile(request.baseEnv.VIBE64_AGENT_SESSION_RUN_OUTPUT_PATH, "ok\n");
      await writeFile(request.baseEnv.VIBE64_AGENT_SESSION_RUN_RESULT_PATH, "0\n");
      return { execution: { id: `execution-${clock}` }, ok: true };
    }
  });
  for (const slug of ["project-a", "project-b"]) {
    currentProject = slug;
    await service.bindSession(SAME_ID, { wrapperHostDir: path.join(root, "wrappers", slug) });
  }
  currentProject = "project-a";
  const commandBase64 = Buffer.from("npm test -- tests/server/shop.test.js", "utf8").toString("base64url");
  for (let index = 0; index < 5; index += 1) {
    const result = await service.run({ commandBase64, cwd: sourceRoot, sessionId: SAME_ID }, { projectSlug: "project-b" });
    assert.equal(result.ok, true);
  }
  const deadline = Date.now() + 10_000;
  while (notes.length === 0) {
    assert.ok(Date.now() < deadline, `project-b's five runs were counted and its AI told (count: ${JSON.stringify(commandRepeats.read(SAME_ID))})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(notes, ["project-b"], "the note goes to project-b's session, the one whose commands ran");
});
