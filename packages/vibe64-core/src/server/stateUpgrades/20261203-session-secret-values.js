// Release 22 kept the values a person gives a session's secret questions in `secrets`, a folder of the session's
// temporary folder, which every session's commands could read on a managed host, since all run as one account. This
// release keeps them in the session's folder of the sessions' secrets folder beside the temporary folders, which only
// that session's units see. Each session's folder of values is renamed there whole, never copied or read, so nothing is
// backed up and a rerun finds each moved session done. Runtime owns the session records; the candidate CLI supplies
// the operation.
export default {
  id: "20261203-session-secret-values",
  async run({ moveSessionSecretValues, ...context }) {
    if (typeof moveSessionSecretValues !== "function") {
      throw new Error("Use the candidate upgrade-state command; the session record owner is required.");
    }
    await moveSessionSecretValues(context);
  }
};
