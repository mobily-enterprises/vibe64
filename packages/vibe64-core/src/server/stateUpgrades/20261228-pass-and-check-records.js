// One data fix for the pass and plan-check records Vibe64 keeps (28 Dec 2026), in place of the retired upgrades of the
// old pass and plan-check data: a plan item's check is one run, whose exit is its result, so each current plan's item
// check records lose the run before the change, and a check whose run exited 0 passes. Genesis converts its own pass runs. Terminals owns the
// conversion; the candidate CLI supplies the operation.
export default {
  id: "20261228-pass-and-check-records",
  async run({ upgradePassAndCheckRecords, ...context }) {
    if (typeof upgradePassAndCheckRecords !== "function") {
      throw new Error("Use the candidate upgrade-state command; the pass and check records owner is required.");
    }
    await upgradePassAndCheckRecords(context);
  }
};
