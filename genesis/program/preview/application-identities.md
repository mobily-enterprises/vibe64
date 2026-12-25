# Preview application identities

People can inspect an application as one of a small set of named application
users without turning that convenience into a sign-in mechanism of a staging or
production app.

## Sources

- Main: `packages/vibe64-project/src/server/previewApplicationIdentities.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-project/src/server/settingsAssistantContracts.js`
- `tests/server/vibe64SettingsActionTools.unit.test.js`
- `packages/vibe64-terminals/src/server/previewIdentityCommand.js`
- `packages/vibe64-core/src/server/commandFailureDetail.js`
- `tests/server/previewIdentityCommand.unit.test.js`
- `tests/server/commandFailureDetailRule.unit.test.js`
- `packages/vibe64-terminals/src/server/agentPreviewCommand.js`
- `packages/vibe64-terminals/src/server/agentPreviewCommandLine.js`
- `packages/vibe64-terminals/src/server/agentPreviewBrowserWorker.js`
- `packages/vibe64-execution/src/server/runtime/agentPreviewWrapperSource.js`
- `packages/vibe64-execution/src/server/runtime/agentPlaywrightCommandSource.js`
- `packages/vibe64-execution/src/server/runtime/agentPreviewBrowserWorkerSource.js`
- `packages/vibe64-genesis/src/server/outputs.js`
- `packages/vibe64-core/src/server/previewAuth.js`
- `packages/vibe64-core/src/shared/previewIdentity.js`
- `packages/vibe64-terminals/src/server/outputTargetLaunchContext.js`
- `src/lib/vibe64LaunchPreview.js`
- `src/components/studio/Vibe64OutputControls.vue`
- `tests/server/previewApplicationIdentityRules.unit.test.js`
- `tests/server/previewSkippedIdentities.unit.test.js`
- `packages/vibe64-terminals/src/server/outputTargetTerminal.js`
- `packages/vibe64-terminals/src/server/outputTargetLaunchStatus.js`
- `packages/vibe64-terminals/src/server/launchPreviewAuth.js`
- `packages/vibe64-ai-tasks/src/server/kinds/previewIdentity.js`
- `src/components/studio/Vibe64PreviewIdentityMenu.vue`
- `src/components/studio/PreviewIdentitySettings.vue`
- `packages/vibe64-project/src/shared/onboardingRequest.js`
- `packages/vibe64-genesis/src/server/promptContext.js`

## Public contract

Existing-project adoption and inspection requests initiate the identity
conversation for authenticated web applications. Managed-preview session guidance
also covers an existing project whose login blocks inspection. The agent reuses
known answers, asks for existing development account selectors and their intended
roles/default, and waits before configuring access. It offers the existing
application-owned adapter and App access settings rather than demanding passwords.
Public/non-web projects need no identity setup; deferral remains explicit while
independent setup proceeds. Account names and the Vibe64 viewer grant no roles,
and configured selectors still require rendered authentication/access evidence.

