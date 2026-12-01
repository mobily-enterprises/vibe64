import { removeFormerCopies } from "../privateStores.js";

// Release 20's 20261201-private-secret-stores copied each file of the stores that may hold secrets into the editor's
// private state, recorded each in converted-stores.json, and left the old copies below the state root. This release's
// 20261201 moves by rename instead and leaves none. Here each old copy that record names is deleted, unread (one changed
// or planted since was never read by release 20 or after), with the folders a store held alone that this empties; what
// release 20's archiver left part way in the finished store (a bundle's private part kept there while it is built, a
// bundle moved entry by entry) is gathered once, by rename; then the record, or this release's mark of its move, goes.
// Its cost follows the files the record names (one lstat and one unlink each), never their size. Nothing is changed in
// place, so no backup is needed; a retry deletes what is left.
export default {
  id: "20261202-former-secret-stores-removed",
  async run({ systemRoot, apply, report, privateStoresStep = async () => {} }) {
    const { removed } = await removeFormerCopies(systemRoot, { apply, report, afterStep: privateStoresStep });
    if (apply) report("info", `${removed} old file(s) release 20 copied deleted from below the state root, unread.`);
  }
};
