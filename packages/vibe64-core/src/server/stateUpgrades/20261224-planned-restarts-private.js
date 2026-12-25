import { moveRecordsIntoPrivateState } from "../privateStores.js";

// Each planned restart's record (what the restart stopped, and the chats told about it), which the editor's next start
// trusts to resume the turns it stopped and lead each with what was stopped. Until this release they were kept below the
// state root (planned-restarts/<id>.json), where every session's AI, its commands and its Preview write as the editor's
// own account, so a session could plant a record that put its own words in another session's resumed turn. This release
// keeps them in the editor's private state (Terminals' servicePlannedRestart.js, plannedRestartRecordsRoot), and here
// the folder an earlier release left moves there whole, as it is, by one rename, never by copy (privateStores.js,
// moveRecordsIntoPrivateState). Nothing is read or changed in place, so no backup is needed.
export default {
  id: "20261224-planned-restarts-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ takeFolder }) {
      await takeFolder("planned-restarts", "planned-restarts");
    } });
  }
};
