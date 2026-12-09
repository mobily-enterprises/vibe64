// `vibe64-helper session update` and `session save` as the session's AI runs them: the generated vibe64-session
// script over the real session command socket of a session command service.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";

const execFileAsync = promisify(execFile);

/**
 * The bound project the session command runs in, and the session store it reads: the session's source
 * descriptor and the store's own reads (its stored values, and for Save the session, its chats and where its plan is
 * kept).
 * @param {{ sessionId: string, sourcePath: string, metadata: object }} session
 * @param {{ readMetadataValue: Function, readSession?: Function, listSessionConversations?: Function, writeMetadataValue?: Function,
 *   paths?: Function }} store
 */
function sessionCommandProject(session, store) {
  return {
    async createSessionStore() {
      return {
        listSessionConversations: store.listSessionConversations,
        paths: store.paths,
        readMetadataValue: store.readMetadataValue,
        readSession: store.readSession,
        writeMetadataValue: store.writeMetadataValue,
        readSessionSourceDescriptor: async () => session
      };
    },
    readCurrentProject: async () => ({ slug: "project" }),
    runInProjectContext: (_slug, operation) => operation()
  };
}

/**
 * Binds the session's command socket and answers a function that runs `vibe64-helper session <args>` in the
 * session's source, with `stdin` as its input, resolving to its exit code, stdout and stderr.
 * @param {import("node:test").TestContext} t
 * @param {object} commandService a session command service over sessionCommandProject(session, ...)
 * @param {{ sessionId: string, sourcePath: string }} session
 */
async function sessionHelper(t, commandService, session) {
  const wrapperHostDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-update-"));
  const prepared = await prepareAgentSessionCommand({ commandService, sessionId: session.sessionId, wrapperHostDir });
  t.after(async () => {
    await commandService.closeAllForSession(session.sessionId);
    await rm(wrapperHostDir, { force: true, recursive: true });
  });
  return (args, stdin = "") => {
    const run = execFileAsync(path.join(wrapperHostDir, "vibe64-session"), args, {
      cwd: session.sourcePath,
      env: { ...process.env, ...prepared.env }
    });
    run.child.stdin.end(stdin);
    return run.then(
      ({ stderr, stdout }) => ({ code: 0, stderr, stdout }),
      (error) => ({ code: error.code, stderr: error.stderr, stdout: error.stdout })
    );
  };
}

export { sessionCommandProject, sessionHelper };
