import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED, sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";

// Where a session's source is comes from its metadata, in the session's own folder, which its AI can write. The editor
// takes it as the session's source only at exactly the place Vibe64 made it, below the folder of the project's
// sessions' sources, as renewal checks it: never another project's session of the same id, nor a folder of the AI's
// own named like a managed source, where Save, archive and removal would otherwise act.

test("a session's source is only where Vibe64 made it, never a place of the same shape the session's metadata names", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-source-place-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectSessionSourceRoot = path.join(root, "managed/projects/example");
  const store = createVibe64SessionStore({
    projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "state/projects/example"),
    projectSessionSourceRoot
  });
  await store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const managed = path.join(projectSessionSourceRoot, "sessions/active/one/source");
  // The metadata as the session's AI can write it, in its own folder (each file replaced, as a writer renames one).
  const metadata = store.paths("one").metadataRoot;
  const record = async (sourcePath) => {
    for (const [name, value] of Object.entries({
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    })) {
      await writeFile(path.join(metadata, `.${name}.new`), `${value}\n`);
      await rename(path.join(metadata, `.${name}.new`), path.join(metadata, name));
    }
  };
  await record(managed);
  assert.equal(sessionSourcePath(await store.readSession("one")), managed);
  // Another project's session of the same id, and a folder the session's AI made, each named like a managed source.
  for (const elsewhere of [
    path.join(root, "managed/projects/other/sessions/active/one/source"),
    path.join(os.tmpdir(), "x/sessions/active/one/source")
  ]) {
    await record(elsewhere);
    assert.equal(sessionSourcePath(await store.readSession("one")), "", `${elsewhere} is not the session's source`);
  }
});
