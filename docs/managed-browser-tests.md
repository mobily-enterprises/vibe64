# Browser tests with a separate Preview target

Use a declared test target when browser tests write fixtures or reset data that
must stay separate from the ordinary application's working data. This works
through the same Vibe64 commands for Claude Code, Codex and OpenCode, on any host
that supplies the project's declared runtimes and resources.

For interactive inspection, `vibe64-helper preview status --json` exposes the
managed proxy as `endpoints.browser.url` and the observed page as `currentPage.url`.
`vibe64-helper preview inspect-url` returns that page's usable proxy URL and fails
if Preview is unavailable. The raw `diagnostics.directApplicationEndpoint` is
for diagnostics and the native application test runner, not interactive navigation.
Inside `vibe64-helper preview browser eval`, navigate relative to the canonical
proxy with `await page.goto(new URL('/your-path', preview.url).href)`. Select a
named application identity with `vibe64-helper preview browser identity <name>`.
That command always exchanges through Preview, including after navigation to a
direct application port.

```sh
vibe64-helper preview targets --json
vibe64-helper playwright --target test-app test --config playwright.test.config.mjs
# Or run an existing package script containing the project's Playwright command:
vibe64-helper playwright --target test-app npm-run test:e2e
```

Node integration tests that launch Playwright themselves can explicitly declare
an npm script named `test:playwright:<name>`. Run that script through the same
`vibe64-helper playwright npm-run` command so the host admits a browser workload,
including its child threads. For Vibe64's Preview lifecycle integration check,
use `vibe64-helper playwright npm-run test:playwright:preview-targets`.
Ordinary shell jobs have a smaller task budget; one test worker does not bound
the number of Node and Chromium threads.
Managed test fixtures can set `VIBE64_TEST_FIXTURE_ROOT` to a permitted checkout
directory. Keep `TMPDIR` short for control sockets; fixture source placement
and socket placement are independent.

