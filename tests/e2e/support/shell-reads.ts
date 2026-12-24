import { WORKSPACE_SLUG } from "./base-shell-data.ts";

/**
 * A project page showing a session (the address's ?session=) reads whether a browser is lent to it
 * (packages/vibe64-browser-loan), at the editor's route that names the project: none, and the viewer cannot lend, so
 * neither the banner nor the Lend switch shows. Unanswered, it reaches the test server, which serves another project
 * and refuses it with 404, and the page shows that it couldn't check the loan. mockDirectChatSession answers it too;
 * browser-loan.spec.ts answers it in its own words.
 */
const BROWSER_LOAN_READ = Object.freeze([
  `/vibe64/projects/${WORKSPACE_SLUG}/browser-loan`,
  { active: false, lentByName: "", endsAt: null, connected: false, lastCommand: null, canLend: false }
] as const);

/**
 * The reads the editor shell makes on every page, whatever the scenario, answered as nothing to show: no crash that
 * nobody acknowledged, no planned restart, and no browser lent to the session shown. Every mock layer that refuses
 * requests it does not list (the assistant status server, the integration shell mocks and the self-contained smoke)
 * answers these from here, so a read the shell adds is answered once, for every spec. Paths are under /api, as
 * `routeApiEndpoint` takes them.
 */
const SHELL_READS = Object.freeze([
  ["/studio/health/crashes/summary", { ok: true, canAcknowledge: true, unacknowledged: 0, latest: null }],
  ["/studio/health/planned-restart", { ok: true, active: null, restarted: null }],
  // Colleague's secure request cards read the person's pending requests while Colleague shows: none.
  ["/vibe64/secure-requests", { ok: true, requests: [] }],
  BROWSER_LOAN_READ
] as const);

export { BROWSER_LOAN_READ, SHELL_READS };
