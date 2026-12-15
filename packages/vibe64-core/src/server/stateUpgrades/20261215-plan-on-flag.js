// A plan is on until the person pauses it: there is no Stopped state. Every plan record a release before 15 Dec 2026
// saved (schemaVersion 1) moves to schemaVersion 2, its on/off flag and why it waits, and every earlier editor's
// verification.json goes. Terminals owns the conversion; the candidate CLI supplies it.
export default {
  id: "20261215-plan-on-flag",
  async run({ upgradePlanOnFlag, ...context }) {
    if (typeof upgradePlanOnFlag !== "function") {
      throw new Error("Use the candidate upgrade-state command; the plan-on-flag owner is required.");
    }
    await upgradePlanOnFlag(context);
  }
};
