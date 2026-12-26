// Passes come out of plans (26 Dec 2026): Genesis owns a pass's state, a run in the folder Vibe64 names, and each open
// pass ledger an earlier release kept in the editor's private state becomes that run in the same place, driven on by the
// chat's routing request that was working it (a Master pass's as Genesis's queue), its bound plan archived and never
// recorded; an ended ledger moves to its pass's done/. Terminals owns the conversion; the candidate CLI supplies it.
export default {
  id: "20261226-pass-runs",
  async run({ upgradePassRuns, ...context }) {
    if (typeof upgradePassRuns !== "function") {
      throw new Error("Use the candidate upgrade-state command; the pass-run owner is required.");
    }
    await upgradePassRuns(context);
  }
};
