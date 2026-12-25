import path from "node:path";
import { moveRecordsIntoPrivateState } from "../privateStores.js";

// Each pass's ledger (Terminals' passLedger.js: the files a pass reads, the ticks of the reads the editor saw, and who
// left a file out), which a pass's plan completes only once it is through. Until this release the ledgers were kept
// beside the session's plan (<session>/plans/passes/, and a routed conversation's
// <session>/conversations/<id>/plans/passes/), which the session's AI writes as the editor's own account, so it could
// append the person's Leave out, or a tick, by hand (security pass, 25 Dec 2026). This release keeps them with the
// session's trusted records in the editor's private state (Terminals' assistantWorkPlan.js, passLedgerDirectory), and
// here each open or closing session's passes/ folder an earlier release left moves there whole, as it is, by rename,
// never by copy (privateStores.js, moveRecordsIntoPrivateState). Nothing is read or changed in place, so no backup is
// needed; a retry moves the rest. A session archived before it keeps its ledgers inside its archive, which nothing
// reads. The places are this script's own, as published.
const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,128}$/u;

export default {
  id: "20261225-pass-ledgers-private",
  async run({ systemRoot, apply, report }) {
    await moveRecordsIntoPrivateState(systemRoot, { apply, report, async collect({ takeFolder, subfolders }) {
      for (const project of await subfolders("projects")) {
        for (const group of ["active", "closing"]) {
          for (const session of await subfolders(path.join(project, "sessions", group))) {
            const kept = path.join(project, "sessions", path.basename(session));
            await takeFolder(path.join(session, "plans", "passes"), path.join(kept, "plans", "passes"));
            for (const chat of await subfolders(path.join(session, "conversations"))) {
              const id = path.basename(chat);
              if (CONVERSATION_ID.test(id)) {
                await takeFolder(path.join(chat, "plans", "passes"), path.join(kept, "conversations", id, "plans", "passes"));
              }
            }
          }
        }
      }
    } });
  }
};
