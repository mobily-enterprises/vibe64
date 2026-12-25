import path from "node:path";
import { moveRecordsIntoPrivateState } from "../privateStores.js";

// Each learner's records: progress, the active lesson's summary, step results, Learn mode, the reader's place, the code
// ledgers, the review Helper's receipt and the teacher's notes, which only the learner and Colleague acting for them may
// read. Until this release Training kept them below the state root (training/users/<learner key>/, and an author
// preview's in author-preview/training/users/<learner key>/), where every session's AI, its commands and its Preview
// read and write as the editor's own account, so any session could read another learner's notes or rewrite their
// results. This release keeps them in the store's folder in the editor's private state (Training's learnerState.js:
// training/learners/<learner key>/ there, and author-preview/training/learners/<learner key>/), and here each record an
// earlier release left moves there as it is, by rename, never by copy (privateStores.js, moveRecordsIntoPrivateState):
// each file by one rename, the code ledgers' folder whole. The review Helpers' own folders (review-helpers/), which their
// executions must reach, the learning sessions' folders and the empty lock files stay where they are. Nothing is read or
// changed in place, so no backup is needed. The record names are this script's own, as published.
const RECORD_FILES = Object.freeze(["active-lesson.json", "learning-mode.json", "progress.json", "reader.json",
  "review-helper.json", "step-progress.json", "teacher-notes.json"]);
const STORES = Object.freeze([
  [path.join("training", "users"), path.join("training", "learners")],
  [path.join("author-preview", "training", "users"), path.join("author-preview", "training", "learners")]
]);

export default {
  id: "20261224-learner-records-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ take, takeFolder, subfolders }) {
      for (const [users, learners] of STORES) {
        for (const learner of await subfolders(users)) {
          const to = path.join(learners, path.basename(learner));
          for (const name of RECORD_FILES) await take(path.join(learner, name), path.join(to, name));
          await takeFolder(path.join(learner, "code-ledgers"), path.join(to, "code-ledgers"));
        }
      }
    } });
  }
};
