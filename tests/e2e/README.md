# Vibe64 E2E Tests

`npm run test:e2e` runs the whole browser suite: every spec under `tests/e2e`, `base-shell.spec.ts`
included. It is a part of `npm run verify`, so every whole run (and every plan's final check) runs it.
The scripts name no spec file or folder: the folder is only `playwright.config.mjs`'s `testDir`, so
`npm run test:e2e -- tests/e2e/pages.spec.ts` runs exactly the files given, and a narrower run picks
its tests by tag:

- `npm run test:e2e:smoke`: a quick local run, the tests tagged `@smoke` (the self-contained smoke,
  direct-chat and session-renewal specs) and `@preview-lifecycle`.
- `npm run test:e2e:preview`: the managed-preview lifecycle tests, tagged `@preview-lifecycle`.
- `npm run test:e2e:shell`: the Studio shell tests of `base-shell.spec.ts`, tagged `@base-shell`.

In a Vibe64 session, never start any `npm run test:e2e` command above (or `playwright test`) yourself: every one runs
through the managed browser runner, `vibe64-helper playwright` (for example
`vibe64-helper playwright --target test-app npm-run test:e2e:smoke`). `vibe64-helper spec browser-tests` describes it.

A test joins a run with Playwright's `{ tag: "@name" }` on its `test` or `test.describe`. The specs
mock Studio API responses before loading the app.

Playwright only transpiles the specs and their support files, so `npm run lint` is their one check:
ESLint reads them with the TypeScript parser and the types `tests/e2e/tsconfig.json` names, applies the
rules of the JavaScript beside them (typescript-eslint's `no-unused-vars` in place of ESLint's), and
reports a Playwright call left without `await` (`@typescript-eslint/no-floating-promises`).

`playwright.config.mjs` is JSKIT's browser-test harness, `browserTestConfig()` from
`@jskit-ai/jskit-catalog/browser-tests`. A local run tests the app's production build in `dist/`,
which it makes once and reuses while the app's sources and installed JSKIT packages are unchanged, so
the pages load bundled client code that matches the installed packages. It starts one app server per
worker through the single-server harness `tests/e2e/support/start-web-server.mjs`: worker N tests
against its own server on port `PLAYWRIGHT_PORT + N`. Without `PLAYWRIGHT_PORT`, a local run takes
free consecutive ports (from 20000 up) and gives them to its workers in `PLAYWRIGHT_PORT`, so no two
tests running at once share a server and concurrent checkouts never take the same ports.
Each server's output is in `test-results/browser-test-servers/worker-N.log`. With
`PLAYWRIGHT_BASE_URL`, the tests use that running target instead, one worker at a time, with the login
state its host supplies in `PLAYWRIGHT_STORAGE_STATE`; `VIBE64_E2E_EXISTING_SERVER=1` makes a Vibe64 server you
started on `PLAYWRIGHT_PORT` (`4173` when it is unset) that target.

Tests run in parallel, spread across the workers one test at a time (`fullyParallel`): no test
depends on another's order or state. The worker count is `--workers` (or `-j`) when given, else
`PLAYWRIGHT_WORKERS`, else one worker for every two threads of the machine's test budget
(`V64_TEST_CONCURRENCY`, else half the CPUs), at least one, because each worker's test process,
browser and app server keep about two threads busy. Each test has its budget in `test-time-bounds.json`
(`browser.testMs`, 30 s unless the file says otherwise, or the test's own measured exception), and the
harness's reporter fails by name a test that went past it; Playwright stops a test that hangs at the
largest of those budgets. An action has 15 s and a navigation 30 s, and the whole run stops at the browser suite's wall-clock bound in
`tooling/test-time-budgets.json`. A trace is kept only for a failed test, with a DOM snapshot of every
action and no screencast, whose frames cost about a quarter of the suite's CPU. Every run ends with
its 10 slowest tests, then its slowest files against their time budgets.

Each server keeps its state and project folders in its own temporary directory, never the person's
own Vibe64 state. Playwright stops the servers with SIGTERM, and each directory is removed when its
server exits. JSKIT's launcher also stops them when Playwright is killed, and refuses a run whose
port already answers, so a server left by another run is never taken for this run's.

`base-shell.spec.ts` covers the Studio shell through the modules in `base-shell/`; it runs with the
rest of the suite, and `npm run test:e2e:shell` runs it alone when changing the shell behaviors it covers.

## In CI and the final check

The whole suite is a part of `npm run verify`. GitHub's `Vibe64 Verify` workflow runs it on every
push and pull request in 12 shards (`npm run test:e2e -- --shard=I/12 --forbid-only`) beside the
server shards and the other checks, so a broken browser test shows on the commit that broke it. The
config is `fullyParallel`, so shards split by test and together run every test once. A failed shard
keeps its `test-results` folder (traces of the failed tests) as the `browser-test-results-I` artifact
for 14 days:

```sh
gh run list --workflow=jskit-verify.yml
gh run view RUN_ID --log-failed
gh run download RUN_ID --name browser-test-results-I --dir browser-test-results
```

In a session, the Stack declares the suite as the `browser` part of Verification, so a plan's final
check runs it on the test machines beside the other parts. A whole run's host sets
`V64_TEST_MAX_FAILURES`, and the suite then stops at that many failed tests.

The CI job needs no secrets and deploys nothing. Tests that need a composed Colleague host
(`VIBE64_E2E_COLLEAGUE_HOST`, in `direct-chat.spec.ts`) skip there, as they do in any run without it.
