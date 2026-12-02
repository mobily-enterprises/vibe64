// Release 22 kept the values a person gives a session's secret questions in `secrets`, a folder of the session's
// temporary folder. This release keeps them in the session's folder of the sessions' values folder beside the temporary
// folders, which every session of the workspace reads, as its sessions are one another's, beside the sessions' secrets
// folder, which keeps what only a session's own units may read. Each session's folder of values is renamed there whole,
// never copied or read, so nothing is backed up and a rerun finds each moved session done. Runtime owns the session
// records; the candidate CLI supplies the operation.
export default {
  id: "20261203-session-secret-values",
  async run({ moveSessionSecretValues, ...context }) {
    if (typeof moveSessionSecretValues !== "function") {
      throw new Error("Use the candidate upgrade-state command; the session record owner is required.");
    }
    await moveSessionSecretValues(context);
  }
};
