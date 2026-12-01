import { movePublishingStore } from "../privateStores.js";

// Until this release, Publishing kept the person's publishing store below the state root (<state root>/publishing:
// keys/keys.age, the npm, PyPI and GitHub tokens and Android signing keys sealed with the person's passphrase, its
// keys-index.json and licences.json), where every session, agent and Preview reads as the editor's own account, so any of
// them could copy the keys file and guess the passphrase offline. This release keeps it in the editor's private state
// (editor-private/publishing), and here an earlier release's store moves there whole, by one rename on the same
// filesystem, never by copy (privateStores.js): every path in it is checked by lstat before anything changes, and a
// link, a special file, a second name, another filesystem or a place already taken refuses the move, naming each.
// Nothing is read, so no backup is needed; the runner's begun entry keeps every earlier release off the state from the
// first change, and a retry finishes the move.
export default {
  id: "20261203-publishing-private-store",
  async run({ systemRoot, apply, report }) {
    await movePublishingStore(systemRoot, { apply, report });
  }
};
