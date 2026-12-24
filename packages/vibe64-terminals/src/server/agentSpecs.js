// Agent-readable specs of the Preview identity protocol and the managed app identity list, generated from the limits
// this package, vibe64-core and vibe64-genesis enforce, and of how an agent runs browser suites, what a check gets,
// managed Git and the Database view's diagrams. The rules the always-loaded session guidance also carries whole are
// vibe64-genesis's own texts (VIBE64_BROWSER_SUITE_RULES, VIBE64_MANAGED_GIT_RULES, VIBE64_DATABASE_DIAGRAM_RULES),
// listed here as bullets, so a spec read alone is complete and never says other words than the guidance.
import {
  PREVIEW_APPLICATION_IDENTITY_LIMIT,
  PREVIEW_APPLICATION_IDENTITY_RESERVED_NAMES,
  PREVIEW_IDENTITY_LOGIN_OPERATION,
  PREVIEW_IDENTITY_LOGOUT_OPERATION,
  PREVIEW_IDENTITY_SELECTOR_TYPES
} from "@local/vibe64-core/server/previewAuth";
import { VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL } from "@local/vibe64-genesis/server";
import {
  VIBE64_BROWSER_SUITE_RULES,
  VIBE64_DATABASE_DIAGRAM_RULES,
  VIBE64_MANAGED_GIT_RULES
} from "@local/vibe64-genesis/server/promptContext";

import {
  PREVIEW_IDENTITY_COMMAND_MAX_COOKIE_BYTES,
  PREVIEW_IDENTITY_COMMAND_MAX_COOKIES,
  PREVIEW_IDENTITY_COMMAND_MAX_OUTPUT_BYTES,
  previewIdentityCommandRequest
} from "./previewIdentityCommand.js";
import { PREVIEW_OWN_COOKIES, VIBE64_LAUNCH_ALIAS_PATTERN } from "./launchPreviewHeaders.js";

const json = (value) => JSON.stringify(value, null, 2);
const bullets = (rules) => rules.map((rule) => `- ${rule}`).join("\n");
const types = PREVIEW_IDENTITY_SELECTOR_TYPES.map((type) => `\`${type}\``).join(", ");

const EXAMPLE_REQUEST_ID = "6f1c2a7e-3d4b-4c55-9a10-2b7d8e9f0a11";
const EXAMPLE_REQUEST = previewIdentityCommandRequest({
  operation: PREVIEW_IDENTITY_LOGIN_OPERATION,
  selector: { type: "email", value: "admin@example.com" }
}, { requestId: EXAMPLE_REQUEST_ID, targetHref: "http://127.0.0.1:5173/" });
const EXAMPLE_RESPONSE = Object.freeze({
  protocol: VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL,
  requestId: EXAMPLE_REQUEST_ID,
  ok: true,
  // readable-check: allow setter-seam - not a slot: setCookie is the example response's cookie list
  setCookie: ["app_session=abc123; Path=/; HttpOnly; SameSite=Lax"],
  identity: { displayName: "Admin", email: "admin@example.com", userId: "1" }
});
const EXAMPLE_REJECTION = Object.freeze({
  protocol: VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL,
  requestId: EXAMPLE_REQUEST_ID,
  ok: false,
  code: "user_not_found",
  error: "No active user has that email.",
  statusCode: 404,
  // readable-check: allow setter-seam - not a slot: setCookie is the example rejection's cookie list
  setCookie: []
});

