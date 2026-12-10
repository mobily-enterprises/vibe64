// A chat's request never waits: a plan waits in its own record. Every saved routing request a release before 11 Dec 2026
// left waiting for the person's Continue ends, complete. Terminals owns the conversion; the candidate CLI supplies it.
export default {
  id: "20261211-requests-never-wait",
  async run({ upgradeRequestsNeverWait, ...context }) {
    if (typeof upgradeRequestsNeverWait !== "function") {
      throw new Error("Use the candidate upgrade-state command; the requests-never-wait owner is required.");
    }
    await upgradeRequestsNeverWait(context);
  }
};
