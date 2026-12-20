// What every engine's composed Vibe64 guidance must tell the agent about
// pages: the command, and when (and when not) to offer or make a page.
const PAGES_GUIDANCE_RULES = Object.freeze([
  ["the command", /`vibe64-helper pages publish <file\.html\|folder>/u],
  ["reading the design guide first", /Before writing a page, read `vibe64-helper pages guide` in full and follow it: link `_vibe64\/page\.css` and build from its components/u],
  ["offering a page in one line", /After answering with a report, comparison, status or progress overview, dashboard, diagram, plan or review, end the reply with a one-line offer/u],
  ["asking before making or changing a page otherwise", /offer to add it there\)\. Make or change a page only once they say yes/u],
  ["making it unasked for others", /says the result is for other people \(a colleague, the team, a client, a manager, a meeting\) or that they will come back to it, make the page without asking and give its link/u],
  ["keeping changing content up to date", /content will change over time \(test results, progress, metrics\), say the page can be kept up to date/u],
  ["the Master pass's own page, kept current by Vibe64, instead of one of the AI's", /A Master pass has its own live page: Vibe64 publishes it when the Master pass starts \("Passes: Master pass"\), keeps it current from Genesis's run status[^.]*\. It is the overview of the run: when the person asks for a page or overview of a pass run, give its link \([^)]*\), never a page of your own or one refreshed with --prompt/u],
  ["updating instead of duplicating", /check `vibe64-helper pages list`: when a page about the same subject already exists, update it instead of making a new one/u],
  ["no pages for quick answers", /Do not offer pages for quick answers, code changes, or documents that belong in the repository/u],
  ["no nagging", /Offer at most once per topic; do not nag/u],
  ["no secrets", /Everyone with access to the project can open a page: never put secrets in one, or anything not every project member should see/u]
]);

/**
 * @param {import("node:assert/strict")} assert
 * @param {string} guidance
 * @param {string} engine
 */
function assertPagesGuidance(assert, guidance, engine) {
  for (const [rule, pattern] of PAGES_GUIDANCE_RULES) assert.match(guidance, pattern, `${engine}: ${rule}`);
  // Scheduled refreshes are not promised by name before they exist.
  assert.doesNotMatch(guidance, /schedul/iu, `${engine}: no scheduled refresh promise`);
}

export { assertPagesGuidance, PAGES_GUIDANCE_RULES };
