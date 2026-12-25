import path from "node:path";
import { moveRecordsIntoPrivateState } from "../privateStores.js";

// A local installation's personal AI profile (Core's personalAiProfile.js: the preferred name its person's chat
// messages are recorded and shown under). Until this release it was kept below the state root (profile/personal.json),
// where every session's AI, its commands and its Preview write as the editor's own account, so a session could rename
// the person in every other chat. This release keeps it in the editor's private
// state (editor-private/profile/personal.json), and here the file an earlier release left moves there as it is, by one
// rename, never by copy (privateStores.js, moveRecordsIntoPrivateState). Nothing is read or changed in place, so no
// backup is needed.
export default {
  id: "20261224-personal-profile-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ take }) {
      const file = path.join("profile", "personal.json");
      await take(file, file);
    } });
  }
};
