import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";
import { managedResourceFolders } from "../../packages/vibe64-project/src/server/projectSessionEnvironment.js";
import { attachmentHostDirectory } from "../../packages/vibe64-terminals/src/server/codexAttachmentFolders.js";
import { sessionExecutionView } from "../../packages/vibe64-terminals/src/server/sessionExecutionView.js";

// A session's execution names its view (sessionExecutionView.js), which the exec helper turns into the unit's own
// folders: its session's and its project's folders, and nothing else of the daemon's state.

test("a session's view hides the session helpers' and agents' runtime folders and names only its own folders back", async () => {
  const helpers = "/state/session-helpers";
  const env = { VIBE64_AGENT_RUNTIME_DIR: "/state/agents", VIBE64_CODEX_ATTACHMENTS_ROOT: helpers };
  // As the AI command computes it, in its session's project's context, which keys its attachments.
  await runWithProjectRequestContext({ slug: "shop", targetRoot: "/projects/shop" }, () => {
    const attachments = (sessionId) => attachmentHostDirectory("/projects/shop", sessionId, "", { env });
    const view = sessionExecutionView({
      attachmentRoots: ["/projects/shop/sessions/a/source", "/projects/shop", ""],
      env,
      read: [path.join(helpers, "codex-git-command", "a"), "relative"],
      resourceFolders: { read: ["/services/voice/app/development/a"], write: ["/services/sqlite/shop"] },
      sessionId: "a",
      write: ["/projects/shop/sessions/a/source", "/projects/shop/sessions/a/source/"]
    });
    assert.deepEqual(view, {
      hide: [helpers, "/state/agents"],
      read: [path.join(helpers, "codex-git-command", "a"), attachments("a"), "/services/voice/app/development/a"],
      write: ["/projects/shop/sessions/a/source", "/services/sqlite/shop"]
    });
    // The attachment folder is that session's alone.
    assert.ok(attachments("a").startsWith(path.join(helpers, "files") + path.sep));
    assert.notEqual(attachments("b"), attachments("a"));
  });
  // A host that names no agents' runtime folder hides only the session helpers' folder; one that names no session
  // helpers' folder keeps it in the daemon's state folder, hidden with its home, and names no attachments.
  assert.deepEqual(sessionExecutionView({ env: { VIBE64_CODEX_ATTACHMENTS_ROOT: helpers }, sessionId: "a" }).hide, [helpers]);
  assert.deepEqual(sessionExecutionView({ attachmentRoots: ["/projects/shop"], env: {}, sessionId: "a" }),
    { hide: [], read: [], write: [] });
});

test("only the editor's own account's commands name a view, as lists of absolute folders", () => {
  const request = (fields) => normalizeVibe64CommandRequest({ args: ["-s"], command: "bash", mode: "capture", ...fields });
  assert.equal(request({}).view, null);
  assert.deepEqual(request({ actor: "app", view: { write: ["/a/b/", "/a/b"], read: ["/c/../d"] } }).view,
    { hide: [], read: ["/d"], write: ["/a/b"] });
  assert.deepEqual(request({ view: { hide: ["/h"] } }).view, { hide: ["/h"], read: [], write: [] });
  for (const fields of [
    { view: ["/a"] },
    { view: { bind: ["/a"] } },
    { view: { write: "/a" } },
    { view: { read: ["a"] } },
    { view: { read: ["/a\n/b"] } },
    { view: { read: [7] } },
    { actor: "owner-user", view: { write: ["/a"] } },
    { actor: "app", envPolicy: "staging", stagingAccount: "v64s_0123456789ab", view: { write: ["/a"] } }
  ]) {
    assert.throws(() => request(fields), { code: "vibe64_command_view_invalid" }, JSON.stringify(fields));
  }
});

test("a session's managed resources' folders are those of the host's own file values, a database's writable", () => {
  assert.deepEqual(managedResourceFolders({
    platformEnvironment: {
      DATABASE_FILE: "/services/sqlite/shop/shop.sqlite",
      SPEECH_TOKEN_FILE: "/services/voice/app/development/a/speech.token",
      SPEECH_URL: "wss://speech.example/listen",
      DATABASE_COPY: "/services/sqlite/shop/copy.sqlite",
      UNNORMALIZED: "/services/../etc/x",
      ROOT: "/"
    },
    platformEnvironmentSources: {
      DATABASE_FILE: "vibe64-host:managed-resource:sqlite:main",
      DATABASE_COPY: "vibe64-host:managed-resource:sqlite:copy",
      SPEECH_TOKEN_FILE: "vibe64-host:managed-resource:voice:speech",
      SPEECH_URL: "vibe64-host:managed-resource:voice:speech"
    }
  }), { read: ["/services/voice/app/development/a"], write: ["/services/sqlite/shop"] });
  // A person's or a session's own value is never in the host's platform environment.
  assert.deepEqual(managedResourceFolders({}), { read: [], write: [] });
});
