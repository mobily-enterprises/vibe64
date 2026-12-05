// A plan's one automatic step is its Review and Deslop, once its implementing turn reports every item built: saved chat
// preferences lose their after-plan passes, saved routing requests move to schema version 8 without passes, Review
// passes or plan checks, and current active plans lose their Passes section. A retired step is never sent: it waits
// for the person's Continue. Terminals owns the conversion; the candidate CLI supplies the operation.
export default {
  id: "20261205-plan-review-only",
  async run({ upgradePlanReviewOnly, ...context }) {
    if (typeof upgradePlanReviewOnly !== "function") {
      throw new Error("Use the candidate upgrade-state command; the plan-review-only owner is required.");
    }
    await upgradePlanReviewOnly(context);
  }
};
