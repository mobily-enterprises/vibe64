# Runtime releases

Maintainers distribute Vibe64 as built frontend assets, a bundled server and
its helper commands, required package data, and native runtime dependencies.
Building a package leaves the development dependency installation intact.
The launcher resolves the teaching CLI through its workspace package export,
so the same command works without a source checkout in the relocated runtime.

## Sources

- `index.html`
- `favicon.svg`
- `vite.config.mjs`
- `src/main.js`
- `src/lib/reducedMotionMenus.js`
- `tests/client/reducedMotionMenus.vitest.js`
- `src/theme/index.js`
- `src/theme/icons.js`
- `src/theme/extensions.js`
- `src/theme/terminal.js`
- `src/theme/palettes.js`
- `src/styles/vibe64-m3.css`
- `src/styles/vibe64-font.css`
- `tests/client/vibe64ThemeColours.vitest.js`
- `src/App.vue`
- `config/public.js`
- `tooling/release/server-build.mjs`
- `tooling/release/runtime-package.mjs`
- `bin/upgrade-state.js`
- `packages/vibe64-core/src/server/stateUpgrades/20260923-routing-v2.js`
- `packages/vibe64-accounts/src/server/assistantRoutingUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades.js`
- `packages/vibe64-core/src/server/stateUpgradeLedger.js`
- `packages/vibe64-core/src/server/stateUpgradeFiles.js`
- `tests/server/stateUpgradePlan.unit.test.js`
- `tests/server/stateUpgradeFiles.unit.test.js`
- `packages/vibe64-core/src/server/stateUpgrades/20260923-codex-login-id.js`
- `tests/server/stateUpgrades.unit.test.js`
- `docs/state-upgrades.md`
- Main: `tooling/release/pack-release.mjs`
- `tooling/release/verify-runtime.mjs`
- `tooling/release/npm-publish.mjs`
- `tooling/release/verify-client-startup.mjs`
- `tests/server/clientStartup.unit.test.js`
- `tests/server/clientBuildId.integration.test.js`
- `tooling/release/precompress-assets.mjs`
- `server/lib/spaFallback.js`
- `server/lib/answerCompression.js`
- `tests/server/editorAnswerCompression.unit.test.js`
- `tests/server/webBuildFiles.unit.test.js`
- `tests/server/webBuildReload.browser.test.js`
- `tooling/package-install-smoke.mjs`
- `tooling/verify-new-project-foundation.mjs`
- `tests/server/newProjectFoundation.unit.test.js`
- `tooling/verify-package-boundaries.mjs`
- `tests/server/runtimePackage.unit.test.js`
- `tooling/development/source-roots.mjs`
- `tooling/development/source-packages.mjs`
- `tooling/development/compose.mjs`
- `tooling/development/run.mjs`
- `tests/server/developmentSourceComposition.unit.test.js`
- `tooling/dev-example.mjs`
- `examples/hello-node/server.js`
- `examples/hello-node/index.html`
- `tests/server/developmentExample.integration.test.js`

## Public contract

Standalone same-account commands (the process's UID; the editor's own actor also
in another group) retain the launching shell PATH after the runtime
and project command paths, including dynamic terminal environments. This makes
personally installed coding tools available when opening a local directory.
Managed execution, managed workspace processes and commands crossing identities
do not inherit that path. The execution gateway owns this distinction in
`packages/vibe64-execution/src/server/runVibe64Command.js`; the environment
resolver and PTY engine carry the selected path through command startup.
`tests/server/vibe64ExecutionGateway.unit.test.js` exercises executable lookup
in capture and dynamic PTY modes and the managed boundary.