The target id is project-defined; `test-app` is an example, not a reserved name.
Each such target is a test server the project declares: Vibe64 starts it with
the project's own Run command and its own disposable data, so it is the
project's harness, not a bypass of it. Specs create the data they need in their
fixtures, and tests that write never use the person's development target.
Vibe64 waits for that target, creates browser login state using its declared
Preview identity command, and supplies `PLAYWRIGHT_BASE_URL` to the suite.
The login state is created through Preview and then moved to the address the
suite tests, so its cookies reach the application; Preview's own cookie stays
behind.
A run that tested leaves the test target up and restores the previously running
target when the agent's turn ends or Preview is next started, restarted or
stopped, so a repeated run does not wait for the person's app in between; a run
refused, timed out or cancelled restores it at once. If Preview was stopped, it
stops the test target again.
A test target serves the build its Run step made when it started, so a run, or
`vibe64-helper preview ensure --target <id>`, that finds it running from before
the session's tree last changed (a commit, a merge, an edit, new dependencies)
starts it again on the current tree first; one running on the current tree is
reused at once, by the next run too (ignored files, such as `test-results/` or a
build, are no part of the tree). Every run on a test-data target prints which
tree it tested and what its start did: `Test target <id> already serves the
session's tree commit <sha>, tree <id>: reused.`, `... started on the session's
tree ...`, or `... restarted: <old tree> → <new tree> ...`
(`launchTree.js`'s `testTargetTreePlan`, the one place every start goes through).
Cancellation waits for the managed command and its child processes to stop before
restoring Preview. Failed cleanup or restoration keeps the run visible and blocks
a replacement suite until recovery succeeds.
Stopping or closing the session takes precedence over restoring its application.

While the suite owns Preview, another target change or restart is refused. The
person sees the test application in Preview during the run. Other sessions have
their own target selection; shared resources still require application-level
coordination. Do not run two suites that reset the same test database at once.

Batch related tests into one invocation: the entire suite gets one target startup
and one restoration. Separate invocations each switch and restore Preview. Vibe64
does not switch targets between individual tests or add background retry loops.

## Browser suites in any language

A project declares each browser suite's own command in `genesis/stack.md`, under
`## Browser suites` (`vibe64-helper spec browser-suites` prints the grammar),
whatever its language:

```md
## Browser suites

### Suite `e2e`: End-to-end tests

- Runtimes: `python`
- Run: `pytest` `tests/e2e`
- Target: `test-app`

### Suite `dusk`: Laravel Dusk

- Runtimes: `php`
- Run: `php` `artisan` `dusk`
- Serves itself.
- Driver: `chromedriver`
```

Run is the command a laptop or CI runs: `pytest tests/e2e` (pytest-playwright),
`php artisan dusk`, `vendor/bin/pest --browser`, `bundle exec rspec spec/system`,
`mvn verify -Pe2e`, `npx playwright test`. It must pass with no Vibe64 present,
starting its own server or reading the base URL its own configuration sets; it
never needs a Vibe64 variable. Every Vibe64 variable below is an override the
suite may read. Declare the same command under `## Verification` so a whole run
covers it.

```sh
vibe64-helper playwright suite e2e
vibe64-helper playwright suite e2e -k checkout   # arguments are appended
```

Vibe64 reads the suite from the Stack on every run, so the agent names only its
id, and runs its command unchanged in its Workdir with its Runtimes on PATH, in
the same unit as any managed suite: the browser task budget, and every process it
starts (browsers, drivers, servers) ended when it ends, is cancelled, times out
or is refused.

- **`- Target:`** names a web output target with `- Data: test`, never the
  person's development target; the Stack check refuses any other. Vibe64 starts
  it from the project's Run command, as for `--target`, one app server unless
  `--workers <n>` asks for more (`--target` may only repeat the declared one),
  and restores Preview as above. The suite's process gets the target's address
  in `VIBE64_TEST_BASE_URL`, `PLAYWRIGHT_BASE_URL` and `PYTEST_BASE_URL`
  (pytest-playwright reads it as `--base-url`), its test database as a test
  target's suite does, and, when the target declares a Preview identity, the
  signed-in state in `VIBE64_TEST_STORAGE_STATE` (the same file as
  `PLAYWRIGHT_STORAGE_STATE`). With several app servers,
  `VIBE64_TEST_WORKER_TARGETS` repeats `PLAYWRIGHT_WORKER_TARGETS`.
- **`- Serves itself.`** is a suite that always starts its own app server, such
  as Dusk's `artisan serve` or Django's live server, the way a
  `test:playwright:<name>` script launches Playwright itself. Vibe64 starts no
  target and gives no base URL or login. The suite and every server it starts run
  in the run's unit, and every database name the Stack binds names the
  browser-test database (`BROWSER_TEST_DB_NAME`), never the development one;
  without one declared, those names refuse to connect, as on development data.
  So a suite that writes still writes only to a test database.
- **Browsers.** The suite gets the host's runtime: `PLAYWRIGHT_BROWSERS_PATH`,
  its Chromium in `CHROME_BIN` and `CHROME_PATH`, `CHROMEDRIVER_PATH` when the
  runtime has a chromedriver, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and
  `SE_OFFLINE=true` (Selenium Manager downloads nothing). Playwright in any
  language (`playwright` on PyPI, Java, .NET) is pinned to the
  `platformVersion` that `vibe64-helper playwright readiness` reports, whose
  browsers the runtime holds. `- Driver: chromedriver` declares that the suite
  drives Chromium through chromedriver (Selenium, Dusk, Capybara's Selenium
  driver); on a host whose runtime has none, the run is refused before anything
  starts, naming the runtime's folder and Chromium, and nothing is downloaded.

The login state is a Playwright storage-state file, readable in any language:

```json
{"cookies":[{"name":"app_session","value":"…","domain":"127.0.0.1","path":"/",
  "expires":-1,"httpOnly":true,"secure":false,"sameSite":"Lax"}],
 "origins":[{"origin":"http://127.0.0.1:4104","localStorage":[{"name":"…","value":"…"}]}]}
```

Playwright in any language takes it as its storage state
(`browser_context_args` in pytest-playwright); another driver opens the base
URL and adds each cookie. Its cookies are already fitted to the base URL: pass
them on unchanged.

A pytest-playwright suite that runs both ways needs only its own fallback:

```python
@pytest.fixture(scope="session")
def base_url(pytestconfig):
    configured = pytestconfig.getoption("base_url")  # --base-url or PYTEST_BASE_URL
    if configured:
        yield configured
        return
    ...  # start the app on a free port, yield its URL, stop it

@pytest.fixture(scope="session")
def browser_context_args(browser_context_args):
    state = os.environ.get("VIBE64_TEST_STORAGE_STATE")
    return {**browser_context_args, **({"storage_state": state} if state else {})}
```

## Parallel test targets

A test target whose Run step takes `{workers}` runs a suite in parallel: it
serves one app server per Playwright worker, worker *i* on `{port}`+*i*, and the
project's harness gives each its own copy of the test database. Every other
target serves one server, as before.

- **How many.** The machine's test budget decides: a worker is a browser and an
  app server, so a run gets half of the budget, which is `V64_TEST_CONCURRENCY`,
  else half of the CPUs the process may use: a quarter of the CPUs by default
  (4 workers on 16 CPUs). `vibe64-helper playwright --target <id> --workers <n>`
  asks for another count, never above the budget. A run never plans more than
  80% of the memory free for its work, at one app server's measure plus 512 MiB
  for Chromium per worker, and gets at least one and at most 64. The measure is
  the peak the last run's largest app server reached, which JSKIT's launcher
  records in the target's folder (`browserTestServerPeakBytes()`), else the
  target's Running high estimate; without either a worker is 1.5 GiB. A host
  that cannot tell its free memory runs one.
- **What the suite gets.** `PLAYWRIGHT_WORKER_TARGETS` lists each worker's
  server and signed-in state as JSON, `[{ "baseURL", "storageState" }]`; worker
  0's are also `PLAYWRIGHT_BASE_URL` and `PLAYWRIGHT_STORAGE_STATE`. Each worker
  signs in on its own server, through that server's Preview identity command,
  and the states sit in the run's own directory, which Vibe64 removes when the
  run ends. JSKIT's `browserTestConfig()` reads the list. Any other config must
  give each Playwright worker its entry; one that never reads the list gets a
  warning, because every worker would test the first server and its database.
  Under `--target`, Playwright's own `--workers` and `-j` are refused: the
  count is Vibe64's.
- **How it ends.** A run with several servers closes its target as it ends and
  brings back the previous Preview at once, since its target holds a server and
  a database copy per worker. A run with one keeps the target up until the
  turn's end, as above.
- **While it runs.** `vibe64-helper preview status --json` lists the servers in
  `diagnostics.testWorkers`. The suite's execution and the target's workflow
  declare their worker count, so a managed host admits the run as that many.

Inspect the current run before diagnosing a stuck test:

```sh
vibe64-helper playwright status
vibe64-helper playwright cancel <run-id>
```

Status includes the run ID, target, phase and elapsed time. Cancel waits for cleanup
and restoration; repeated concurrent requests join that operation. If cleanup or
restoration fails, address the reported cause and retry cancellation with the same
ID. An old ID cannot cancel a newer run. Do not kill individual child PIDs or delete
ownership records. Recheck status before reporting that Preview is still blocked.

If the host offers approval for a marginal memory fit, this same command can
wait for up to five minutes after restoring the normal Preview. Chat shows
Waiting for memory approval. The owner can use Review memory to Start anyway
or Cancel test; closing the dialog or reloading the page does not cancel it.
Approval rechecks current capacity and the original assistant owner before
resuming the same suite. Do not start a replacement command while it waits.
Cancellation or expiry means tests were not run, not that assertions failed.
An ended command cannot be resumed later; retry it explicitly only after the
reported constraint has been addressed. Hard safety failures cannot be approved.

After a host service restart, inspect `vibe64-helper preview status --json`; the terminated
service cannot run its cleanup. Select the normal target explicitly if necessary:

```sh
vibe64-helper preview ensure --target app --wait --json
```

This command deliberately leaves its chosen target running. Use the scoped
`vibe64-helper playwright --target ...` command when automatic restoration is wanted.

## Resource failures during a browser test

A host may report that the kernel refused new processes or threads during the
failed command. Preserve that diagnostic and its incident ID alongside the
Playwright error. A configured task limit counts OS threads as well as processes;
`--workers=1` does not restrict Chromium to one OS task. Have the platform operator
inspect the recorded limit evidence and actual browser demand before retrying.
Increasing browser timeouts or weakening assertions does not address task denials.
The reported configured maximum alone does not prove which ancestor limit bound
the operation. A generic timeout without resource evidence remains undiagnosed.

## Application setup

A JSKIT project has its test target from its first commit. Genesis's `jskit`
Stack piece, which `stack add` writes into a new project's `genesis/stack.md`,
declares `test-app` beside the normal `app` target:

```md
### Target `test-app`: Test Preview

- Mode: `interactive`
- Data: `test`
- Runtimes: `nodejs`
- Run `Serve on the test database`: `node_modules/.bin/jskit` `browser-test-server` `{host}` `{port}` `{workers}`
```

`jskit browser-test-server` serves `{workers}` servers of the app's own
`browserTestConfig()`, worker *i* on `{port}`+*i*: the production build, the
database its `prepare` module gives that worker (from `BROWSER_TEST_DB_NAME` in
JSKIT's database patterns), its test-only `env` and `APP_ENV=test`. Both JSKIT database pieces bind
`BROWSER_TEST_DB_NAME` and `TEST_DB_NAME` as optional database names, so a host
that provisions a project's database gives the browser suite and the Node
database tests one each. `vibe64-helper playwright --target test-app npm-run
test:e2e` then runs the project's own suite on that database. A JSKIT project
whose own `## Outputs` predates the target adds the block above, and one whose
test target starts a development server takes its Run step; any other project
adds a target of its own as below, serving its production build as `jskit
browser-test-server` does.

Keep the normal target as the default. Add another web target with
``- Data: `test` `` to the existing `## Outputs` section in `genesis/stack.md`,
using scripts that actually exist. `vibe64-helper spec outputs` (`npx vibe64 spec
outputs` outside a session) prints the exact grammar and a test-target example.
The launcher is application-owned, not a command provided by Vibe64. A test
target serves the application's production build, never a development server:
built once per tree and reused while a digest of its sources is unchanged, one
app server per worker, so the suite tests the code Staging and Production run.
Use the Outputs contract's `{host}`, `{port}` and `{workers}` arguments rather
than starting another fixed-port server. A Data `test` target enforces isolated
test data and enables the persistent Test Preview banner; target and database
names are not used as heuristics. Managed test phases remain visible during
startup, execution, restoration and recovery even for targets without Data.

The application launcher must:

1. Validate the exact disposable test resource before resetting anything. When
   `TEST_DB_NAME` is supplied, use that exact database; do not derive another name.
   Check that it differs from the ordinary database before selecting it for the
   server process. Preserve any existing reset safeguards.
2. Prepare only that database and its fixtures. Choose its connection for the
   test server process without editing managed Env or generated `.env` files.
   Account for every connection alternative the application understands, such
   as `DATABASE_URL` taking precedence over `DB_NAME`.
3. Disable or replace real email, invoice delivery, payment requests and other
   external effects using the application's test controls. Changing the database
   alone does not disable those effects.
4. Report readiness only after fixtures and the server are ready. The suite must
   verify the actual server's test identity before sending destructive requests;
   the test runner's own environment and a target named “test” are not proof.

Keep ordinary browser startup incremental. Retain the isolated schema and its
migration ledger, apply pending migrations, and reset test data deterministically
before seeding fixtures. Preserve migration-owned baseline data required by the
application. Fresh-schema migration checks remain a separate test operation.
A project's Stack declares its browser suite as its own entry under
`## Verification`, beside its lint, unit, database and client tests and build,
so a whole run runs the suite, never a listing of it; `vibe64-helper spec
checks` gives the coding agent that rule and what a check gets wherever a host
runs it.

Batch related browser cases into one managed invocation so they share startup,
the build and restoration. If startup is slow, measure the build, migrations,
fixture preparation and server startup before retrying or extending a deadline.

If login is required, declare the existing Preview identity protocol beneath
this target. Its application-owned identity executable must select the same test
database before resolving identities or producing cookies. Do not reuse an
identity executable that still reads the normal database.

The Playwright configuration must use `PLAYWRIGHT_BASE_URL` and
`PLAYWRIGHT_STORAGE_STATE` when supplied, and omit its own `webServer` in
that case. Keep standalone execution working with the application's own setup.
JSKIT's `browserTestConfig()` (`@jskit-ai/jskit-catalog/browser-tests`) does
all three. When Vibe64 supplies a login and the configuration neither reads
`PLAYWRIGHT_STORAGE_STATE` in its code (a comment does not count) nor uses
`browserTestConfig()`, the run warns that its tests run signed out.
Do not overwrite `DB_NAME` in the test runner just to satisfy a safety check:
that cannot prove which database the independently running server uses.

The login state belongs to the host, which already fits it to the address the
suite tests: pass `process.env.PLAYWRIGHT_STORAGE_STATE` unchanged to
`use.storageState`. When Vibe64 supplies a login, it refuses to start the suite
if any `playwright*.config.*` file at the application root tampers with that
state, and says which file and why. Ignoring comments, a configuration that
names `PLAYWRIGHT_STORAGE_STATE` or `PLAYWRIGHT_WORKER_TARGETS` (the list of a
parallel run's app servers, each with its own state file) tampers when it:

- mentions `cookies` or `origins`, the contents of the state file; or
- passes either variable, or a variable assigned from one, to a file read:
  `readFileSync`, `readFile`, `createReadStream`, `open`, `openSync`,
  `copyFile`, `copyFileSync`, `require` or `import`.

If tests run signed out with the unchanged state, that is a host defect: report
it with the evidence (the command, its output and the signed-out page) and do
not work around it in the project. JSKIT's `jskit/playwright-login-unchanged`
lint rule reports such configurations before a run.

When test resources, an isolated identity flow, or external-effect controls are
missing, report the specific missing prerequisite. Vibe64 manages the declared
processes; it cannot invent a safe testing contract for an arbitrary application.

## What a session's browser run covers

A session runs its own source's browser suite against a declared Data `test`
target, as above, or a declared suite that serves itself (above). It does not
run, and is not meant to run:

- a suite in a connected copy, which is the connected project's to run in its
  own session; and
- a suite in its self-starting mode run through `test` or `npm-run`, whose own
  harness builds the app and starts its servers and databases (a Playwright
  `globalSetup` or `webServer`). Under `vibe64-helper playwright` the suite gets
  `PLAYWRIGHT_BASE_URL`, so a configuration that follows `browserTestConfig()`
  runs managed against the target instead. A harness that must start its own
  servers is declared under `## Browser suites` with `- Serves itself.`, which
  runs its servers in the run's unit on the browser-test database.

New projects follow JSKIT's managed-runner guidance (`browserTestConfig()`,
with its managed target), so neither case arises for them.

The shared assistant session instructions include this workflow. New or refreshed
provider contexts receive updated instructions through their normal lifecycle;
an already active conversation may need an explicit instruction to read this
guide and run `vibe64-helper preview targets --json`.
