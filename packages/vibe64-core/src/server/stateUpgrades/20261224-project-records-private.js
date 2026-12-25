import path from "node:path";
import { moveRecordsIntoPrivateState } from "../privateStores.js";
import { PROJECT_RECORDS_MOVE } from "../trustedSessionRecords.js";

// A project's record, project.json (Core's projectState.js: its repository, the GitHub repository whose access decides
// who may open the project, a practice project's learner, its development database and its deletion), is what the
// editor trusts to say which repository a project is and who may open it. Until this release it was kept beside the
// project's runtime state (projects/<key>/project.json), where every session's AI, its commands and its Preview write as
// the editor's own account, so any of them could point the project at another repository or open it to every member.
// This release keeps it in the project's private folder in the editor's private state (resolveProjectRecordPath), and
// here each project's record an earlier release left moves there as it is, by rename, never by copy (privateStores.js,
// moveRecordsIntoPrivateState). Nothing is read or changed in place, so no backup is needed; the runner's begun entry
// keeps every earlier release off the state from the first rename, and a retry moves the rest. An upgrade ordered
// before this one reads each record where its time kept it (trustedSessionRecords.js, PROJECT_RECORDS_MOVE).
export default {
  id: PROJECT_RECORDS_MOVE.id,
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ take, subfolders }) {
      for (const project of await subfolders("projects")) {
        for (const name of PROJECT_RECORDS_MOVE.projectFiles) {
          const file = path.join(project, name);
          await take(file, file);
        }
      }
    } });
  }
};
