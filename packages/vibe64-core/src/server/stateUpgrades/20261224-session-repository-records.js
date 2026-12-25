import { moveLaterTrustedRecords } from "../privateStores.js";

// Until this release each session kept in its own metadata folder below the state root, where its AI, its commands and
// its Preview write as the editor's own account, the records that say where its work goes: github_pull_request (the
// pull request whose head repository and branch its Save pushes to), source_remote_url (the repository its Git fetches
// from, and whose GitHub sign-in it needs) and connected_copies (each connected copy's folder and repository, which its
// Save and Git commands act on). A session could point its Save at another repository. This release keeps them with the
// session's trusted records in the editor's private state (Core's trustedSessionRecords.js), and here each value an
// earlier release left in an open or closing session's metadata folder moves there as it is, by rename, never by copy
// (privateStores.js, moveLaterTrustedRecords): the owner's choice of 24 Dec 2026. Nothing is changed in place, so no
// backup is needed; the runner's begun entry keeps every earlier release off the state from the first rename, and a
// retry moves what is left. The names are this script's own, as published.
const MOVED_RECORDS = Object.freeze(["connected_copies", "github_pull_request", "source_remote_url"]);

export default {
  id: "20261224-session-repository-records",
  async run({ systemRoot, apply, report }) {
    await moveLaterTrustedRecords(systemRoot, { sessionNames: MOVED_RECORDS, apply, report });
  }
};
