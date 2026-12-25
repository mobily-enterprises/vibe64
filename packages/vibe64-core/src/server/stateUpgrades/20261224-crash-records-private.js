import { moveRecordsIntoPrivateState } from "../privateStores.js";

// The editor server's crash records (Core's crashRecords.js: each abnormal end, the running servers' markers, the cap's
// count and how the previous process ended), which the editor trusts to say which crash stopped a turn and who
// acknowledged it, and whose leftover marker makes its next start record a crash. Until this release they were kept
// below the state root (crashes/), where every session's AI, its commands and its Preview write as the editor's own
// account, so a session could plant a crash, a marker or an acknowledgement. This release keeps them in the editor's
// private state (editor-private/crashes), and here the folder an earlier release left moves there whole, as it is, by
// one rename, never by copy (privateStores.js, moveRecordsIntoPrivateState). Nothing is read or changed in place, so
// no backup is needed.
export default {
  id: "20261224-crash-records-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ takeFolder }) {
      await takeFolder("crashes", "crashes");
    } });
  }
};