Managed app access stores named selectors in `.vibe64/preview-identities.json`
inside the exact selected source, so session changes follow ordinary Save.
Colleague reads and replaces the same complete ordered list through the canonical
Project actions. A session's coding agent does the same with
`vibe64-helper preview identities [save]`: the preview command service scopes it
to the session's bound project and source, accepts only selector types its Stack
declares under `#### Preview identity`, and calls the same Project save. It takes
the list itself or an object whose only field is `identities`; any other field,
such as the `identityTypes` or `invalidIdentities` a read also returns, is refused
before anything is saved, as is an object without the list. The agent
saves only names and accounts the person asked for or confirmed, never creates
application accounts or changes roles, and then verifies each name in Preview. The first entry is the default. It preserves unrequested entries,
uses the user's actual identifiers and retains the ordinary project permissions
and source-work locks. Inputs describe name, selector type and value explicitly;
the existing owner validates unique names, supported selectors and the 32-entry
limit. Responses contain selectors without filesystem paths or authentication
secrets. Configuring this list does not prove account existence, application
support or an authenticated browser session.
One owner, `inspectPreviewApplicationIdentities` in the shared
`previewIdentity.js`, checks each entry on its own (name, reserved names
`default`, `guest` and `you`, selector, extra fields, the limit) and gives the
position, the rule's code and the reason in plain words; every entry sharing a
name is invalid, so nothing guesses which was meant. Reads are tolerant: an
invalid entry, or a file that is not a version-1 identity list, never fails the
read. Project reads return the valid `identities` plus `invalidIdentities` and
`fileProblem`; Preview starts with the valid ones, its status carries
`skippedIdentities` and `fileProblem`, the Preview shows a notice with **Open
App access**, choosing a skipped name explains why, and the agent's status
lists each skipped entry. Writes are strict: every save (App access, Colleague,
the agent's helper) refuses the first invalid entry, naming its position, name
and reason, and writes nothing. App access shows every saved entry in its place,
marks each invalid one with its reason, keeps Save disabled until all are valid,
and lets an unchanged list be saved to replace an invalid file
(`tests/server/previewSkippedIdentities.unit.test.js`).
App access keeps an unsaved draft per project source (project and selected
session). A newer saved list from another tab, Colleague or the agent replaces
the draft only while it has no edits; under edits the page shows that the saved
identities changed, disables Save and offers **Reload saved identities**
(`tests/client/previewIdentitySettings.vitest.js`).

When the application refuses an identity, Preview's identity menu shows its
error with Fix it with AI. It starts the `preview-identity`
[AI task](../conversation/ai-tasks.md) with the failed identity and error: the
AI makes the application's own idempotent development seed create that account,
and the task's check runs the same identity command a sign-in runs, on the
server with no browser (`verifyPreviewIdentity`). Done means the application
accepts the identity; the person chooses it again to sign Preview in. A stopped
or identity-less Preview stops at `needs_you` without asking the AI again.

When a
web-presented Vibe64 Outputs target declares
`vibe64.preview-identity.command.v1`, Vibe64 offers those names and guest mode,
maps the command's declared runtimes, invokes the safe committed
application-owned executable with a fresh per-run secret, and refreshes the
managed browser session. The executable may select an existing application
user by the declared email, login, or user-ID selector. Arbitrary caller
identities are rejected, and Vibe64 never creates users or changes their roles
or data. The Outputs parser is the only validator of that command contract
(protocol, executable, identity types, environment names, runtimes and
timeout); launch, Preview auth and the command runner use its result as given.
This command is Preview's only authentication mode; a terminal recorded with any
other mode gets no Preview authentication. A failed command's error says why,
for the person and the AI: its exit status and its own words, its protocol
answer's `code` and `error` or else its stderr's last lines, bounded plain text
with cookies, credentials and its Env's secret redacted
(`commandFailureMessage`): every development Env value marked secret, whatever
its name, read only when the command fails from the project service's
`projectEnvironmentSecretKeys` (person-marked typed and linked values, a
secret-looking name by default, managed resources' secrets), and every value
when those keys can't be read, besides the names the shared secret-name rule
(`vibe64-core/src/shared/secretFieldNames.js`) matches. Every Vibe64 site that turns a failed captured
command into an error keeps the command's words the same way; a source check
refuses one that drops them.

Managed-browser identity selection always exchanges its grant at the canonical
Preview proxy URL. If earlier browser navigation left that origin, selection
returns the existing page to Preview first, without resetting the browser.
Navigation within Preview retains its current route. An exchange must return
explicit success; malformed responses fail with their HTTP status without
printing the response body or grant.

Preview status names only the proxy as the browser endpoint and uses it for the
observed page URL. The direct application endpoint is explicitly nested under
diagnostics for machine probes and the existing native application test runner.
`inspect-url` fails when the proxy is unavailable; it never substitutes the raw
application address. Browser eval exposes the canonical proxy as `preview.url`,
even after code has navigated the page elsewhere. Command help and session
guidance show route navigation relative to that URL. The preview wrapper owns
its help text and prints it without the control socket; the session command
service reuses that one text. When no identity is configured, status names the
helper save route.

After a service restart, stale browser metadata may no longer match the current
control token. Browser recovery uses the execution manager's durable ownership
for the exact project and session, never an execution ID from invalid metadata.
Only a proven empty browser service scope and a dead control socket permit
replacement. Unproven cleanup or an unrelated live listener remains a visible
failure, and a later request can retry recovery. Playwright preparation failures
retain the underlying browser diagnostic rather than claiming authentication
failed before application login was reached.
