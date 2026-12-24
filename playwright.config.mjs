import { defineConfig } from "@playwright/test";
import { browserTestConfig } from "@jskit-ai/jskit-catalog/browser-tests";

import { withTestAppEnvironment } from "./tooling/run-targeted-tests.mjs";
import { loadTimeBudgets } from "./tooling/test-time-budgets.mjs";

// The specs run as APP_ENV=test, as JSKIT's browser-test servers do, whatever the shell says: Playwright's runner
// loads this config before it starts its workers, which inherit its environment, and each worker loads it again, so
// what a spec starts in its own process reads test too. A Vibe64 session's shell carries development, which hid that
// the workers had no APP_ENV where CI sets none (a Verify run, 23 Dec 2026). A shell whose APP_ENV is staging or
// production is refused (withTestAppEnvironment).
process.env.APP_ENV = withTestAppEnvironment(process.env).APP_ENV;

// JSKIT's browser-test harness: it builds the app once (reused while its
// sources are unchanged) and starts one app server per worker on
// PLAYWRIGHT_PORT + N (free ports it takes when PLAYWRIGHT_PORT is unset), each
// through the single-server harness with its own throwaway state, so tests
// running at once never share a server. With PLAYWRIGHT_BASE_URL, the tests use
// that running target instead, one worker at a time, with the login state its
// host supplies in PLAYWRIGHT_STORAGE_STATE. VIBE64_E2E_EXISTING_SERVER=1 makes a
// Vibe64 server the person started on PLAYWRIGHT_PORT (4173 when unset) that target.
if (process.env.VIBE64_E2E_EXISTING_SERVER === "1" && !String(process.env.PLAYWRIGHT_BASE_URL || "").trim()) {
  process.env.PLAYWRIGHT_BASE_URL = `http://127.0.0.1:${String(process.env.PLAYWRIGHT_PORT || "").trim() || 4173}`;
}

// A whole run's host sets the failure limit on every part (V64_TEST_MAX_FAILURES): that many failing tests means
// something systemic, so the run stops there instead of running every test to its timeout.
const maxFailures = Number.parseInt(process.env.V64_TEST_MAX_FAILURES || "", 10);

const harness = browserTestConfig({
  server: "node ./tests/e2e/support/start-web-server.mjs",
  // The whole suite needs longer than the harness's 20 minutes: its measured
  // wall-clock bound is in tooling/test-time-budgets.json.
  globalTimeout: loadTimeBudgets("browser").wallMs
});

export default defineConfig({
  ...harness,
  // Every test sets up its own page, mocks and folders; none depends on
  // another, so a file's tests spread across the workers too.
  fullyParallel: true,
  ...(maxFailures > 0 ? { maxFailures } : {}),
  // The time budget reporter fails a run that went over tooling/test-time-budgets.json.
  reporter: [...harness.reporter, ["./tests/e2e/support/time-budget-reporter.mjs"]],
  use: {
    ...harness.use,
    // The app's reduced-motion setting (src/styles/vibe64-m3.css, and src/main.js
    // for Vuetify's menus and dialogs) ends transitions at once, so no step waits
    // out a menu, dialog, expand or route animation, measures an element still
    // moving into place, or taps a menu still fading in. Playwright reads this
    // only from contextOptions, not from use itself.
    contextOptions: { reducedMotion: "reduce" }
  }
});
