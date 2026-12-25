import { moveLaterTrustedRecords } from "../privateStores.js";

// Until this release each session kept in its own metadata folder below the state root, where its AI, its commands and
// its Preview write as the editor's own account, the records that decide whom its Git acts as and where a recovered
// source fetches from: repository_mode and github_repository (whether its Git needs the person's GitHub sign-in, and
// for which repository), source_recovery_remote_url (the repository its recovered source fetches from, before
// source_remote_url) and connected_copies_recovery (where each connected copy's recovery fetches). This release keeps
// them with the session's trusted records in the editor's private state (Core's trustedSessionRecords.js), and here
// each value an earlier release left in an open or closing session's metadata folder moves there as it is, by rename,
// never by copy (privateStores.js, moveLaterTrustedRecords): the owner's choice of 24 Dec 2026. Nothing is changed in
// place, so no backup is needed; the runner's begun entry keeps every earlier release off the state from the first
// rename, and a retry moves what is left. The names are this script's own, as published.
const MOVED_RECORDS = Object.freeze(["connected_copies_recovery", "github_repository", "repository_mode", "source_recovery_remote_url"]);

export default {
  id: "20261224-session-repository-authority",
  async run({ systemRoot, apply, report }) {
    await moveLaterTrustedRecords(systemRoot, { sessionNames: MOVED_RECORDS, apply, report });
  }
};
