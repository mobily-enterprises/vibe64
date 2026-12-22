// Genesis's pass list (genesis.passes.v1) as genesis-compiler lists it for a project where no pass
// has completed and whose own Genesis runs them all, for the server, client and browser tests that
// stand in for Genesis: each pass offers one run, the whole app (read in full: since 1.10.63 its request is the pass's own, with no
// "deeply"), sized in the project's own files and
// lines, with its requests over the changes since a base commit (sinceBase), but for the passes that run only
// when a person names them: the Visual identity and the UI masterclass pass; and the Master pass, which runs
// the others in its order. Once a pass has completed, Genesis also offers its since-last run (passRuns below).
// genesisPasses.integration.test.js checks them against the installed Genesis, sizes aside, or, for a Genesis
// up to 1.10.41, against EARLIER_GENESIS_IDENTITY_PASS and EARLIER_GENESIS_MASTER_PASS; the Master pass's order is
// the installed Genesis's own there, and here only a stand-in's.
const SIZE = Object.freeze({ files: 212, lines: 18450 });
const sized = (label) => `${label} (212 files, 18,450 lines)`;
const sinceBase = (title) => Object.freeze({
  request: `${title}: the changes since base commit {base}, judged against the whole app.`,
  deep: `${title}: the changes since commit {base}, judged against the whole app.`
});
/**
 * A pass's runs as Genesis lists them from 1.10.50 (passRuns in its src/index/prompt.js), every run reading every file:
 * the whole app deeply, sized, and, given `since`, the changes since the commit that marks the pass's last record (from
 * 1.10.51 the commit carrying it, or the one its --at repair names), deeply, carrying that commit (Genesis offers it only
 * while the commit is in HEAD's history). Vibe64 counts the
 * files changed since `commit`. genesisPasses.integration.test.js checks both against the installed Genesis.
 * @param {{ title: string, request: string }} pass
 * @param {{ commit: string, commitsSince: number } | null} [since]
 */
const deepPassRuns = (pass, since = null) => Object.freeze([
  Object.freeze({ id: "whole", label: sized("Whole app"), request: pass.request, ...SIZE }),
  ...(since ? [Object.freeze({
    id: "since-last",
    label: `Since last completed (${since.commit}, ${since.commitsSince} ${since.commitsSince === 1 ? "commit" : "commits"})`,
    request: `${pass.title}: the changes since commit ${since.commit}, judged against the whole app.`,
    commit: since.commit,
    commitsSince: since.commitsSince
  })] : [])
]);

const GENESIS_PASSES = Object.freeze([
  {
    id: "deslop",
    title: "Deslop",
    description: "Simplifies the app's code without changing what it does: no repeated helpers, unclear code or code that ignores the project's patterns.",
    recommend: { when: "after-change", hint: "after each saved change" },
    request: "Deslop the whole app."
  },
  {
    id: "ui-pass",
    title: "UI pass",
    description: "Makes screens follow the design rules of the project's technology exactly, without changing what they do.",
    recommend: { when: "after-change", hint: "after a change to the screens" },
    request: "UI pass the whole app."
  },
  {
    id: "identity-pass",
    title: "Visual identity",
    description: "Gives the app a look of its own: one seed colour, artwork drawn for its content, a logo, empty states, a loading screen and a sign-in page.",
    recommend: {
      when: "on-request",
      hint: "only when a person asks for it by name: once a first working version exists, and again only for a rebrand or a big new area, named as its scope"
    },
    request: "Give the whole app its visual identity."
  },
  {
    id: "quality-pass",
    title: "Quality pass",
    description: "Makes the app hold up in use: loading, empty and error states, edge cases, refusals the person understands and accessibility, checked by using it.",
    recommend: { when: "periodic", hint: "after a stretch of changes, about every few weeks of active work" },
    request: "Quality pass the whole app."
  },
  {
    id: "data-pass",
    title: "Data pass",
    description: "Makes data hold up at real sizes: queries that grow with the rows read, enforced constraints, safe migrations and indexes for real filters, tested at realistic sizes.",
    recommend: { when: "periodic", hint: "after a stretch of changes, about every few weeks of active work" },
    request: "Data pass the whole app."
  },
  {
    id: "security-pass",
    title: "Security pass",
    description: "Makes the app refuse what it should: permission checked on every action, guarded sign-in, inputs checked at the boundary, no exposed secrets and safe production settings, each fix proved by trying the attack.",
    recommend: { when: "periodic", hint: "after a stretch of changes, about every few weeks of active work, and before a first release" },
    request: "Security pass the whole app."
  },
  {
    id: "ux-pass",
    title: "User experience pass",
    description: "Makes the main things people do short and clear: fewer steps and decisions, easy to find, plain words, good defaults and mistakes easy to undo, each task walked before and after.",
    recommend: { when: "periodic", hint: "after a stretch of changes, about every few weeks of active work, and before new people start using the app" },
    request: "User experience pass the whole app."
  },
  {
    id: "speed-pass",
    title: "Speed pass",
    description: "Makes the app fast: screens that load only what they need, and requests, jobs and startup that do each piece of work once, each wait measured before and after with nothing weakened. The Test pass owns the tests' speed.",
    recommend: { when: "periodic", hint: "after a stretch of changes, about every few weeks of active work, and whenever pages, saves or startup feel slow" },
    request: "Speed pass the whole app."
  },
  {
    id: "review",
    title: "Review",
    description: "Checks the work against what the app should do: a test that would fail without each changed behavior, no test weakened by the change (the suite itself is the Test pass's), and gaps between intent, code and explanation, fixing each defect after its failing test.",
    recommend: { when: "after-change", hint: "after each saved change" },
    request: "Review the whole app."
  },
  {
    id: "test-pass",
    title: "Test pass",
    description: "Makes the test suite prove what the app does, quickly: a test that fails without each behavior, every file owning its data and reaching no outside service, preparation once per run and files in parallel, every failure named by the run, and guidance that says exactly how the suite runs.",
    recommend: { when: "periodic", hint: "after a stretch of changes, about every few weeks of active work, and whenever tests are slow, flaky or hard to trust" },
    request: "Test pass the whole app."
  }
].map((pass) => Object.freeze({
  ...pass,
  recommend: Object.freeze(pass.recommend),
  skill: `genesis-${pass.id}`,
  stackGuidance: false,
  lastRun: null,
  unavailable: null,
  runs: deepPassRuns(pass),
  // The runs over the changes since a base commit a host chooses ({base}), which Genesis never records; none for a pass
  // that runs only when a person names it.
  sinceBase: pass.recommend.when === "on-request" ? null : sinceBase(pass.title)
})));

