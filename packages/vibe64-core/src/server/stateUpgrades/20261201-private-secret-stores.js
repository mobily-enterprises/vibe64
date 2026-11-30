import { convertFormerStores } from "../privateStores.js";

// The stores that may hold secrets (AI connection keys, Development Env values, Colleague's transcripts, the state
// upgrades' backups and finished project archives) were below the state root, where every session, agent and Preview
// reads and writes as the editor's own account. Each file a store holds there is copied into the editor's private
// state at the same path below editor-private, read back and compared, and recorded (privateStores.js); this release
// reads only the private copy. The old copies stay, unread, until the release after removes them, so a release put
// back still finds them. Nothing is changed in place, so no backup is needed; a retry copies only what is not copied
// yet. The editor's start does the same for a local installation whose ledger has every upgrade before this one.
export default {
  id: "20261201-private-secret-stores",
  async run({ systemRoot, apply, report }) {
    const counts = await convertFormerStores(systemRoot, { apply, report });
    if (apply) {
      report("info", `${counts.copied} file(s) copied into the editor's private state; ${counts.current} copied already.`);
    }
  }
};
