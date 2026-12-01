import { moveArchivedLearnTranscripts } from "../privateStores.js";

// Until this release, Training's learning space kept each archived lesson's teacher conversation in its practice
// archive bundle below the state root (training/practice-archives/<learnerKey>/<attemptId>/conversation.json), where
// every session, agent and Preview reads as the editor's own account. This release keeps it at the same path in the
// editor's private state, and here each one an earlier release left in a bundle moves there by rename, never by copy
// (privateStores.js): every path is checked before anything moves, and a link, a second name, another filesystem or a
// place already taken refuses the move, naming each. Nothing is changed in place, so no backup is needed; the runner's
// begun entry keeps every earlier release off the state from the first rename, and a retry moves what is left.
export default {
  id: "20261203-archived-learn-transcripts",
  async run({ systemRoot, apply, report }) {
    await moveArchivedLearnTranscripts(systemRoot, { apply, report });
  }
};
