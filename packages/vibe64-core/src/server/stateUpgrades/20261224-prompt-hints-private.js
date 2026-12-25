import path from "node:path";
import { moveRecordsIntoPrivateState } from "../privateStores.js";

// Whether Vibe64 offers a project's sessions next-message suggestions is the project owner's choice. Until this release
// it was kept below the state root (projects/<key>/settings/prompt-hints.json), where every session's AI, its commands
// and its Preview write as the editor's own account, so any of them could change the owner's choice or make every read
// of the project's settings fail with an invalid file. This release keeps it in the project's private folder in the
// editor's private state (Core's projectPromptHints.js), and here each project's file an earlier release left moves
// there as it is, by rename, never by copy (privateStores.js, moveRecordsIntoPrivateState). Nothing is read or changed
// in place, so no backup is needed; the runner's begun entry keeps every earlier release off the state from the first
// rename, and a retry moves the rest.
export default {
  id: "20261224-prompt-hints-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ take, subfolders }) {
      for (const project of await subfolders("projects")) {
        const file = path.join(project, "settings", "prompt-hints.json");
        await take(file, file);
      }
    } });
  }
};
