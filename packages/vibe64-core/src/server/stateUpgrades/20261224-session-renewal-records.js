import { moveLaterTrustedRecords } from "../privateStores.js";

// Until this release each project kept its session-renewal workflow's records below the state root
// (projects/<key>/session-renewals/<session id>.json), where every session's AI, its commands and its Preview write as
// the editor's own account: a session could rewrite the record that names the person a renewal resumes as. This
// release keeps them in the project's private folder (editor-private/projects/<key>/session-renewals/, Core's
// trustedSessionRecords.js), and here each project's folder an earlier release left moves there whole, as it is, by one
// rename, never by copy (privateStores.js, moveLaterTrustedRecords): the owner's choice of 24 Dec 2026. A renewal that
// resumes still re-checks that its actor may open the project. Nothing is changed in place, so no backup is needed; the
// runner's begun entry keeps every earlier release off the state from the first rename, and a retry moves what is left.
// The folder name is this script's own, as published.
export default {
  id: "20261224-session-renewal-records",
  async run({ systemRoot, apply, report }) {
    await moveLaterTrustedRecords(systemRoot, { projectFolders: ["session-renewals"], apply, report });
  }
};