const VIBE64_TERMINALS_AGENT_SPECS = Object.freeze([
  {
    name: "preview-identity-command",
    title: "Preview identity command protocol",
    exampleRequest: EXAMPLE_REQUEST,
    exampleResponses: [EXAMPLE_RESPONSE, EXAMPLE_REJECTION],
    text: () => `# Preview identity command protocol (\`${VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL}\`)

An application-owned executable, declared under an Outputs web target's \`#### Preview identity\` block (grammar: \`vibe64-helper spec outputs\`), that signs the Preview browser in as an existing application account or signs it out. Vibe64 never creates users, changes roles or reads passwords; the application finds the account, rejects missing or disabled ones and creates or clears its own normal browser session.

## Execution

- Vibe64 runs the declared argv from the session's project root with the declared runtimes and timeout. Its environment adds only the Enabled and Secret names, not the project's Env values, so the command loads the application's own configuration itself (for example its generated environment file). On a test-data target (\`- Data: test\`) it also gets the project's Env with every name the Stack's databases bind set to the target's browser-test database, the first app server's copy, which the generated file cannot override; a command for several app servers signs in through \`target.origin\`, as JSKIT's does. For an enabled run the declared Enabled environment name is \`true\` and the Secret environment name holds a fresh per-run secret. Keep the exchange disabled unless both are present; it is a development-preview control, never a sign-in API of a staging or production app.
- stdin: one JSON request line. stdout: one JSON response (at most ${PREVIEW_IDENTITY_COMMAND_MAX_OUTPUT_BYTES} bytes). Exit 0 after writing the response; a non-zero exit or timeout fails the exchange. Write diagnostics to stderr.
- Use the same database and configuration as the server behind \`target.origin\` (for a test target, its test database).
- A JSKIT application's executable can call \`runManagedPreviewIdentityCommand\` from \`@jskit-ai/auth-web/server/managedPreviewIdentity\`. Pass it the application's environment, this protocol and the Preview's launch hostnames, since it reads no environment on its own and its defaults are JSKIT's neutral protocol and loopback only: \`runManagedPreviewIdentityCommand({ env: process.env, protocol: "${VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL}", localHostnames: [${VIBE64_LAUNCH_ALIAS_PATTERN}] })\`.

## Request

- \`operation\`: \`${PREVIEW_IDENTITY_LOGIN_OPERATION}\` or \`${PREVIEW_IDENTITY_LOGOUT_OPERATION}\`.
- \`protocol\`, \`requestId\`: echo both in the response.
- \`subject\` (${PREVIEW_IDENTITY_LOGIN_OPERATION} only): \`{"kind":"selector","selector":{"type":…,"value":…}}\` with type ${types}. Email values arrive lowercased.
- \`target\`: \`{"href","origin"}\` of the application page the cookies are for.

\`\`\`json
${json(EXAMPLE_REQUEST)}
\`\`\`

## Response

- Always: \`protocol\`, the same \`requestId\`, boolean \`ok\`, and \`setCookie\`: an array of complete Set-Cookie header values (at most ${PREVIEW_IDENTITY_COMMAND_MAX_COOKIES}, each at most ${PREVIEW_IDENTITY_COMMAND_MAX_COOKIE_BYTES} bytes, no line breaks, no \`Domain\` attribute, never one of the Preview's own cookies: ${PREVIEW_OWN_COOKIES.map((name) => `\`${name}\``).join(" or ")}, alone, with a suffix (\`_*\`) or after a \`__Host-\` or \`__Secure-\` prefix).
- \`ok: true\`: at least one cookie. For ${PREVIEW_IDENTITY_LOGIN_OPERATION}, \`identity\` with at least one of \`displayName\`, \`email\`, \`login\`, \`userId\`, \`username\`. For ${PREVIEW_IDENTITY_LOGOUT_OPERATION} (or \`"signedOut": true\`), the cookies that clear the session.
- \`ok: false\`: \`code\` (at most 128 characters), \`error\` (a person-readable reason, at most 2000), \`statusCode\` 400 through 599 (default 400), optional \`signedOut\`, and \`setCookie\` (may be empty).

\`\`\`json
${json(EXAMPLE_RESPONSE)}
\`\`\`

\`\`\`json
${json(EXAMPLE_REJECTION)}
\`\`\`
`
  },
  {
    name: "preview-identities",
    title: "Managed app identities",
    text: () => `# Managed app identities

The ordered list of named existing application accounts that Preview and managed Playwright can sign in as through the application's Preview identity command (\`vibe64-helper spec preview-identity-command\`).

- Each entry has a \`name\`, a selector \`type\` (${types}) and the application's \`value\` for that account. Names are unique, start with a lowercase letter and use at most 64 lowercase letters, digits, \`_\` or \`-\`; ${[...PREVIEW_APPLICATION_IDENTITY_RESERVED_NAMES].map((name) => `\`${name}\``).join(", ")} are reserved. At most ${PREVIEW_APPLICATION_IDENTITY_LIMIT} entries; the first is the default.
- Entries are selectors only, never passwords. A saved entry does not prove that the account exists or can reach a page: verify the selected account's actual Preview access.
- Read the list and the Stack's declared types with \`vibe64-helper preview identities\`; \`vibe64-helper preview status\` shows the configured names and whether the application supports identity exchange.
- A stored entry that breaks these rules is skipped, never fatal: Preview signs in with the valid ones, and the read lists each skipped entry under \`invalidIdentities\` with its 1-based \`position\` in the stored list and its \`reason\`. \`fileProblem\` means the file is not an identity list at all, so none are used. Rename or remove a skipped entry only as the person asks.
- Save with \`vibe64-helper preview identities save < identities.json\`: the complete ordered JSON array replaces the list (preserve unrequested entries, in their positions), each \`type\` must be declared in the target's \`#### Preview identity\` block, and it prints the saved list. Every entry is checked and an invalid one is refused, naming it and the reason, so a replacement while \`invalidIdentities\` is not empty must rename or remove each one. It is written to this session's source, so the person's normal Save keeps it. The person can also use Dashboard > App access or Colleague.
- The person chooses which existing accounts represent each role. Ask which accounts (email, login or user ID) represent admin and other required roles; you may propose them from existing application accounts. Save only names and accounts the person asked for or confirmed. Never create application accounts or change roles for this.
- After saving, verify each entry with \`vibe64-helper preview browser identity <name>\` and the rendered access.

Entry shape:

\`\`\`json
{"name":"admin","type":"email","value":"admin@example.com"}
\`\`\`
`
  },
  {
    name: "browser-tests",
    title: "Browser suites in a session: pin, login state, test targets, one run at a time",
    text: () => `# Browser suites in a session

How a coding agent writes, runs and reports a project's own Playwright suite in a Vibe64 session. Interactive checks use the managed preview browser (\`vibe64-helper preview browser eval\`), not a suite.

## Running a suite

- Never start Playwright directly in a session, even when the repository's own instructions or scripts say to: not \`npx playwright\`, not \`playwright test\`, and not an npm or package script that runs it, such as a repository's \`test:e2e\`. Run the same suite and arguments with \`vibe64-helper playwright test <args>\` (a package script: \`vibe64-helper playwright npm-run <script>\`), and run the project's own Playwright only when \`vibe64-helper playwright\` says this computer has no managed browser runtime.
- Before a suite, \`vibe64-helper playwright readiness\` reports its dependencies and whether this computer has a managed browser runtime; when it does, install no browser.
${bullets(VIBE64_BROWSER_SUITE_RULES.setup)}

## Suites in any language

- A project in any language declares each browser suite's own command under \`## Browser suites\` in \`genesis/stack.md\` (\`vibe64-helper spec browser-suites\`), with the test target it runs on or \`- Serves itself.\`; run it only with \`vibe64-helper playwright suite <id> [arguments]\`, never its command directly in a session. Vibe64 runs that command unchanged in the run's unit, with the browser task budget, and ends every process it starts when it ends.
- A declared suite passes with no Vibe64 present, on a laptop or in CI: it starts its own server or reads the base URL its own config sets, and needs no Vibe64 variable. On its test target it may read \`VIBE64_TEST_BASE_URL\` (also \`PLAYWRIGHT_BASE_URL\`, \`PYTEST_BASE_URL\`) and the signed-in state in \`VIBE64_TEST_STORAGE_STATE\`; browsers are the host's (\`PLAYWRIGHT_BROWSERS_PATH\`, \`CHROME_BIN\`), so pin Playwright, in any language, to \`platformVersion\` and download none.
- \`vibe64-helper playwright suite <id> [arguments]\` reads the suite from the Stack each time (the agent's side names only its id): its Run command, with the arguments appended, runs in its Workdir with its Runtimes on PATH. On a suite with a Target, Vibe64 starts that target, one app server unless \`--workers <n>\` asks for more, and \`--target\` may only repeat it; \`--identity <name>\` picks the login as for \`test\`.
- What the suite's process gets, each optional to read: on a target \`VIBE64_TEST_BASE_URL\`, \`PLAYWRIGHT_BASE_URL\` and \`PYTEST_BASE_URL\` (pytest-playwright reads it as \`--base-url\`); with several app servers \`VIBE64_TEST_WORKER_TARGETS\` (as \`PLAYWRIGHT_WORKER_TARGETS\`, \`[{ "baseURL", "storageState" }]\`, one entry per worker); when the target declares a Preview identity, \`VIBE64_TEST_STORAGE_STATE\` (as \`PLAYWRIGHT_STORAGE_STATE\`): a JSON file \`{"cookies":[{"name","value","domain","path","expires","httpOnly","secure","sameSite"}],"origins":[{"origin","localStorage":[{"name","value"}]}]}\` already fitted to the base URL, which Playwright in any language takes as its storage state and any other driver adds cookie by cookie after opening the base URL. Browsers: \`PLAYWRIGHT_BROWSERS_PATH\`, \`CHROME_BIN\` and \`CHROME_PATH\` (the runtime's Chromium), \`CHROMEDRIVER_PATH\` when the runtime has one, \`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1\` and \`SE_OFFLINE=true\`.
- A suite with \`- Serves itself.\` gets no target, base URL or login: it and the servers it starts (Dusk's \`artisan serve\`, Django's live server) run in the run's unit, every database name the Stack binds names the browser-test database (\`BROWSER_TEST_DB_NAME\`) or refuses to connect, and every process still running when the suite ends is ended with it.
- \`- Driver: \`chromedriver\`\` on a host whose runtime has no chromedriver is refused before anything starts, naming the runtime and its Chromium; never download one. Playwright in any language (Python, Java, .NET) pins its binding to \`platformVersion\`, whose browsers the runtime holds.
- Without a managed browser runtime, run the suite's own command yourself, as on a laptop.

## Suites that write data: test targets

${bullets(VIBE64_BROWSER_SUITE_RULES.testTargets)}
- A suite's own process, a spec or fixture that opens the database itself, gets every name the Stack's databases bind from Vibe64, whatever the application's \`.env\` says: on a test-data target (\`- Data: test\`) its browser-test database (\`BROWSER_TEST_DB_NAME\`, the first app server's copy) on the session's server; on development data (the person's Preview or a development target) a database that cannot connect, \`vibe64_no_database_in_browser_runs\`. Run such a suite with \`--target <test-target>\`; on development data change data only through the application.
- A test target serves the application's production build, never a development server: built once per tree and reused while a digest of its sources is unchanged, one app server per worker (its Run step takes \`{workers}\`), so the suite tests the code Staging and Production run. JSKIT's \`jskit browser-test-server {host} {port} {workers}\` is one. A declared test target that starts a development server is a defect to fix (or report) before a suite relies on it.
${bullets(VIBE64_BROWSER_SUITE_RULES.newTestTarget)}


## Parallel test targets

- A test target whose Run step takes \`{workers}\` (a web target with \`- Data: test\`, \`vibe64-helper spec outputs\`) serves one app server per Playwright worker, worker *i* on \`{port}\`+*i* with its own copy of the test database. \`vibe64-helper playwright --target <id>\` then runs the suite in parallel, with as many workers as half the machine's test budget (JSKIT's \`testConcurrency()\`) and its free memory allow; \`--workers <n>\` asks for another count, capped at the budget. Never pass Playwright's own \`--workers\` or \`-j\` with \`--target\`: it is refused.
- Each worker's app server and signed-in state arrive in \`PLAYWRIGHT_WORKER_TARGETS\`, which JSKIT's \`browserTestConfig()\` reads; pass it on unchanged, as the login state. A config that ignores it sends every worker to the first server and its database, and the run warns. JSKIT before 0.2.113 gives every worker the first server's database, so such a run is refused: run \`npm run jskit:update\`, or \`--workers 1\`.
- While the run lasts, \`vibe64-helper preview status --json\` lists the workers under \`diagnostics.testWorkers\`. A run with several app servers closes its test target as it ends and brings the previous Preview back at once, so each such run starts the target afresh.
- A target without \`{workers}\`, or a run of one worker, runs as before: one app server, kept until the turn ends.
## One suite at a time

${bullets(VIBE64_BROWSER_SUITE_RULES.oneSuiteAtATime)}

## Reporting

${bullets(VIBE64_BROWSER_SUITE_RULES.reporting)}
`
  },
  {
    name: "checks",
    title: "Checks: what a check gets wherever it runs, and the Verification that declares the whole suite",
    text: () => `# Checks

A check is a command that tests the project: its lint, its tests, its browser suite or its build. The Stack's \`## Verification\` declares the project's checks. A host may run a declared check on another machine that serves the session, and keeps focused runs, undeclared commands and any check it has a reason to keep (working changes that hold something shaped like a credential, say) where the session is.

## What a check gets

Wherever it runs, a check gets this and nothing more, so write checks that need nothing else:

- The session's tree as it is: its last commit plus every working change, untracked files included, possibly at another absolute path: never hard-code one. A machine that ran the session's checks before keeps ignored and untracked folders such as \`node_modules\` and \`node_modules/.cache\` between checks, and puts the tracked files back to the session's.
- Workspace setup's Prepare steps run again only when their inputs change: the setup's recipe, and for each step the tracked files its declared inputs match, or the whole tree for a step that declares none. Declare each step's inputs (\`package-lock.json\`, say), so a change elsewhere does not run it again.
- The test budget, set by the host, never by the project: \`V64_TEST_CONCURRENCY\`, the processors the machine gives the check (at least 1), and \`PLAYWRIGHT_WORKERS\`, half of that (at least 1), as JSKIT's \`browserTestConfig()\` counts them. Where a host sets neither, JSKIT's \`testConcurrency()\` takes half the processors.
- A whole run's failure limit, set by the host on every part of a whole run, never a check of named files: \`V64_TEST_MAX_FAILURES=20\`. That many failing tests means something systemic, so pass it to the part's runner to stop itself there (Playwright \`maxFailures\`, Vitest \`bail\`, pytest \`--maxfail\`, RSpec \`--fail-fast=N\`). Whatever a runner does, no further part of a whole run starts once the parts before it have failed that many tests.
- \`APP_ENV=development\` and, from the Development Env, the names the Stack declares (its environment defaults and resource bindings), secrets included; nothing the Stack does not declare. \`PATH\` holds the project's declared runtimes, and Playwright's browsers are the host's (\`PLAYWRIGHT_BROWSERS_PATH\`): download none.
- Its databases, from the host's own development provisioning where the check runs: the database, its test database (\`TEST_DB_NAME\`) and its browser test database (\`BROWSER_TEST_DB_NAME\`), which a database resource binds through \`testDatabase\` and \`browserTestDatabase\` to exactly those names; Vibe64 refuses any other. The application's own database user makes and drops the copies JSKIT's test runners make of them for their workers; a check never gets administrator credentials. The host grants a fixed number of copies: with more test workers than that, JSKIT runs that many database files at once.
- Temporary files go where \`TMPDIR\` or the system puts them: depend on no location, and remove what a check makes.

## A helper's worktree

- A check run from a worktree inside the session's source gets that worktree's tree (its commit and working changes) in place of the source's. A host that runs checks on another machine sends one there only from the source or a worktree inside it; from any other folder it keeps the check where the session is, on the session's test databases, which every such run shares.
- So give each helper agent that runs checks its own worktree inside the source, in a folder Git ignores: \`git worktree add .worktrees/<name>\` after adding \`/.worktrees/\` to the source's \`.git/info/exclude\` (Save records a worktree Git doesn't ignore as an embedded repository), and run its checks from there, never from a worktree in \`TMPDIR\`. Where the host has other machines, each check there gets databases of its own, so helpers' database tests run side by side.
- Where the host runs this workspace's checks on test machines, the session guidance says so in its "Checks on test machines:" paragraph: a helper runs each test, lint, build or other check as \`vibe64-helper check\` from its worktree, never in its own shell, so put that paragraph in every helper's brief.

## The Verification that declares the whole suite

- Declare every part of the project's checks as its own \`- Verify\` entry, each a command the project has: its lint, unit tests, database tests, client tests, browser suite and build. A part missing from Verification is a part no whole run covers.
- The declared Verification is the whole suite: a whole run runs every entry once. The project's one command for a whole run (\`npm run verify\`, say) runs exactly those parts, once each, the browser suite included: never a listing (\`test:e2e:list\`, \`playwright test --list\`) in a suite's place.
- Each part owns its databases, ports and output folder (\`test-results/<part>\`, say), so parts run side by side and identical runs agree.
- Budgets come from the machine (\`V64_TEST_CONCURRENCY\`, \`PLAYWRIGHT_WORKERS\`, JSKIT's \`testConcurrency()\`): never pin a worker or concurrency count, to make a run pass or otherwise.
- A run reports each part's wall time and its 10 slowest files, so a slow part shows, and its cause is measured before anything waits longer.
- A part too long for one machine (a browser suite, say) keeps its one \`- Verify\` entry, never one entry per shard, and is split into shards by a \`## Test files\` \`Shards of\` entry (\`vibe64-helper spec test-files\`): a whole run spreads its shards across the test machines' free slots, and the part passes only when every shard does.

## A check of named files

- A host that runs a check of named files (\`vibe64-helper check -- <Verification command> -- <file>...\`, where a host offers it) runs only those files, and only once the check's runner has listed exactly them without running a test; otherwise it refuses, saying why, and runs nothing. Any runner whose listing Vibe64 knows can: pytest, PHPUnit, Pest, rspec, jest, vitest, node --test, jskit test, Playwright, go test and cargo test; so can a runner of the project's own that lists as \`jskit test --list\` does, declared \`listed with\` its option (\`vibe64-helper spec test-files\`). A lint part's eslint lints exactly the named files the same way, while a plan runs too: \`vibe64-helper check -- <its Verification command> -- <file>...\`, or, for a lint inside a part of several (\`jskit verify\`), \`vibe64-helper check -- <its Test files Lint of command> -- <file>...\`.
- The files go after the Verification command (an npm script's after its \`--\`), or after the check's \`## Test files\` entry: declare one when the Verification command can't take files, because its script names files of its own (\`node --test tests/*.test.js\`), is a script of the project's own, or runs several parts. The entry is the runner's normal command line (\`node\` \`--test\`, \`python3\` \`-m\` \`pytest\`), which works the same on a laptop and in CI: never make a test command need Vibe64.
`
  },
  {
    name: "managed-git",
    title: "Managed Git and gh: local Git, what carries the token, attachments, reporting a failure",
    text: () => `# Managed Git and gh

A session's \`git\` and \`gh\` on PATH are Vibe64's managed commands. The always-loaded session guidance says which repository they act on and carries these rules too; a failed command's own output names this spec.

## Local commands

- A Git command that does not reach GitHub runs as real Git in this session: your shell's stdin, terminal, signals, exit code and Git variables, and the repository's hooks. Vibe64 decides only where it may run and adds Git config at command scope.
- In the source and its connected repositories, its commits name the person who last spoke in the session, whatever GIT_AUTHOR_*/GIT_COMMITTER_* or the repository's config say. A push to GitHub refuses commits whose author or committer is not someone the session's commits have named: rewrite them with \`git commit --amend --no-edit --reset-author\` (several: \`git rebase --exec 'git commit --amend --no-edit --reset-author' <the commit before them>\`) and push again.
- A commit, merge or rebase run with no terminal opens no editor: give its message with \`-m\` or \`--no-edit\`.
- \`git commit\`, \`push\` and \`rebase\` wait out a planned restart: the refusal says until when.

## Commands that carry the session's GitHub token

${bullets(VIBE64_MANAGED_GIT_RULES.token)}

## Attachments

${bullets(VIBE64_MANAGED_GIT_RULES.attachments)}

## When a command fails

${bullets(VIBE64_MANAGED_GIT_RULES.failure)}
`
  },
  {
    name: "database-diagrams",
    title: "The Database view's diagrams: tidying the main ERD and keeping data-overview.json current",
    text: () => `# The Database view's diagrams

Vibe64's Database view draws the main ERD and the Data overview from the session's schema. The always-loaded session guidance says when to refresh the schema and carries these rules too. Each command below prints its own format and complete instructions with its result.

## Tidying the main ERD

${bullets(VIBE64_DATABASE_DIAGRAM_RULES.erd)}

## data-overview.json

${bullets(VIBE64_DATABASE_DIAGRAM_RULES.overview)}
`
  }
]);

export { VIBE64_TERMINALS_AGENT_SPECS };
