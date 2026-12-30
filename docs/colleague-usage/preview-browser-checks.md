# Browser checks from chat

Ask the coding agent in chat to test the running application in a browser and
specify the flow to check. The agent uses the session's managed browser tools;
you do not need to provide an execution ID or change application code to enable
them. Application login may still require your credentials or interaction.
The managed browser is the agent's own copy of the app, not your Preview. To
see a page yourself, ask the agent to show it to you: it then opens that page in
your Preview; see [Ask the AI to show you a page](preview.md#ask-the-ai-to-show-you-a-page).
The managed browser keeps its page and login between the coding agent’s tool
commands. After each command the page keeps running for 30 seconds, so a short
wait before the next check still sees the page's own work. Then the page pauses
and uses no processor time until the agent's next browser command: its
animations, timers and background requests resume with that command, and an
application's live connection may reconnect then.
Five minutes after the agent's last browser command the browser closes, and the
next command opens a fresh page. The browser keeps its login through that close,
a Preview restart or stop and a lost editor connection; resetting the managed
browser or archiving the session ends it, and the application can still sign it
out. If it repeatedly loses login during ordinary checks, ask
the coding agent to inspect browser lifecycle errors; shortening waits is not a
recovery for a stopped browser.
If a check reports **Launch preview token is missing or invalid**, use the
current Preview link and the session's managed browser, not a copied link from
another session or from before Vibe64 restarted. Managed browser code can
navigate to `preview.url` using its existing authenticated context; that URL
does not expose the access token.
A persistent token error needs browser-access investigation, not a pool restart.

The coding agent runs managed test suites and live Preview browser checks one
after the other. A suite owns Preview until its cleanup finishes; the agent can
read status and logs while waiting, then confirms there is no active test run
before live inspection. This also applies after cancelling a suite. A suite on
a test target leaves that target in Preview for the agent's next run: the
previous Preview returns when the agent's turn ends, or first when the agent
ensures Preview for a live check or you press **Restart**. If cleanup fails, ask
the coding agent to recover that existing run before another check; if only
bringing your app back failed (the workspace had no room for it, say),
**Restart** starts it again, and the end of the agent's next turn tries too.
A Vibe64 restart while the test target waits brings back your own target, with
its settings, not the test target. **Test Preview**
identifies the test environment while it is selected. Colleague can explain the
sequence and offer coding-agent assistance through the existing chat controls.
While a suite runs in the background, the coding agent waits on its existing
execution and checks logs when output or state changes, rather than repeatedly
reading unchanged logs between short waits.
Where its command tool supports `yield_time_ms`, an empty progress wait uses
`30000`; shorter waits are for interactive input or a specific immediate check.

A test target serves your app's production build, the code Staging and
Production run, never a development server, and builds it again only when the
app's code has changed. A test target still running from before the session's
code changed (a commit, a merge, an edit) starts again on the current code
before the next suite or live check uses it, so no check passes on older code.
When nothing changed, the next suite uses the running test target as it is,
with no wait for it to start again; files the project ignores, such as test
results or a build, do not count as a change. Every suite's output says which
code it tested: **Test target ... already serves the session's tree ...:
reused**, **... started on the session's tree ...**, or **... restarted:**
followed by the code it was serving and the session's code now. If a project's test target starts a development server,
ask the coding agent to change it to serve the build.

A test's own code never reaches your development database. When a test opens
the database itself, as a fixture that adds or confirms a row does, on a test
target it opens that target's test database, the copy the app's first server
uses. Run against your own Preview or another target on development data, it
opens no database at all: the test fails and names
`vibe64_no_database_in_browser_runs`. Such a test belongs on the project's test
target; ask the coding agent to run it with `--target`, or to change your data
only through the app. Colleague can explain this and offer coding-agent help.

A test target can run a suite in parallel when its Run step in
`genesis/stack.md` takes `{workers}` (a JSKIT project's `test-app` does). It
then serves one copy of your app per browser, each with its own copy of the
test database, so a long suite finishes sooner. How many depends on the
computer's processors and free memory, and on how much memory one copy of your
app took in the last such run; the agent can ask for fewer or more with
`--workers`, up to what the computer's test budget allows. Such a run closes its
test target as soon as it ends and your own Preview comes back at once, rather
than at the end of the agent's turn. If the project's own Playwright
configuration does not hand each browser its own copy (a JSKIT project's
`browserTestConfig()` does), the agent's test command warns that every browser
would share the first one. Ask the coding agent to fix the configuration or to
run with `--workers 1`. A JSKIT project whose JSKIT is older than 0.2.113 gives
every browser the first copy too, so the test command refuses such a parallel
run before any test starts; ask the coding agent to run `npm run jskit:update`,
or to run with `--workers 1`. Colleague can explain this and offer coding-agent
help; it cannot change the computer's test budget.

A project in any language (Python, PHP, Ruby, Java and others) declares its
browser suites in `genesis/stack.md` under `## Browser suites`: each one's own
test command, such as `pytest tests/e2e` or `php artisan dusk`, and whether it
runs on a declared test target or starts its own server. The coding agent runs
one with `vibe64-helper playwright suite <id>`, never the command directly, so
it gets the same safety as any managed suite: it runs with the browser limits,
everything it starts is stopped when it ends, and a suite that writes only ever
writes to test data, never your development database. The command still passes
on your own computer or in CI without Vibe64; ask the coding agent to keep it
that way. If a suite needs chromedriver and this computer's browser runtime has
none, the agent's command stops before any test starts and names what is
missing; nothing is downloaded, and whoever runs this Vibe64 installation adds
it. Colleague can explain this and offer coding-agent help; it cannot run
suites itself.

Ask the coding agent to run browser-owning Node integration tests through
`vibe64-helper playwright npm-run` as well. The project can declare these as
`test:playwright:<name>` npm scripts. They use the host's browser task budget,
which counts all Node and Chromium threads. Colleague can explain this route
and offer coding-agent assistance; it cannot change host resource limits.
Managed suites and their setup include the Git runtime for repository fixtures.
Other tool dependencies still need their own declared runtime support. A fixture
setup failure does not count as a failed application assertion or a passing check.

The coding agent can read `vibe64-helper playwright --help` before a project has
browser tests or a matching test runtime. `vibe64-helper preview --help` (also
`preview browser --help`) works even while the assistant's Preview control is
disconnected; it lists every browser command, including `browser storage-state`,
and the fields of the status, screenshot and eval JSON. Help starts neither
Preview nor a browser.
An actual suite still requires the project's installed Playwright version and a
matching managed runtime. Every session shares one browser runtime, so a project
pins `@playwright/test` to exactly that version. On a version error, the coding
agent pins the project to the version `vibe64-helper playwright readiness`
reports, runs Workspace setup and checks again; it never installs a separate
browser. Interactive checks can still use the existing managed Preview browser.
On a computer without managed browser runtimes, the agent runs the project's own
Playwright (`npx playwright test`). Interactive Preview checks (screenshot, eval)
use the project's own Playwright, or else the `playwright` command installed on
this computer, so a project in another language needs no Playwright package. If
neither exists, the agent asks you to install Playwright on the computer rather
than adding it to a non-Node.js project. If that browser is missing, the agent reports
it and asks you before running `npx playwright install chromium`; installing it
is your decision.

When the application has sign-in, Vibe64 signs the suite in and hands the
login to the project's Playwright tests, which pass it on unchanged. If the
project's Playwright configuration reads or edits that login (for example to
change its cookies), the agent's test command stops with **Vibe64 refused to run
these browser tests**, naming the configuration file, and no test runs. Ask the
coding agent to restore the plain pass-through the message describes. If tests
then run signed out, that is a Vibe64 problem: ask the coding agent to report it
with the evidence rather than change the project to work around it. Colleague can
explain this and offer coding-agent help; it cannot change how Vibe64 prepares
the login.

Before a suite, the coding agent can run `vibe64-helper playwright readiness`.
It distinguishes absent tests, uninstalled dependencies, an unsupported exact
runtime and a supported installed dependency without starting Preview or a
browser. `ready` confirms dependency/runtime availability, not passing tests or
application readiness. `status` separately reports an active test run. Colleague
can explain these outcomes and delegate investigation to the coding chat; it
does not receive shell access through this guide.

If the agent reports “Browser testing requires a live assistant execution owner,”
the browser test did not start. This is an assistant runtime problem. After the
host runtime has been fixed and restarted, send a new chat message asking the
agent to retry the check. Colleague can explain this recovery and inspect Preview
state through its existing actions; it does not receive shell or browser-test
access from this guide.
