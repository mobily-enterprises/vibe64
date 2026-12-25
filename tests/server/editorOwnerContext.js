import path from "node:path";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

/**
 * Configures the Studio project context of this test process as one editor: the standalone editor (no project
 * catalog), whose caller with no person is its one person, or a host with people (a project catalog), whose caller
 * with no person is nobody (actsAsWorkspaceOwner, noPersonIsLocalOwner). All its roots are under `scratch`, which the
 * test owns; nothing here touches the disk.
 * @param {string} scratch
 * @param {{ standalone: boolean }} options
 */
function configureEditor(scratch, { standalone }) {
  return configureStudioProjectContext({
    env: {},
    home: scratch,
    explicitManagedSourceRoot: path.join(scratch, "sessions"),
    explicitProjectsRoot: path.join(scratch, "projects"),
    explicitSystemRoot: path.join(scratch, "system"),
    runtimeProfile: standalone ? { local: true, projectCatalogEnabled: false } : null
  });
}

export { configureEditor };