// The Visual identity as Genesis up to 1.10.41 lists it: recommended once a first working version exists, with runs over
// a base, which a Master pass that names no passes runs. Vibe64 runs it only when a person names it there too.
const EARLIER_GENESIS_IDENTITY_PASS = Object.freeze({
  ...GENESIS_PASSES.find(({ id }) => id === "identity-pass"),
  recommend: Object.freeze({ when: "first-version", hint: "once a first working version exists" }),
  sinceBase: sinceBase("Visual identity")
});

// Genesis's UI masterclass pass, which runs only when a person names it: Genesis recommends it on request, offers no
// run over a base commit (sinceBase), and a Master pass that names no passes leaves it out (onlyWhenNamed).
const GENESIS_UI_MASTERCLASS_PASS = Object.freeze({
  id: "ui-masterclass-pass",
  title: "UI masterclass pass",
  description: "Rebuilds the whole app's UI and UX to the design system's own standard, screen by screen, shared and generated screens first, until two fresh experts find nothing on each: rare, long and costly, so it runs only when you ask for it by name.",
  recommend: Object.freeze({ when: "on-request", hint: "only when a person asks for it by name: it is rare, long and costly" }),
  request: "UI masterclass pass the whole app.",
  skill: "genesis-ui-masterclass-pass",
  stackGuidance: false,
  lastRun: null,
  unavailable: null,
  runs: deepPassRuns({ title: "UI masterclass pass", request: "UI masterclass pass the whole app." }),
  sinceBase: null
});

const GENESIS_MASTER_PASS = Object.freeze({
  id: "master-pass",
  title: "Master pass",
  description: "Runs every pass, one after another, or the passes you choose, committing each, and asks you before one whole test suite run at the end.",
  request: "Master pass the whole app.",
  skill: "genesis-master-pass",
  lastRun: null,
  lastPasses: null,
  unavailable: null,
  passes: Object.freeze(["review", "test-pass", "security-pass", "data-pass", "quality-pass", "speed-pass", "ux-pass", "ui-pass", "deslop"]),
  onlyWhenNamed: Object.freeze(["identity-pass", "ui-masterclass-pass"]),
  runs: Object.freeze([Object.freeze({
    id: "whole",
    label: sized("Whole app"),
    request: "Master pass the whole app.",
    selectedRequest: "Master pass ({passes}) the whole app.",
    ...SIZE
  })])
});

// The Master pass as Genesis up to 1.10.41 lists it: the Visual identity runs in its place when no passes are named.
const EARLIER_GENESIS_MASTER_PASS = Object.freeze({
  ...GENESIS_MASTER_PASS,
  passes: Object.freeze(["review", "test-pass", "security-pass", "data-pass", "quality-pass", "speed-pass", "ux-pass", "identity-pass", "ui-pass",
    "deslop"]),
  onlyWhenNamed: Object.freeze(["ui-masterclass-pass"])
});

export {
  EARLIER_GENESIS_IDENTITY_PASS,
  EARLIER_GENESIS_MASTER_PASS,
  GENESIS_MASTER_PASS,
  GENESIS_PASSES,
  GENESIS_UI_MASTERCLASS_PASS,
  deepPassRuns
};
