import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Folders of test `t`'s own for a server's state and the sources it would create, to give createServer or startServer.
 * Without them a server takes the person's own (~/.local/state/vibe64): a test would read and upgrade a developer's
 * real editor state, and in a Vibe64 session that is the workspace editor's live state, whose private part a session
 * cannot read (EACCES).
 * @param {import("node:test").TestContext} t
 * @returns {Promise<{ managedSourceRoot: string, systemRoot: string }>}
 */
async function ownEditorRoots(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-editor-roots-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const roots = { managedSourceRoot: path.join(root, "sources"), systemRoot: path.join(root, "state") };
  await mkdir(roots.systemRoot);
  return roots;
}

export { ownEditorRoots };
