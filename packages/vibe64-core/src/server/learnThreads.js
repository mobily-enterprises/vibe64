import path from "node:path";
import { practiceLearnerKey } from "./learningSpace.js";
import { currentOsUser } from "./osUserIdentity.js";
import { privateStatePath } from "./privateStores.js";

// Learn-mode assistant conversations. Each lesson attempt has its own teacher
// thread, and Learn mode without a lesson has one learner-level lobby thread.
// Colleague owns the thread files; Training closes an attempt by asking
// Colleague (its optional vibe64.colleague capability) to release its thread
// (stop using it and drop its live runtime) and then moves or removes the file, with the folder of its kept chats.

const ATTEMPT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const LEARNER_KEY_PATTERN = /^[\w-]{1,512}$/u;

function learnThreadName(attemptId = "") {
  if (!attemptId) return "lobby";
  if (!ATTEMPT_ID_PATTERN.test(attemptId)) throw new TypeError("A Learn thread needs an exact lesson attempt ID.");
  return attemptId;
}

function assertLearnerKey(learnerKey) {
  if (!LEARNER_KEY_PATTERN.test(String(learnerKey || ""))) throw new TypeError("A Learn thread needs its learner key.");
}

/**
 * The Learn thread's transcript, colleague/<learnerKey>/learn/<attemptId>.json (or learn/lobby.json) in the editor's
 * private state (privateStores.js), which no session, agent or Preview reads.
 */
function learnThreadFile({ systemRoot, learnerKey, attemptId = "" } = {}) {
  if (!path.isAbsolute(systemRoot || "")) throw new TypeError("A Learn thread needs the application system root.");
  assertLearnerKey(learnerKey);
  return privateStatePath(systemRoot, "colleague", learnerKey, "learn", `${learnThreadName(attemptId)}.json`);
}

/**
 * The folder where a Learn thread's engines work, <sys>/colleague/<learnerKey>/learn/<attemptId> (or learn/lobby),
 * which stays where they run: released with the thread.
 */
function learnThreadRuntimeRoot({ systemRoot, learnerKey, attemptId = "" } = {}) {
  if (!path.isAbsolute(systemRoot || "")) throw new TypeError("A Learn thread needs the application system root.");
  assertLearnerKey(learnerKey);
  return path.join(systemRoot, "colleague", learnerKey, "learn", learnThreadName(attemptId));
}

/**
 * Where a Colleague record keeps the chats it was started fresh from, one file each (<scopeId>.json, written once) and
 * their message IDs (message-ids.json): the folder beside the record named after it, as its summaries' -summaries
 * folder is (conversation.json's conversation-previous/, a Learn thread's learn/<thread>-previous/). Training moves or
 * removes a Learn thread's with its file.
 */
function archivedChatsFolder(recordFile) {
  return path.join(path.dirname(recordFile), `${path.basename(recordFile, ".json")}-previous`);
}

/**
 * The learner key Training uses for the person: their actor, or on the local
 * editor (no signed-in person) this computer's user.
 */
function learnThreadLearnerKey(actor = null) {
  return practiceLearnerKey(actor || currentOsUser());
}

export { archivedChatsFolder, learnThreadFile, learnThreadLearnerKey, learnThreadRuntimeRoot };
