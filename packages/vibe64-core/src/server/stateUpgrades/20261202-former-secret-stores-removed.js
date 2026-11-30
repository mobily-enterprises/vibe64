import { removeFormerStores } from "../privateStores.js";

// The release before (20261201-private-secret-stores) copied each file of the stores that may hold secrets into the
// editor's private state and from then on read only that copy; the old copies stayed below the state root, unread, so
// a release put back still found them. This one removes each old copy whose private copy is verified: its sha256 is the
// one recorded when it was copied, or its private copy's. Any other old file (changed since it was copied, never
// copied, a link) refuses it, check and apply alike, before anything is removed, naming each file and why and never a
// value (privateStores.js removeFormerStores). It removes the folders a store held alone that it empties, never an
// engine's home or a Colleague thread's folder, and leaves a project archive still being built, or finished and not yet
// moved in by the archiver, to the archiver. Every removed file has a verified private copy, so no backup is needed; a
// retry removes what is left.
export default {
  id: "20261202-former-secret-stores-removed",
  async run({ systemRoot, apply, report }) {
    const { removed } = await removeFormerStores(systemRoot, { apply, report });
    if (apply) report("info", `${removed} old file(s) removed from below the state root.`);
  }
};