Runtime packages include an explicit state-upgrade command. Operators preflight
pending numbered scripts with `--check`, stop writers, then use `--apply` before
activating the candidate. The installation records each successful upgrade once,
retains private backups, and rejects unsupported upgrade history. Errors stop
activation; interrupted scripts must be safe to retry. A new installation
records its baseline (`--baseline`, or the server's first start of an empty
state root) so its current-format state is never replayed through history;
existing state without a ledger is refused for inspection. The ledger and its
lock are in the editor's private state (`editor-private/upgrades/`,
`stateUpgradeLedger.js`), which every
session has hidden, so no session removes or forges the ledger to make an
upgrade run again or be skipped; a ledger an earlier one kept in `upgrades/`
is never read there: the editor's start and the upgrade command's apply move it
in first (`convertFormerLedger`), refusing a link or another kind of file on the
way, and state that still holds one is refused until then. Each upgrade's
backups are there too (`editor-private/upgrades/backups/`), with the other stores
that may hold secrets (Core's `privateStores.js`: AI connection keys, Development
Env values, Colleague's transcripts, finished project archives), which
`20261201-private-secret-stores` moves in by rename and the editor's start converts for a
local installation whose ledger waits for that upgrade alone;
`20261202-former-secret-stores-removed` then removes each old copy whose private
copy is verified, and refuses, naming each file, where one is not. An apply checks every
pending upgrade before the first changes anything; an upgrade whose owner names
its inputs (`publishStateUpgradeFiles`'s `inputs` in
`packages/vibe64-core/src/server/stateUpgradeFiles.js`) then publishes what its
check prepared while an lstat fingerprint of those folders is unchanged, so the
chat and agent-run upgrades read every session once per apply instead of twice,
and a standalone check, whose preparation nothing publishes, repacks no archive
(`tests/server/stateUpgradePlan.unit.test.js`). The chat and agent-run upgrades
stage each converted chat and split run as they go and keep only digests, so
their memory follows one chat or run, and every backup, manifest and published file is synced to the disk
before the apply goes on (`tests/server/stateUpgradeFiles.unit.test.js`).
Ordinary application
reads and startup do not backfill old metadata. The first upgrade supplies a
Vibe64-local login identity for existing Codex connections without changing
native credentials or canonical project content. See `docs/state-upgrades.md`
for authoring, operation and recovery.

The appended `20261007-training-question-admission` boundary is prospective:
operators apply the complete candidate ledger with learner and conversation
writers stopped before admitting optional question/delivery snapshots. The step
converts no application files and creates no provenance for old messages; retry
changes only the ledger. The prior registry refuses its completed entry.

The build compresses each file Vite writes under `dist/assets/` once, beside
it: after `vite build`, package.json's build scripts run
`tooling/release/precompress-assets.mjs dist`, which writes a brotli (`.br`,
quality 11) and a gzip (`.gz`, level 9) copy of each script, stylesheet, SVG,
JSON, WebAssembly, icon and TrueType or OpenType font of at least 1 KB, each
only when it is smaller; images and woff/woff2 fonts are compressed already.
The server (`server/lib/spaFallback.js`) sends the copy the request's
`Accept-Encoding` accepts, brotli first, with `Vary: Accept-Encoding`; a build
file is never compressed per request. Every other text answer the server holds
whole (JSON, script or plain text) of at least 1 KB goes out gzip encoded to a
client whose `Accept-Encoding` takes gzip, encoded on libuv's thread pool
(`server/lib/answerCompression.js`, registered before any route in
`server.js`); a stream, an answer already encoded, partial content and binary
types go out as they are, and each text answer it may encode carries
`Vary: Accept-Encoding`. An HTML page goes out as it is too: JSKIT's kernel
writes the app's environment tag into every page in an `onSend` hook that its
runtime registers after this one and that reads the payload as text, so a page
encoded first would reach the browser as gzip bytes rewritten as UTF-8, which
it cannot decode (`net::ERR_CONTENT_DECODING_FAILED`, a page that never loads).
A session list of 136 KB is 4 KB on the wire, and the build's page arrives
whole with its environment tag (`editorAnswerCompression.unit.test.js`). Vite names every file it writes under `assets/` by
its content's hash, however the build splits the client, and the build has no
`public/assets/` to copy there unhashed (`webBuildFiles.unit.test.js` checks
both), so each file there is `public, max-age=31536000, immutable` and a browser
never asks for it again. The page is `no-store`, and every other file
`no-cache` with no ETag or Last-Modified: an installation such as the Nix store
dates every file 1970, so a validator from a file's size and date would match a
changed file of the same size. A plain reload or a new visit after an update
therefore loads the new build's page, which names only the new build's files;
a hard reload is never needed. A tab still running the old build that then
loads one of its modules finds that file gone (404), and JSKIT's shell shows
**App module did not download** (or **Page did not download**) with
**Reload**, which opens the same address on the new build.

An open tab keeps the client build it loaded. JSKIT names each production
build in `index.html` (its `jskit-client-build` meta tag), and the realtime
reconnection after a restart announces the build the server now serves. When
they differ, the JSKIT shell offers **Vibe64 was updated. Reload to get the
latest version.** with **Reload**, naming the app from `index.html`'s `<title>`.
`src/error.js`'s policy hands that offer to `src/lib/vibe64ClientUpdateOffer.js`,
which holds it under the id JSKIT withdraws it by. While the editor's top
banner (`Vibe64PlannedRestartBanner.vue`, in every `StudioAppShellLayout`) is
on the page it shows the offer as the update's one notice: inside the green
message after a planned restart, and on its own, blue, otherwise, with
**Reload** (JSKIT's action) and **Dismiss**. Once the page has settled without
a top banner (before the first one comes, while Learning holds the route, on a
host's own page) the offer is reported again for the shell's banner
(`ShellErrorHost` in `src/App.vue`), and the next top banner takes it back; one
closed there stays closed. One page's top banner giving way to the next page's
in one update keeps it in the top banner. JSKIT's withdrawal removes it
wherever it shows. Nothing polls,
the page never reloads by itself, and a development (`npm run dev`) page has no
build to compare. See `docs/colleague-usage/vibe64-updates.md`.
The build id follows the source alone, never the directory a build runs in:
`vite.config.mjs` gives each component's scoped-style id (`data-v-…`) the hash
of its source. The default hashes the path from the build's root as well, and a
composition links its packages from outside its root, so the same source built
in another directory was another build and announced an update.
Vite stays on 8.3 (`~8.3.8`, past GHSA-p4f5-76q4-ffq7) for the same reason: from
8.4 every build adds each chunk's module ids to its file hash, relative to the
build's directory (its preload signatures, which 8.3 computes only with
`build.chunkImportMap`), so a module linked from outside the root renamed the
chunks, and the page, with the directory's depth.
`tests/server/clientBuildId.integration.test.js` builds the source in two
directories, its packages linked from outside each, and in a third with a
one-line change.

While the editor restarts, the page carries on. Its one HTTP client
(`src/lib/vibe64HttpClient.js`, configured in `src/main.js`) sends a read that
finds no editor (no answer, or a 502, 503 or 504 from the edge) again with
backoff for up to a minute, each wait spread between half and all of its step
(`withRetryJitter`), as are Vue Query's own retries, so pages that lost the
editor together do not all read again at once. A 502, 503 or 504 in the editor's own JSON, without
a mark, is the route's answer (a provider it relies on failed or is away): it
fails at once in the route's words, with no retry and no health watch, so the
page offers Retry. The edge and any proxy before the editor answer in HTML or
text. It sends a write again only when the editor cannot have done it. A write
made while the page already knows the editor is unreachable waits unsent until
the editor answers. A write that got a 503 no handler ran for is sent again:
the stopping server's refusal before any handler ran (`x-vibe64-stopping: 1`),
or mobilynet's edge answering itself while no editor runs
(`x-mobilynet-no-backend: 1`, which the edge strips from every backend
response). Any other failed write (no answer, or the edge's 502 or 504 or
unmarked 503) may come after the editor did the work, so it is never sent
again: its error keeps the transport's status and code for the callers
that follow their own lost answers (`vibe64HeldMessage.js`, the Preview start,
Create pull request), and its words say Vibe64 cannot tell whether it was done.
`src/lib/vibe64EditorReconnect.js` holds whether the editor answers. After
1.5 s without an answer `src/error.js` shows **Updating…** in the shell's
banner, and clears it when the editor answers; the top banner steps aside
meanwhile, so a planned restart's countdown and **Updating…** never show
together. While it is unreachable, a GET
of `/api/health` watches for that answer. Once the editor answers, a realtime
socket that lost it reconnects at once and the live queries refetch
(`packages/main/src/client/vibe64RealtimeQueries.js`). That refetch is the
page's one read of each Vibe64 query on screen after a reconnect
(`invalidateVibe64LiveQueries`; Vue Query's own refetch when the browser comes
back online leaves Vibe64 queries to it, `refetchOnBrowserReconnect`): it starts in the connect itself, before the
page's own connect handlers, cancelling only a read that began before the
connection returned. The shell's planned restart and crash banners, the
session list and a project message's session name have no connect read of
their own, and a session host that needs the fresh detail (a hidden session
judging active work) joins the recovery's read. A project page with one
visited session sends 5 requests on a reconnect (the banners, the list, the
session's detail and its assistant check), and with three 7, where it sent 9
and 13, a third of them cancelled after the editor had started answering
(`tests/client/vibe64ReconnectReads.vitest.js`).
The recovery takes every query whose key is `vibe64` or starts `vibe64.` or `vibe64-`
(`isVibe64LiveQuery` in `src/lib/vibe64LiveQueryRecovery.js`; the plan line, passes, GitHub and integrations reads included; plan allowance is left to its own once-a-minute poll, since its read may start a one-shot Claude); the
command resources sharing the prefix are disabled queries, which a refetch never
sends. A guard fails naming any such key the predicate leaves out
(`tests/client/vibe64LiveQueryRecovery.vitest.js`). A connection can also die
without the browser saying so (a frozen tab, a laptop that slept): the main client
provider attaches `packages/main/src/client/vibe64RealtimeLiveness.js`, which
records each server ping and, when the tab is shown, focused, back online,
restored from the back/forward cache or its 15 s tick runs while visible, cycles
a socket that still says connected but has not heard the server for 50 s (engine.io's 25 s ping interval and 20 s timeout, plus
slack), so every connect handler reads again; a socket that is already
disconnected it leaves to Socket.IO's and JSKIT's own recovery
(`tests/client/vibe64RealtimeLiveness.vitest.js`). A connection dropped mid-turn
while the server moved on catches up the chat, the session and the plan line on
its return (`tests/client/vibe64ReconnectCatchUp.vitest.js`).
`tests/client/editorReconnect.vitest.js` drives a 5 s and a 30 s gap.

Task-oriented Colleague usage guides under `docs/colleague-usage/` ship with the
matching application runtime. The builder also ships `docs/training-content.md`
and the copyable `docs/templates/learn-topic/` authoring template. Its explicit
documentation list excludes unrelated project and internal architecture material.
The relocated runtime proof discovers a topic and reads its complete guide through
the real authenticated actions, checking it against the packaged Markdown.
The same relocated-runtime test validates the shipped draft topic through the
installed teaching CLI, without a source checkout.

This mechanism also applies to persisted message-format changes. Each script
currently owns discovery, backups and transformation through its `run` callback;
the runner supplies the backup directory and records completion. It does not
consume path declarations or create automatic snapshots. The guide separates
the implemented contract from the proposed `prepare()`/`backupPaths` extension.
The routing upgrade uses project/session-owned inventory, including restorable
archives. Its private before/after copies and manifest preserve original choices
across interrupted publication. The packaged command assembles the feature owner
without making Core depend on Accounts, and archive maintenance does not require
loading native PTY support. Normal routing reads reject the old format with an
upgrade instruction instead of repairing it on demand.

`npm run dev:example` starts both the editor backend and Vite, opening a working
copy of `examples/hello-node` through the existing project startup contract.
The default working copy, isolated state and session source live in ignored
`.vibe64-local/development/`; restarts preserve them. `--project` selects the
example working-copy path, `--state-dir` selects its runtime directory, and
`--host`/`--port` select the loopback frontend listener. The backend gets its own
OS-assigned port. Vite proxies API and realtime traffic to that backend.
The proxy passes the browser's own Host and Origin through unchanged, so the
backend's loopback check sees who is asking and another site's page is no
owner. Vite answers only loopback names and the workspace's own Studio host,
refusing a name rebound to the computer. The backend's own port requires this
start's local access key (`server/lib/localAccess.js`), which only the proxy
adds. The proxy drops any client-sent forwarded headers and passes on no
X-Forwarded-For, so the backend, which believes a loopback proxy's, has the
proxy as its client. It takes X-Forwarded-Proto from the page's Origin, and its
forwarded host retains the configured Studio hostname for proxied output
routing.
Proxied Preview routing and socket placement are retained from the host, with a
per-example routing namespace. The execution gateway preserves the trusted absolute `XDG_RUNTIME_DIR` for
children retaining the same OS identity, or the editor's own account in another
group (its UID), so the existing Preview resolver uses
the same host default. Cross-identity children do not inherit it, and callers
cannot override it. The launcher needs no separate host socket resolver. Standalone Preview socket housekeeping uses
`preview-sockets` under the example's state directory.
The listener can be reached through an authenticated preview proxy.
The browser connects realtime directly over WebSocket, which supplies the Origin
header required by cookie authentication. It does not begin with a
same-origin polling GET, where browsers omit that header. This uses JSKIT's
existing client transport configuration; proxied origin validation remains strict.

Initial preparation copies the bundled Genesis-authored application, initializes
current Genesis skills/hooks, and creates an independent Git baseline. An existing
working copy is never overwritten. The child editor uses standalone execution
inside the enclosing preview process, with its own state, source roots, attachments
and runtime namespace. It does not inherit the parent editor's private control
configuration. Frontend edits use Vite updates; backend edits require a restart.
The example preserves an explicit `VIBE64_CLAUDE_COMMAND` through its launcher
and terminal-provider environment filter, so account discovery and native chat
use the same operator-selected CLI. Vite's dependency cache lives under that
example's state directory and survives restarts without competing with other apps.
The Codex runtime directory retains this namespace even for the scope-free local
account server. Conversations share that account server within the example;
different example state directories cannot replace one another's runtime.
Explicit persisted runtime paths retain their existing recovery and stop owner.

Development may select JSKIT and Genesis source through `VIBE64_JSKIT_SOURCE_ROOT`
and `VIBE64_GENESIS_SOURCE_ROOT`. The shared development tools resolve ordinary
checkouts or current session pins, select the dependency closure, and materialize
one disposable dependency graph. Composing applications reuse those same operations.
Session pins validate the active-session path, package identity and Git metadata
through file reads; selection runs no commands in another project's session.
Ordinary laptop roots retain their Git repository-root check.
The normal installation and release lockfile stay unchanged. Source-aware Preview
and focused test commands use that graph; missing configured sources fail clearly.
Preview recomposes after source edits only after its previous process exits. A
changed pin is resolved on the next launch. Example source and state remain outside
the disposable app. Watch subscriptions exclude dependency directories and generated
state, and close before recomposition. Restart handling begins after the watcher's
initial scan, including symlink discovery, and logs the triggering path.
See `docs/colleague-usage/developing-vibe64.md`.

The repository's default Outputs target runs this complete development preview.
Its declared Project directory parameter defaults to the persistent example;
people can change it in Preview options without command-line access.
Workspace setup and deployment installation declare Node, C++ and Python runtimes
because `node-pty` may need to build from source, and node-gyp runs Python to
configure that build. Workspace setup explicitly rebuilds that
native dependency, including when npm considers its existing installation current
but its binary is missing. Example startup also declares Git.

The initial HTML contains a responsive loading screen with inline styles and no
requests of its own: Vibe64's logo drawn inline (the drawing of
`docs/site/public/vibe64-logo.svg`), its name, a slim loading bar and the
`role="status"` line. Its colours are literals, because it paints before the
theme: the editor's Material 3 background, on-surface, on-surface-variant,
surface-container-highest and primary roles from the seed's light and dark
schemes. It follows the device's light or dark setting, or this browser's
Appearance choice, which a small script inside the screen reads before it
paints. The bar slides only without a reduced-motion preference; with one it
pulses in place, overriding the app's own reduced-motion rule, which would leave
it still. Vue replaces the screen when bootstrap and initial routing finish. The
initial document's script offers "Taking longer than usual? Reload the page"
after ten seconds without the editor; a failed entry-module or dependency
download, or a bootstrap failure, changes the status to a retry explanation,
hides the bar and offers the reload at once. The download-error handler lives in
the initial document so it works even when the application cannot execute.
Without JavaScript the noscript explanation replaces the bar and the loading
line. The browser tab's icon, `favicon.svg`, is the same logo cropped to its tile,
with heavier waves so it reads at 16 pixels on light and dark tabs.
`tests/server/clientStartup.unit.test.js` keeps the colours equal to the
generated schemes, and the mark and the tab icon equal to the logo. Package releases verify the
exact built HTML in cold browser contexts at 390 (with reduced motion), 768 and
1280 pixels with JavaScript requests held back, then failed entry or dependency
downloads: loading feedback, the bar's motion with every stylesheet applied, no
reload before ten seconds and one at ten, a failure explanation after abort, and
a 48px Reload target, without horizontal overflow. Release artifact builders
invoke the same public proof on their composed frontend.

The built page opens the editor from few files. `vite.config.mjs` links the
built stylesheets at the end of `<body>`, after the loading screen, instead of
in `<head>`, where every one would hold the first paint: the screen paints as
soon as the page arrives, and the editor's module scripts still run only once
every stylesheet has applied, since a stylesheet the parser met holds the page's
module scripts wherever it stands. Vite's preload helper adds a lazily loaded
module's stylesheets at the end of `<body>` too, so they still follow the page's
own in the cascade; the build fails, naming the change, if the helper no longer
adds them as the config expects. Its Rolldown groups put every module the
entry imports statically (`$initial`) into the entry's own file, so the page
names one script and one stylesheet. The project page (`/app/project/:slug`,
where the editor opens) stays a lazy route; its file holds the page and the
modules it imports that nothing loaded without it imports. The modules it
shares with pages or components loaded without it come one file for each set of
those importers (`project-shared-<first module>`), so none of them loads more
than before. A lazily loaded page or component counts as loaded with the project
page when it is one of the page's nested routes, shows the page itself, or only
the page's own modules load it. Other routes and lazily loaded components keep
Rolldown's own chunks. `tests/server/clientStartup.unit.test.js` checks the
stylesheet moves and the grouping on a sample module graph. Package releases also
verify the exact built HTML names one script, no module preloads and its
stylesheets after the screen; then, with every stylesheet held back, that the
screen paints, the editor's code asks for nothing for a second after its entry
arrived, and its first request after they arrive finds every stylesheet
applied.

`npm run build` builds the frontend for local source execution. `npm run
pack:release` verifies package boundaries, builds the frontend, assembles a
separate runtime directory, packs it, and tests that exact tarball in an isolated
npm installation. The result is `.vibe64-release/build-<id>/vibe64-<version>.tgz`.
`npm run smoke:package -- /absolute/path/to/package.tgz` repeats the installation
proof for an existing artifact. It tests the real server and frontend asset,
realtime WebSocket handshake (with long-polling refused, as JSKIT's realtime
refuses it), native terminal, Genesis indexing and catalog, and CLI paths.
The relocated runtime also instantiates Knex's MySQL and PostgreSQL clients
without connecting to a database. Their dynamically loaded `mysql2` and `pg`
drivers remain explicit runtime dependencies even when bundling cannot see the
loads, so Database inspection works outside the development installation.
The lazy-loaded `node-pty` terminal dependency is also explicitly included.
The native-terminal proof is shared with release artifact creation: it starts a
real PTY from the assembled package before release, catching missing packages
and unusable native binaries without depending on a project's dependencies.

`npm run smoke:new-project` (`tooling/verify-new-project-foundation.mjs`) is
an operator's proof run by hand: it makes a managed project, applies the
official JSKIT public starter, installs it from the registry with `npm ci`,
runs its `jskit:check`, `npm ls` and `verify`, and starts it until its health
URL answers. It needs the registry and takes minutes, so no check runs it;
`tests/server/newProjectFoundation.unit.test.js` only proves it still loads,
every module it imports resolving, and that loading it runs nothing.

`npm run npm-publish` runs `tooling/release/npm-publish.mjs`, which drives the
shared JSKIT release tool, whose `jskitRelease.pack` command is
`tooling/release/pack-release.mjs`, in this folder, wherever the repository
holding it keeps it, and commits and pushes nothing. It requires a clean
checkout matching `origin/main`. `jskit-release prepare` compares the built,
tested tarball's contents with the current npm version; when they differ it
bumps the patch version in the working tree and stops, so the bump is an
ordinary commit like any other change. Once that commit is on `main`, the next
run finds nothing to prepare, and `jskit-release publish` rebuilds and tests
the tarball and publishes that same file. Unchanged contents publish
nothing. Direct `npm publish` or `npm pack` in the source checkout fails with an
instruction to use these commands, avoiding publication of the development tree.
Every external dependency version must already exist in the target registry.
The lockstep pin of JSKIT and Genesis after their release (`jskit-release pin`) runs the
package's `jskitRelease.afterPin` after its install, the newly pinned
genesis-compiler's `genesis skills sync` by the bin that package declares, so a
Genesis bump and Vibe64's matching Genesis agent skill copies land in one pin
commit (`tests/server/minimalShell.validator.test.js` holds the command to
genesis-compiler's bin).

The shared builder discovers installed server providers once at build time and
compiles their registry, which the server bundle hands to JSKIT's
`createStaticInstalledRuntime`: the development server's runtime, with its
APP_ENV check, security headers and health, without reading `node_modules`.
It bundles helper entrypoints as well as the server, including the standalone
host execution helper, the Codex process leader
with its history adapter and the working-turns reader (`workingTurns.js`), which
a host tool loads by its package export from outside the editor, preserving
runtime-relative resource paths. The relocated-package test launches the Codex
process leader and verifies its adapter lifetime without invoking a provider,
and loads the working-turns reader from the relocated runtime as a host does. Pure JavaScript already included in
the bundles is not declared as an additional complete runtime dependency.
Package metadata, licenses and non-code assets remain in small bundled packages.
A folder a module reads from disk as files, scripts included, ships whole
(`VERBATIM_FOLDERS`: the browser extension, which the editor zips, and the
"Passes" page's layout, `passRunPage/index.html` and `view.js`, which it
publishes); the packager refuses a release that lacks any of their files, and
`runtimePackage.unit.test.js` refuses a folder a server module reads by its own
URL that holds a script and is not listed (22 Dec 2026: the release dropped
`view.js`, so no new pass page could be made).
Native modules and packages with dynamic runtime loading remain explicit pinned
npm dependencies. Their installed sizes are separate from the Vibe64 tarball.

JSKIT keeps the database-backed assistant in its own store feature, so a
supplied file-backed conversation runtime neither resolves, loads nor installs
the optional assistant database package. When that package is installed for SQL
storage, the materializer includes it using the existing optional-dependency
rule. The relocated assistant proof rejects database resolution and loading
while composing the actual file-backed runtime.

Composing applications pass their own helper entrypoints, external packages and
minification choice to this public builder. They consume the materialized
runtime, including installed external dependencies, without needing npm on the
activation host. The builder accepts only an empty separate destination and
never prunes the development node_modules directory.

The application theme is `src/theme/index.js`: one seed colour (Vuetify's default
blue, `#1867C0`), the Learning colour (`blend: false`, so its golden hue does not
move toward the blue seed), the subsystem colour (the teal of Architecture's
subsystem map, also `blend: false`, so subsystems stay apart from the blue pages),
the app's typeface and its own icons from
`src/theme/icons.js`, extended by `src/theme/extensions.js`, which Vibe64 leaves
empty and an app composed from Vibe64 replaces with its own colours and icons.
`src/main.js` builds Vuetify from it with JSKIT's `createMaterialVuetifyOptions`
(`@jskit-ai/material-web`): the md3 blueprint, light and dark Material 3 schemes
generated from the seed with every colour role (`surface-container-low`,
`outline-variant`, `learning-container` ...), Material Symbols Rounded behind every
`$` icon alias and JSKIT's component defaults; `material.css` adds the sizes props
cannot set. The theme's typography names Roboto for both Material 3 typefaces, the
brand one (display, headlines, large titles) and the plain one (everything else),
so the app keeps its font instead of JSKIT's default Roboto Flex. Roboto ships
inside the build: `src/styles/vibe64-font.css` self-hosts the variable latin subset
from `@fontsource-variable/roboto`, so every first launch renders it even where the
system has no Roboto. The person's Appearance choice picks the scheme, System
unless they chose Light or Dark.
`src/App.vue` keeps disabled actions on status and alert surfaces legible through
the shared roles. New notices use the theme surface/foreground pair, or a semantic
warning/error alert; components do not introduce grey background constants.
Borders, dividers and container tints use the theme's Material 3 roles directly
(`rgb(var(--v-theme-outline-variant))`, the `surface-container-*` tiers);
`src/styles/vibe64-m3.css` keeps only shape, spacing, motion, elevation and type
tokens and the Learning accent (`--v64-learning*`), built from the learning
roles. `src/theme/terminal.js` gives the terminal the dark scheme's surface and
on-surface in either appearance, because it is always a dark console. Content
colours, drawn the same in light and dark, are plain values in a `palettes.js`
beside the theme (`src/theme/palettes.js`, or a package's own `src/theme/`): the
Learn welcome's learner, Merc's avatars, the file tree's language tints, the
white marks and frosted monogram over course covers and the shading of Claude's
gold, crowned provider mark; components read them through `v-bind()` in their
styles or bound attributes. Shadows and scrims read the theme's `shadow` and
`scrim` roles with an alpha (`rgba(var(--v-theme-shadow), 0.12)`), as the
elevation tokens do, so no colour is written as channels outside `src/theme/`. A light tile that must stay light in either
appearance, such as the install QR code or a vendor logo, is a `v-sheet` with
`theme="light"`. A component names only `--v-theme-*` colours Vuetify declares for this theme, because the
browser ignores a declaration that names an undefined one;
`tests/client/vibe64ThemeColours.vitest.js` derives that set from the generated
theme, and fails on any other name in `src/` or a package's `src/`.
A device's reduced-motion setting reaches every screen: `src/styles/vibe64-m3.css`
then gives every CSS transition no duration and every animation a single
near-instant run, except Vuetify's indeterminate progress, which keeps moving to
show work under way, and turns off smooth scrolling. `src/main.js` opens Vuetify's
menus, selects and dialogs without their JavaScript fade, which no stylesheet
can end, through `src/lib/reducedMotionMenus.js`, which follows the setting as
it changes, as the stylesheet does, without a reload. Browser tests ask for reduced motion, so no step waits out an
animation.


The numbered `20261016-claude-rejected-input` repair joins the exact original
pre-write Claude guard to the retained Main routing attempt, interrupted agent
run, native binding and strict native history. It changes only a proven rejected
attempt into an explicit retryable failure; authored input, history and native
state remain unchanged. Temporary and archived chats are outside this correction.
The Terminals owner `assistantClaudeDeliveryUpgrade.js` uses existing session
inventory and Core's before/after publisher. Native nondelivery is rechecked on
backup resume. The assembled candidate CLI supplies the owner to Core; ordinary
application paths never run the repair. All writers must remain stopped until
candidate activation, including during interrupted-upgrade recovery.
