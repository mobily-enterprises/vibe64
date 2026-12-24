import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

/**
 * Configures the Studio project context as the server does before any feature reads it, but from nothing the shell or
 * the machine's home holds: an empty environment (APP_ENV "test") and every root in a folder of the test's own, removed
 * when the file's tests end (or `cleanup(remove)` runs, a test's `t.after`). A shell's `VIBE64_*` settings or HOME then
 * never move which folders the project context points at.
 * @param {{ cleanup?: (remove: () => Promise<void>) => void }} [settings]
 */
async function configureIsolatedStudioProjectContext({ cleanup = after } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-studio-context-"));
  cleanup(() => rm(root, { force: true, recursive: true }));
  return configureStudioProjectContext({
    env: { APP_ENV: "test" }, home: root, explicitSystemRoot: path.join(root, "system"),
    explicitProjectsRoot: path.join(root, "projects"), explicitManagedSourceRoot: path.join(root, "sources")
  });
}

export { configureIsolatedStudioProjectContext };
