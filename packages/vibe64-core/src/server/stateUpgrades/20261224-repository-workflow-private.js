import path from "node:path";
import { moveRecordsIntoPrivateState } from "../privateStores.js";

// Whether a project's Save must open a pull request is the owner's choice, which the publication gate trusts. Until this
// release it was kept below the state root (projects/<key>/settings/repository-workflow.json), where every session's AI,
// its commands and its Preview write as the editor's own account, so any of them could turn the requirement off. This
// release keeps it in the project's private folder in the editor's private state (Core's projectRepository.js,
// repositoryWorkflowPath), and here each project's file an earlier release left moves there as it is, by rename, never
// by copy (privateStores.js, moveRecordsIntoPrivateState). Nothing is read or changed in place, so no backup is needed;
// the runner's begun entry keeps every earlier release off the state from the first rename, and a retry moves the rest.
export default {
  id: "20261224-repository-workflow-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ take, subfolders }) {
      for (const project of await subfolders("projects")) {
        const file = path.join(project, "settings", "repository-workflow.json");
        await take(file, file);
      }
    } });
  }
};
