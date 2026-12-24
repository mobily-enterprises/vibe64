// A running pass's files move out of its plan, into its ledger beside it (24 Dec 2026): every active session's current
// plan with a `Deep run:` line gets its pass's ledger, ticked from the session's hand-kept ledger, and loses its
// `Deep run:` line and Files: lines. Terminals owns the move; the candidate CLI supplies it.
export default {
  id: "20261224-pass-ledgers",
  async run({ upgradePassLedgerMove, ...context }) {
    if (typeof upgradePassLedgerMove !== "function") {
      throw new Error("Use the candidate upgrade-state command; the pass-ledger owner is required.");
    }
    await upgradePassLedgerMove(context);
  }
};
