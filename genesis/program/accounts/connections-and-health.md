# Accounts, connections, and Studio health

People can connect the external accounts needed for agent and repository work
and see whether the Studio host is ready to support them.
Account status, native login/logout, model routing, Git identity, personal
profile and curated provider operations use actor-authorized named actions.
These are workspace account operations and do not require a project or coding
session. Canonical inputs reject caller-supplied users and enforce required
fields; existing account services retain credential ownership, revision checks
and native lifecycle rules.
The Account settings **You** tab also offers an Appearance choice (Light, Dark,
System, the default). It is a per-browser convenience in `src/lib/appearance.js`, read once
at startup as Vuetify's default theme and applied with `theme.change`; it is
not an account operation and writes no server state.
The five `vibe64.accounts.ai-connections.*` actions own provider list/catalogue,
save/remove and model access. Standalone and catalogue HTTP adapters dispatch the
same contracts. One AI management policy, the account runtime's
`requireAiManagement` (default: only the workspace owner; a host may replace
it, with a policy that answers at once: one that answers with a promise is
refused with a TypeError), decides Claude and Codex sign-in, curated provider keys, saved
connections, model access and model routing save/preview/`canConfigure`, and
the action enforces it on every lane, including direct execution. The existing store owns validation, credential writes,
runtime invalidation and change publication. HTTP field selection derives from
the action schema; a URL provider takes precedence over body input. Login
WebSockets retain their transport adapter. Model routing read/preview/save
have bounded Colleague presentations. `useModelRouting` owns main chat's
selection (`mainChatSelection`: the owner's effective Senior, else its
recommendation), which session creation and renewal dialogs share. The existing connection list also supplies
an owner-only assistant projection of regular Z.AI saved connection, preferred
provider, default model and model-access mode, without key hints, fingerprints,
other connections or credential paths. Its HTTP result remains the original
complete sanitized UI list. Missing regular Z.AI and unavailable storage are
distinct; a Coding Plan does not satisfy this check. Saved facts do not prove
current credentials, credit, entitlement, Senior routing or Colleague selection.
Registration, key entry and paid-model consent remain human UI operations.
Regular Z.AI verification identifies temporary overload and insufficient balance
without exposing raw provider text. Failed verification never replaces a saved
key; overload calls for a later retry rather than credential replacement.
The list read goes through the same AI management policy. A signed-in context freshly resolves the actor and rejects missing
authentication before execution; standalone retains its original authorized
loopback/no-login lane. Other account actions remain excluded.
So the default policy sees no actor only in a standalone editor, which has no
sign-in and whose one person is its owner, and it lets that person manage AI
on every lane: the loopback-only HTTP routes and Colleague's tools alike. This
differs on purpose from an owner-only operation's local owner
(`actionContext.js`), which needs the loopback request itself, so requestless
work never runs one.

## Sources

- `packages/vibe64-accounts/src/server/accountsActions.js`
- `packages/vibe64-accounts/src/server/accountsRuntime.js`
- `packages/vibe64-accounts/src/server/aiConnectionError.js`
- `packages/vibe64-accounts/src/server/aiConnectionRecords.js`
- `packages/vibe64-accounts/src/server/inputSchemas.js`
- `packages/vibe64-accounts/src/server/routingAssistantContracts.js`
- `tests/server/vibe64AccountActionDispatch.unit.test.js`
- `packages/vibe64-core/src/server/codexAuthState.js`

- `packages/vibe64-core/src/server/assistantRoutingStore.js`
- `packages/vibe64-accounts/src/server/modelRouting.js`
- `packages/vibe64-accounts/src/server/codexProviderKeys.js`
- `packages/vibe64-accounts/src/server/assistantRoutingUpgrade.js`
- `packages/vibe64-accounts/src/server/assistantRoleUpgrade.js`
- `packages/vibe64-accounts/src/server/assistantHelperUpgrade.js`
- `packages/vibe64-accounts/src/server/upgradeValues.js`
- `packages/vibe64-core/src/server/stateUpgrades/20260926-assistant-role-names.js`
- `packages/vibe64-runtime/src/shared/assistantRouting.js`
- `packages/vibe64-runtime/src/shared/assistantRoutingAssignments.js`
- `packages/vibe64-runtime/src/shared/assistantRoutingScores.json`
- `packages/vibe64-runtime/src/shared/assistantLabels.js`
- `packages/vibe64-accounts/src/client/composables/useModelRouting.js`
- `packages/vibe64-accounts/src/client/studio/ModelRoutingForm.vue`
- `packages/vibe64-accounts/src/client/studio/modelRoutingDraft.js`
- `packages/vibe64-accounts/src/client/studio/useModelRoutingPreview.js`
- `packages/vibe64-accounts/src/client/studio/useModelRoutingRecommendations.js`
- `packages/vibe64-accounts/src/client/studio/ModelRoutingRow.vue`

- `packages/vibe64-accounts/src/server/aiConnectionStore.js`
- `packages/vibe64-accounts/src/server/aiConnectionService.js`
- `packages/vibe64-accounts/src/server/aiConnectionRuntime.js`
- `packages/vibe64-accounts/src/server/opencodeCatalogPages.js`
- `packages/vibe64-accounts/src/server/assistantProviderPolicy.js`
- `packages/vibe64-accounts/src/server/zaiConnectionVerifier.js`
- `packages/vibe64-accounts/src/client/studio/AiConnectionDialogs.vue`
- `packages/vibe64-accounts/src/client/studio/AiProviderKeyForm.vue`
- `packages/vibe64-accounts/src/client/studio/AiConnectionRow.vue`
- `packages/vibe64-accounts/src/client/studio/AiProviderManage.vue`
- `packages/vibe64-accounts/src/client/studio/AiSetupAdvanced.vue`
- `packages/vibe64-accounts/src/client/composables/useAiConnectionManager.js`
- `packages/vibe64-accounts/src/client/composables/useAiProviderPicker.js`
- `packages/vibe64-accounts/src/client/composables/useNativeAiSetup.js`
- `packages/vibe64-accounts/src/client/composables/useConfiguredAiRows.js`
- `packages/vibe64-accounts/src/client/composables/useAiKeyEditor.js`
- `packages/vibe64-accounts/src/client/composables/useModelAccess.js`
- `packages/vibe64-accounts/src/client/composables/useAiConnectionRemoval.js`
- `packages/vibe64-accounts/src/client/lib/aiConnectionChoices.js`
- `packages/vibe64-accounts/src/client/lib/zenModelCheck.js`
- `packages/vibe64-accounts/src/client/composables/useAiConnections.js`

- `packages/vibe64-core/src/shared/curatedCodexProviders.js`
- `packages/vibe64-core/src/server/codexProviderConnections.js`
- `packages/vibe64-core/src/server/codexCacheUpgrade.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261029-codex-unused-caches.js`
- `packages/vibe64-accounts/src/client/studio/NativeProviderConnections.vue`
- `packages/vibe64-accounts/src/client/studio/CustomEndpointForm.vue`
- `packages/vibe64-accounts/src/client/studio/CustomEndpointAdvanced.vue`
- `tests/server/customModelEndpoints.unit.test.js`
- `packages/vibe64-accounts/src/client/composables/useCodexProviderConnections.js`
- `src/components/studio/Vibe64AuthSettingsButton.vue`

- `packages/vibe64-accounts/src/client/onboarding/aiOnboardingProviders.js`
- `packages/vibe64-accounts/src/client/onboarding/aiOnboardingEvents.js`
- `packages/vibe64-accounts/src/client/onboarding/useAiOnboarding.js`
- `packages/vibe64-accounts/src/client/onboarding/AiOnboarding.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiSetup.vue`
- `packages/vibe64-accounts/src/client/onboarding/useAiSetupAttempt.js`
- `packages/vibe64-accounts/src/client/onboarding/useStageTitleFocus.js`
- `packages/vibe64-accounts/src/client/onboarding/useAiSetupCards.js`
- `packages/vibe64-accounts/src/client/onboarding/useAiSetupTools.js`
- `packages/vibe64-accounts/src/client/onboarding/useAiSetupSuccess.js`
- `packages/vibe64-accounts/src/client/onboarding/useAiSetupProviderLinks.js`
- `packages/vibe64-accounts/src/client/onboarding/useAiTeamSetupOffer.js`
- `packages/vibe64-accounts/src/client/onboarding/AiSetupProviderCard.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiSetupConnectSteps.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiSetupRoutingChoice.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiSetupSuccessMark.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiSetupHelloProof.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiSetupModelsSummary.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiTeamSetupCard.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiOnboardingHost.vue`
- `packages/vibe64-accounts/src/client/onboarding/AiOnboardingMark.vue`
- `packages/vibe64-accounts/src/theme/palettes.js`
- `packages/vibe64-accounts/src/client/onboarding/AiOnboardingSetUpPill.vue`
- `packages/vibe64-accounts/src/client/studio/AIAccountsSetup.vue`
- `src/App.vue`

- `packages/vibe64-accounts/bin/claude-auth-browser`
- `packages/studio-terminal-core/src/server/claudeRuntime.js`
- `packages/vibe64-accounts/src/client/studio/ProviderAccountsSetup.vue`
- `packages/vibe64-accounts/src/client/studio/CodexSignInSteps.vue`
- `packages/vibe64-accounts/src/client/studio/SignInReferenceImage.vue`
- `packages/vibe64-accounts/src/client/composables/useProviderAccountsSetup.js`

- Main: `packages/vibe64-accounts/src/server/service.js`
- `packages/vibe64-accounts/src/server/accountAccess.js`
- `packages/vibe64-accounts/src/server/accountStatusReads.js`
- `packages/vibe64-accounts/src/server/accountRecords.js`
- `packages/vibe64-accounts/src/server/accountCredentials.js`
- `packages/vibe64-accounts/src/server/accountFiles.js`
- `packages/vibe64-accounts/src/server/accountHostCommands.js`
- `packages/vibe64-accounts/src/server/accountsDebug.js`
- `packages/vibe64-accounts/src/server/authCommands.js`
- `packages/vibe64-accounts/src/server/authSessionViews.js`
- `packages/vibe64-accounts/src/server/authTerminals.js`
- `packages/vibe64-accounts/src/server/codexAccountStatus.js`
- `packages/vibe64-accounts/src/server/githubAccountStatus.js`
- `packages/vibe64-accounts/src/server/registerRoutes.js`
- `packages/vibe64-accounts/src/server/authTerminalRoutes.js`
- `packages/vibe64-accounts/src/server/connections.js`
- `packages/vibe64-accounts/src/server/personalProfile.js`
- `packages/vibe64-accounts/src/server/signInStatusRuntime.js`
- `packages/vibe64-accounts/src/server/operatorCliWarning.js`
- `packages/vibe64-core/src/server/terminalWebSocketRoutes.js`
- `packages/vibe64-core/src/server/localStudioRequest.js`
- `server.js`
- `tests/server/smoke.test.js`
- `packages/vibe64-core/src/server/editorFraming.js`
- `config/server.js`
- `tests/server/editorSecurityHeaders.unit.test.js`
- `server/lib/browserLifecycle.js`
- `server/lib/upgradeSocketErrors.js`
- `server/lib/editorSockets.js`
- `server/lib/upgradeObserver.js`
- `server/lib/upgradedSockets.js`
- `tests/server/upgradeObserver.unit.test.js`
- `server/lib/slowRequestLog.js`
- `tests/server/slowRequestLog.unit.test.js`
- `tests/server/editorPeerResets.integration.test.js`
- `packages/vibe64-accounts/src/server/Vibe64AccountsFeature.js`
- `packages/vibe64-accounts/src/client/composables/useAccountAuthSessions.js`
- `packages/vibe64-accounts/src/shared/authOutput.js`
- `packages/vibe64-accounts/src/shared/gitIdentityInput.js`
- `packages/vibe64-execution/src/server/engines/helperClient.js`
- `packages/vibe64-runtime/src/shared/assistantSelection.js`
- `packages/vibe64-sessions/src/server/registerRoutes.js`
- `packages/vibe64-sessions/src/server/sessionAssistant.js`
- `packages/vibe64-terminals/src/server/agent/providers/opencodeAssistantCatalog.js`
- `packages/vibe64-terminals/src/server/codexAccountPreparation.js`
- `packages/vibe64-terminals/src/server/codexAssistantCatalog.js`
- `packages/vibe64-terminals/src/server/opencodeServerProcess.js`
- `packages/vibe64-terminals/src/server/openCodeHostPreparation.js`
- `packages/vibe64-terminals/src/server/openCodeConversationAccounts.js`
- `packages/vibe64-terminals/src/server/service.js`
- `packages/vibe64-terminals/src/server/serviceAgentProviders.js`
- `packages/vibe64-terminals/src/server/serviceProviderAccess.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentManager.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentAccess.js`
- `packages/vibe64-terminals/src/server/agent/sessionAgentLifecycle.js`
- `packages/studio-health/src/server/service.js`
- `packages/studio-health/src/server/studioHealthActions.js`
- `packages/studio-health/src/server/inputSchemas.js`
- `packages/studio-health/src/server/registerRoutes.js`
- `src/components/studio/StudioHealthScreen.vue`
- `src/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue`

## Public contract

The native provider connection store exposes its existing private `read(providerId)`
to the terminal service for optional DeepSeek balance, GLM pay-as-you-go balance
and GLM Coding Plan quota reads.
This is a server-only credential lookup; account responses never include the key.
Usage collection, normalization and display belong to the conversation subsystem.

Native terminal and browser-lifecycle WebSockets require a browser Origin that
matches the request host, port and HTTP(S) scheme, including the host's forwarded
protocol. Authenticated cookie sockets cannot omit Origin; local command-line
clients retain the loopback-only exception. Authentication does not bypass this
check. Native incoming WebSocket messages are limited to 1 MiB, the `maxPayload`
of the editor's @fastify/websocket server (`server/lib/editorSockets.js`), which
every native socket route shares (a terminal, browser lifecycle, a lent
browser's) and which closes a socket that sends a larger frame; realtime's
Socket.IO server at `/socket.io` is a separate one with its own message limit;
file attachments use their separate upload API. A peer that
resets a connection never ends the editor: Node takes its own error listener off a WebSocket upgrade's connection
before it hands it over, and a route's handler adds one only at its handshake,
after every Fastify hook (a host's sign-in check among them), so `server.js`
gives every upgrade's connection a listener before any handler sees it
(`server/lib/upgradeSocketErrors.js`). A reset before the editor has written
anything on the connection (no handshake, no refusal) is logged at warn
(`vibe64.server.upgrade_socket_error`, with the address's path, never its query),
judged from the connection's own written bytes, never from which libraries'
error listeners it carries; the connection is destroyed either way, and an
answered one is its handler's to close. Nor does a request line whose target
is no address (`GET //`, a port past 65535), which Node's parser lets through:
the local access gate, which reads each address before Fastify, answers it 400
(`vibe64_request_address_invalid`) before it looks at the key
(`server/lib/localAccess.js`). The upgrade error listener, and the one keeping
each upgraded connection so a stop's drain ends it with the rest
(`server/lib/upgradedSockets.js`), only observe: they run through
`observeUpgrades` (`server/lib/upgradeObserver.js`), which wraps the server's
`emit` and runs before every 'upgrade' listener without being one. Realtime
(from @jskit-ai/realtime 0.2.122) refuses at once an upgrade no listener takes
and refuses to start beside an application 'upgrade' listener that declares no
path (`config.realtime.upgradePaths`), so an observer added as a listener
stopped the editor starting (23 Dec 2026); through the wrapper, realtime still
records each socket's state after the observers and refuses what nobody
serves. Every request's wait is visible from its arrival
(`server/lib/slowRequestLog.js`): an answer that starts five seconds or more
after its request arrived logs `vibe64.server.slow_answer`, and a request whose
client closed before its answer (the hosted edge's minute, a closed page) logs
`vibe64.server.request_abandoned`, both at warn with the method, route template
and elapsed milliseconds, never the concrete path or query. The server (`server.js`) believes forwarded
headers (X-Forwarded-For, -Proto, -Host) only from the proxies JSKIT's
`TRUSTED_PROXIES` names, so a visitor's own header never makes a request look
local or HTTPS. Unset, JSKIT believes loopback and the addresses mobilynet's
edge reaches the machine from (`MOBILYNET_EDGE_ADDRESSES`, which mobilynet
sets), so a host on mobilynet names nothing; another host whose edge ends TLS
names that edge's addresses in `TRUSTED_PROXIES`. The local Studio check compares the Host header its
connection carries, as the Origin match does: a trusted proxy's
X-Forwarded-Host only routes output, such as a Preview's public address.

Only the editor may frame the editor. Outside development and test (an unset
or unknown `APP_ENV` included), every answer the server sends, pages, files,
API answers and errors alike, carries `Content-Security-Policy:
object-src 'none'; base-uri 'self'; frame-ancestors 'self'` and
`X-Frame-Options: SAMEORIGIN`
(`packages/vibe64-core/src/server/editorFraming.js`, which `server.js` registers
before anything else): a host's Previews can be same-site with its editors, and
a signed-in editor's `SameSite=Lax` cookie reaches a same-site frame, so a
Preview could otherwise frame the editor and trick clicks; no page of the
editor's loads plugin content or takes a `<base>` that sends its relative
addresses elsewhere. The policy restricts no scripts yet: the training visual
player imports its diagram's controller as a `blob:` module inside its frame,
which would inherit an editor's `script-src`, so that frame moves to an origin
or route of its own first. The server's hook is
the one writer of these two headers (`config/server.js` sets JSKIT's
`frameAncestors: false`): a route's own policy gains the directive in its one
header; a route that names its frame ancestors keeps them and gets no
X-Frame-Options. Answers framed on purpose keep their own headers: a Pages
viewing link's (`framedOnPurpose`) and every Preview's, which its own proxy
serves. Development and test name no frame ancestors, as an outer editor's
Preview frames the editor when Vibe64 is developed in Vibe64.

Every answer also carries JSKIT's security headers, from the development server
and the release's server bundle alike: the bundle starts its features through
JSKIT's `createStaticInstalledRuntime` with the providers its build collected
(`tooling/release/server-build.mjs`), the same runtime the development server
starts. They are `X-Content-Type-Options: nosniff` and `Referrer-Policy:
strict-origin-when-cross-origin`, and `Cache-Control: no-store, no-cache,
must-revalidate` on each API answer that sets none, in every environment; in
staging and production also `Strict-Transport-Security: max-age=31536000`, a
year of HTTPS for the editor's own host name only (no `includeSubDomains`, as
each Preview is a name below it, and no preload). A route's own header wins.
`config/server.js` turns JSKIT's report-only content policy off, as no
endpoint receives its reports. Every page names its `APP_ENV`
(`jskit-app-environment`), and the server refuses to start with `APP_ENV`
missing or unknown, with staging or production and `NODE_ENV` other than
`production`, with `SIDE_EFFECTS`, `PROD_DB_NAME` or
`AUTH_LOCAL_FILE_PRODUCTION_ACK` set, or with `STAGING_REACHES_REAL_PEOPLE`
anything but `true` in staging.

Colleague exposes the canonical Models (`model-routing`) read, preview and save
actions without project selection. Their assistant results contain each setup's
saved values, recommendations, effective models, illustrative previews and
access/availability metadata, not account identities, credentials, provider error details or private
runtime context. The ordinary HTTP read retains its full UI result. `view: "main"`
returns only main chat's selection (the owner's saved Senior, read from the
routing store without any live catalogue; only an unsaved setup builds the full
view for its recommendation) and `canConfigure`. **Start an AI session** uses
it, offering its per-session **Change** only when `canConfigure`; session renewal
uses it for main chat's AI, and an open session for `canConfigure`, which shows
the chat's Models cog. They share one cached read, so opening a session starts
no model discovery; only opening Models makes the full read. Supplying
`setup` and `choiceRole` requests that role's choices as a 20-item page,
optionally filtered by `choiceSearch` and advanced through `choiceOffset` and
`nextOffset`.
Choice variants are limited to 100 with their full count; identifiers are exact
and selecting a choice still requires native validation.

The session Custom picker requests `allConnectedModels` through the capability
HTTP route. The session agent manager collects each connected provider's model
pages, retaining catalogue revision checks and ordinary access validation.
That whole connected catalogue is the picker's only model-list read for each
tool: opening, reopening within its 30-second freshness and switching tools
reuse it, because a read can start the tool's discovery process. Apply submits
its revision, as Models setup does; `resolveSelection` checks a choice whose
revision differs from its provider's page (Claude's external providers) against
the whole catalogue. Pending or failed reads block Apply, and a refused Apply
reloads the selected tool's choices. Native discovery, access checks and the
server's exact stale-revision rejection remain unchanged.

Preview and Save take the same structured owner/team setup role contract.
A null value explicitly disables the role, `{ follows: role }` restores Same as,
and omitted roles are preserved.
They keep the service's owner policy, revision guard, route/access validation,
atomic persistence and realtime events. A preview does not write. A stale save
must be reread and reviewed, not silently repeated. A successful save changes
future routing decisions; it does not retarget active agents, session chat modes
or Colleague's own model. No Helper review remains: the schema-5 state upgrade
turned a pending one into Quick helper off.

Models (the routing file) is a shared Accounts surface with two setups. The
owner setup has Senior, Junior, Router, Colleague, Fix it with AI, Explain &
check and Quick helper; the team setup (`nonOwner`) has only the four helpers.
Main chat (Auto, Senior, Junior, review, Deslop) resolves through the owner
setup, whose Senior and Junior share one tool; a non-owner's helpers resolve
through the team setup. The one exception is a non-owner in their own practice
project (a lesson is private to its learner): `assistantRoutingSetupValues`
resolves main chat through the team setup, with Colleague as Senior and Junior
and Quick helper as Router, so a personal plan is never reached. Dispatch knows
the lesson from the practice request scope or the practice runtime, never from
input. Each role holds an exact selection, `null`
(off), `{ follows: role }`, or nothing. Saves are atomic and revision-checked in
the editor's private state at `editor-private/ai-connections/routing.json`
(schema 5; below the state root until 3 Dec 2026, where a session's AI writes);
unreadable settings are preserved for recovery and older formats require the
explicit stopped-service upgrade. Only the owner saves either setup; the team
setup refuses personal (`ownerOnly`) selections per field. The server validates
changed assignments against their destination catalogue; an unrelated edit
preserves unchanged unavailable references and their recommendation
provenance. Execution validates its actual destination again. A save changes
future work only; it does not retarget active agents or a person's own
Colleague choice.

The read view returns, per setup and role, the saved value, whether it is
configured, the effective selection (following `follows`), the followed role,
the recommendation, the choices with access and tool, and any error, plus the
host's `team` facts (`available`, `ownerName`, `memberCount`) and the viewer's
decisions. Preview evaluates a draft for both setups without writing.
`preferProvider: { setup, modelProviderId, engineId }` restricts that setup's
recommendations to one provider in one tool when it offers a valid choice; AI
onboarding's Use as main AI and the team card use it. Successful sign-in, key
setup and session creation fill absent owner roles from recommendations;
repeating setup preserves every saved choice, including an explicit off role.

`ModelRoutingForm` renders Models wherever it is opened: AI setup's Models
summary and Review models, the connection dialogs, and the owner-only chat-mode
overlay. Rows (`ModelRoutingRow`) are grouped Main chat and Helpers, each with
the role's exact purpose copy, a model picker and a separate thinking picker;
the team setup shows Helpers only and lists no personal choices. A following
role is one line ("Same as Senior · Opus 5.5 · High") with Change; an explicit
row of a following role offers "Use Senior's model". The tool appears in the
selection only when it differs from the model's default (`routingRunsInChoices`
groups choices by provider, model and billing). A per-row Advanced opens only
for a subscription model, which states its fixed tool ("Runs in Claude Code —
required by your Claude plan."), or for a key model connected in several tools,
which offers Runs in radios with Recommended on the default: the card's own tool
when it can run the model, else OpenCode. Changing model keeps the row's tool
when the new model runs there. The Owner (you) | Team members switch appears only
to the owner, when the team setup has a value or the screen opened on it; the
team view explains that main chat runs on the owner's setup with owner
approval, and an empty team setup offers Add a DeepSeek key. Non-owners read the
team setup with a note pointing to Colleague's own model menu.
Review recommendations lists differing roles for the visible setup as one
compact line each; Apply to form changes only the draft and Save persists.
Unsaved edits refresh a cancellable preview ("Checking access…"); stale replies
are ignored, a conflicting revision keeps the draft with Reload current
choices, and viewer changes discard open reviews. Response caches include the
host's actor, role and project identity. The form keeps its setups, role groups
and draft comparisons in `modelRoutingDraft.js`, its preview in
`useModelRoutingPreview` and Review recommendations in
`useModelRoutingRecommendations`.

After connecting an account, the form opens in proposal mode with one checkbox
per changed owner role (Current and Suggested lines with access); custom
assignments start unchecked, Keep current models closes without saving and
Configure AI setup opens the full form. Proposals come from global
recommendations, or, for AI setup's Use as main AI, from a preview preferring
that provider in the tool it is connected through. Saves submit only actual
edits, so untouched absent roles stay absent.

Recommendation values live in the checked-in `assistantRoutingScores.json`,
keyed by exact orchestrator/provider/model route and the scored roles Senior,
Junior, Router and Quick helper. Colleague, Fix it with AI and Explain & check
recommend following another role, except the team's Colleague, scored as
Senior. Every role prefers Claude/Anthropic, then Codex/OpenAI, then DeepSeek,
then GLM; ties prefer Claude Code, then the saved value, then the stable route
key. A score row may name a role's thinking (Claude Code's Opus recommends
Medium for Junior); otherwise Router and Quick helper recommend Low and the
others High. Unlisted models use their provider's lowest tier; unknown
providers use the JSON default 2, and OpenCode Zen's free Big Pickle is never
offered. Recommendations never change saved assignments without an explicit
save.
These priorities apply only to qualified routing choices. Codex currently admits
native OpenAI models, DeepSeek Flash, and GLM 5.3 through Z.AI Coding Plan. Both
external routes passed managed Astra → coding model → Astra tool-history and
interruption checks; GLM uses the existing history adapter without another
transport component. DeepSeek Pro shows Compatibility pending until its
cross-model history is verified. A saved
unqualified route reports an actionable error and is never silently replaced.
Credential connectivity and Claude's protocol check do not establish Codex
round-trip history compatibility.

Curated external keys are independently saved and checked against Responses for
Codex and Messages for Claude Code. Setup validates only the selected
orchestrator. Check saved key reads only that pair's server-held credential,
without returning it to the browser. Failed validation leaves the prior working
key and every other orchestrator/provider untouched. Readiness and redacted
metadata reach the client; provider URLs remain curated.
Claude's access reader applies the connection's scope: DeepSeek API access is
shared, while the GLM Coding Plan and native Claude subscription are personal.
The separate `zai` API connection declares workspace access; its setup requires
a pay-as-you-go account without a Coding Plan. Billing is not inferred from
successful protocol access.
The native OpenAI badge uses the runtime's authentication access policy: ChatGPT
login is Personal use; an OpenAI API key is Workspace use. Unreadable access
metadata leaves the badge absent instead of guessing from account storage scope.
When an access read reports a selection unavailable because its account is not
connected, it also names that account as AI Accounts does, in
`missingAccountLabel`: **Claude** for the Claude plan, **Codex (OpenAI)** for
Codex's own sign-in (both from the engine definitions in `agentSettings.js`), a
curated key provider's label (DeepSeek, GLM), or an OpenCode connection's
trusted product label. A removed OpenCode connection keeps a name only for
providers whose policy names them (OpenAI, Anthropic, DeepSeek, OpenCode Zen,
Z.AI); an OpenCode key whose model is not enabled, and unrecognised providers,
carry no name, so the refusal stays generic instead of claiming a disconnect.
External catalogue and access reads do not start a native Claude inference
process. Connection facts retain a safe identity from the existing owner:
Codex's login identity, curated key generation, native Claude account identity,
or OpenCode credential fingerprint. OpenCode retains scope and identity when a
particular model is disabled; model availability cannot change personal/shared
classification. Unknown or removed credentials have no usable identity.

Standalone and catalogue editors compose the same AI Accounts screen
(`AiSetup` with `inline`, the onboarding stage itself), catalogue
validation, provider policy, connection store and runtime wiring. The local
account button opens a menu with Account settings and, while an onboarding host
can open for this viewer, Redo onboarding. The Account settings dialog has You,
AI Accounts and GitHub tabs. Inline, `AiSetup` reads its own onboarding
state, has its own Back and Done (finishing returns to the overview, not to
Colleague), offers no Set up later, and its exposed `openProvider` sends a
native or curated provider to its card's Manage (when configured) or connect
step, and a catalogue provider with revision, `opencode` or an unknown id to the
manager's key editor, picker or Add a connection; a route's `providerId`
without revision does the same once connections are read. AI Accounts offers
Codex, Claude Code and OpenCode, including OpenAI, DeepSeek and GLM through Codex,
and Claude, DeepSeek and GLM through Claude Code,
and the current OpenCode provider catalogue. An AI connection request opens the
requested provider's setup. Hosts choose the API endpoint, credential context
and account-management authorization; they do not duplicate these forms or
provider operations.
Connection setup describes available models and directs role choices to Model
routing. Connecting GLM or a Zen key does not promise to replace saved defaults;
recommendations and their application belong to the shared routing flow.
Advanced lists configured connections under Claude Code, Codex and OpenCode;
empty orchestrator groups are omitted. A curated key verified for both native
orchestrators has a separate row in each group. Manage opens that exact
orchestrator/provider pair. Configured engine membership remains visible during
a failed credential transition so reconnection opens the correct form. A
Claude-only key remains absent from Codex's group and usable catalogue. Vibe64
includes no AI: OpenCode Zen appears only with the person's own Zen key, as an
ordinary removable connection. Add a connection lists only
orchestrators with missing provider connections, then their unconfigured
providers. Manage has no provider selector. Native expired/reconnecting
accounts and configured external pairs remain in Manage. OpenCode availability
comes from its refreshed catalogue; loading or failure is not treated as
exhaustion. When no supported connections remain, Add connection is disabled.
Adding an orchestrator requires its own independent key entry and verification.
The same key may be entered deliberately for several pairs; no key is copied.
Removal confirms the exact owning orchestrator/provider.

AI onboarding is owned by the client `onboarding/` module of
`packages/vibe64-accounts` and composes these same setup components in their
embedded mode; it has no connection implementation of its own.
`AiSetup` holds the flow: its screens, the team focus and the tour offer.
`useAiSetupAttempt` holds one attempt at a provider: choosing it, its connect
step, finishing, and the routing decision finishing may need.
`useStageTitleFocus` gives `AiSetup` and the `AiOnboarding` shell the focus
move onto each new screen's title. `useAiSetupCards` (with `useAiSetupTools` for each card's AI
tool on this computer) decides the cards' order, main AI and next action, and
is provided to each `AiSetupProviderCard`; `useAiSetupSuccess` owns success's
Colleague note and hello, `useAiTeamSetupOffer` the team card's offer, and
`useAiSetupProviderLinks` `openProvider` with route following. The connect
steps, routing choice, success mark, hello reply and Models summary are parts
of their own (`AiSetupConnectSteps`, `AiSetupRoutingChoice`,
`AiSetupSuccessMark`, `AiSetupHelloProof`, `AiSetupModelsSummary`).
`aiOnboardingProviders.js` is the only place for provider ranks, copy, each
plan's official name and price with any budget advice beneath it,
the monogram shape, sign-up URLs, the orchestrator and provider id each card connects
through, and which saved connections count as that provider. DeepSeek connects
as a curated provider inside Claude Code (`deepseek`), and GLM as a curated Codex
provider (`zai-coding-plan`). The GLM card
also carries the one free option (`free`): GLM-4.7 Flash with a free Z.AI
account, free on Z.AI's regular API. It connects through OpenCode (`zai`) as a
card of its own, shown inside the GLM card, with `AiOnboardingKeyConnect`: the
same AI connections save route, using the live catalogue's provider revision
and server-side key verification.
`AiOnboardingHost` takes the AI connections endpoint, whether the viewer can
configure AI and an actor key; the local editor mounts it in `src/App.vue` and
hosts mount it once with their own endpoint and owner check. It opens on
`requestVibe64AiOnboarding`, and opens by itself at most once per page load
only when the viewer can configure AI, account status, curated providers and
OpenCode connections loaded without error, no AI is set up, no dialog is open, the route is not Learning, and Set up later is not
active. `useAiOnboarding`'s `setUpState` (`aiSetUpState`) is `set-up`,
`not-set-up` or `unknown`: nothing connected while a Claude or Codex row is
`error` (its check gave no answer) or `unavailable` (its program didn't start)
is `unknown`, so neither the auto-open nor `aiOnboardingNeeded` (the Set up AI
button and Colleague's note) treats it as no AI. The host's module-level
decision is first-run guidance: once the page reads `set-up`, it never opens by
itself on that page, so a Disconnect or account switch, which leaves every open
tab briefly with no AI, does not raise it; the requested entries still do.
Closed, the host reads only what decides that (the three connection lists);
the owner's AI setup (model routing) is read while its dialog is open, and an
inline `AiSetup` reads it whenever an AI is set up.
Set up later is a 24-hour per-browser snooze,
`vibe64.aiOnboarding.snoozedUntil:<actorKey>`; there is no server state or state
upgrade. The mounted host sets `aiOnboardingAvailable`; the local account
menu's **Redo onboarding** appears only then. AI Accounts, being the same
screen, shows the onboarding cards while nothing is set up by the host's rule
(`aiIsSetUp`): Claude and Codex sign-ins and curated
keys count only while connected; an added OpenCode connection, including the
free GLM-4.7 Flash option, counts while connected. The local Account settings
dialog closes on a request and names its account button as `returnFocus`, where
the host returns focus when the flow closes; while AI Accounts is busy it sets
`aiOnboardingBlocked`, and requests are refused rather than stacked over it. Regular Z.AI stays
reachable through Advanced → Add a connection → OpenCode as well. Success requires the chosen
provider connected and the owner's Senior usable on it, or recommended onto it. The Colleague
model bridge, which the host shell context provides and the mounted Colleague
registers with, reads and switches
Colleague's selection through the existing model selection; the exported
`AiOnboardingNudge` in the Colleague panel and Colleague's no-usable-model
warning dispatch the same request while setup is needed, as does the exported
`AiOnboardingSetUpPill` that account menus place in the top bar. On success the
bridge's `sayHello` sends one ordinary Colleague message and settles on its
reply, the failed turn's or conversation's error, or 15 seconds; the success
check appears only after a reply (or when the person continues anyway), a reply
that comes once Done, another choice or a retry has replaced its attempt is
dropped, and a
failure offers Retry and Check connection. **Start building** asks the bridge
to `reveal` Colleague with its composer focused. At the end of first-time setup (not a redo,
not inline, not in Learn) the success screen, and the phone dock, also offers
**Take a 5-minute tour** where the host injects a Learning controller (whose
`openOrientation` is required); it asks that controller to start the course's orientation
lesson and closes the flow with reason `tour`. Accounts names no lesson. Embedded,
`NativeProviderConnections` shows only the key form under the flow's own step
title, and `ProviderAccountsSetup` shows nothing before the first attempt; when
the sign-in tool cannot run it shows a warning with Try again, Choose another
AI and Details, and disables the sign-in button. Redo never removes a
connection and changes routing only through `ModelRoutingForm`: with a Senior
model in use, a plain "Use [provider] / Keep [current] for building" choice
calls its exposed `applySuggested`, which saves every suggestion for that
connection through the normal save; with none in use it applies the
suggestions without asking. Its `plain` mode names roles and models by their
display names. A card with configured connections (`aiOnboardingRows` matches the
manager's rows to the card by native, curated and OpenCode ids) offers
**Manage**: `AiSetup` creates one `useAiConnectionManager` (route following
off), provides it, and opens `studio/AiProviderManage.vue` with that card's
rows, each an `AiConnectionRow` (sign-in or key change, Z.AI or Zen model
access, Remove). The dialogs behind those actions are the moved
`studio/AiConnectionDialogs.vue`, shared with AI Accounts; its key editor's
form is `studio/AiProviderKeyForm.vue`. The manager composes one part per
concern (provider picker, native sign-in setup, configured rows, key editor,
model access with the Zen check, removal) and returns them as one object. A card whose rows
exist but no longer work shows Reconnect, which opens its connect step; cards
with connections lead a configured setup. Once anything is configured, the collapsed
`studio/AiSetupAdvanced.vue` under the cards holds only plumbing: Add a
connection, Refresh, Other connections (rows no card or free
option matches, such as OpenCode Zen, with their model access) and every row
by orchestrator; those other rows also count in the Connected strip. Who may
use a connection is left to the host: `AiSetup` takes `owner-notice` and
`change-where` props (generic local defaults) and a `connection-access` slot
(`{ connection, card, place }`, place `badge`, `card` below a connected card's
name, `row` or `success`) that the onboarding shell and host forward; Manage,
Advanced and each row pass it on. Manager rows carry the neutral `ownerOnly` and
`modelProviderId` for it. Codex's own sign-in is `ownerOnly` unless the editor recorded,
when the person signed in, that it is an OpenAI API key
(`editor-private/auth/codex/sign-in.json`, `codexAuthState.js`); Codex's
`auth.json`, which a session's AI can write, never decides it.

Main AI is the card whose provider matches the owner setup's effective Senior;
`aiOnboardingMainAi` labels it "DeepSeek, via Claude Code" when the Senior's
tool is not one of the card's native tools. The crown stays the static mark of
Claude's card. `connectedEngine` finds the tool a card's provider is actually
connected through (the card's own tool first, then Claude Code, Codex,
OpenCode); verification, Use as main AI (a `preferProvider` preview for that
provider and tool, saving Senior, Junior, Router and Quick helper) and
Colleague's switch use it. Colleague's switch passes the exact owner Colleague
selection to the bridge's `select(assistantSelection)`. The DeepSeek card
connects through Claude Code.

`AiTeamSetupCard` appears in the overview for the owner when the host reports a
team, the owner Senior is a connected Claude subscription model and the team
setup has no configured role; Not now snoozes it per viewer for seven days in
browser storage, and a `focus="team"` opening (the project list's Set up team AI
via the account dialog's `section: "team"`) shows it regardless, or opens Models
on Team members when there is no card to offer. Add a DeepSeek key runs the
DeepSeek connect step inside Claude Code and, once DeepSeek works there,
`fillTeamSetup` previews the team setup with `preferProvider` DeepSeek in Claude
Code and saves its absent roles; the card then reads Team AI is ready with a
one-line summary and Review team models. The overview's Models summary lists
Senior, Junior and, with a team, Team members' Colleague, with Review models.

`AiPersonalUse` (exported with `personalUsePlan`) is the single explanation of a
personal-use plan. It maps `anthropic`, `openai` and `zai-coding-plan` to the
plan and the provider whose terms make it personal, and renders an amber
lock-icon **Personal use** chip (`chip`, or `badge` without a link inside list
options), a `note` sentence, or a bare `link`; each link opens the same
explanation dialog. Models marks available `ownerOnly` choices with the badge
and shows one note per personal provider the owner draft routes to. The provider key editor and the GLM Coding Plan
form use it too; hosts reuse it in the `connection-access` slot.

OpenCode connections retain the existing versioned file, `ai-connections/connections.json`
in the editor's private state (`<systemRoot>/editor-private`, Core's `privateStores.js`),
which no session, agent or Preview reads; so is each curated provider's key,
`ai-connections/<engine>/<provider>/connection.json` there
(`codexProviderPaths(...).connectionPath`). Editors before 1 Dec 2026 kept both
below the state root itself, and `20261201-private-secret-stores` moves them in by rename
(`formerConnectionPath` is read only by the historical upgrades). Native Codex
and Claude login keep using the existing host account context; curated provider
homes, with what each engine reads (Codex's `config.toml`) and their sign-in
status, stay under `<systemRoot>/ai-connections/<engine>/<provider>`, where the
engines run. Moving the implementation does not
copy keys, change file formats or merge separate installations' account stores.
The nested development editor preserves native credential context while keeping
its own runtime state.

The connection store supplies no account-free model. OpenCode Zen's free Big
Pickle is never offered: the catalogue omits it even under a Zen key, a keyed
Zen connection recommends `claude-haiku-4-5`, and its model check skips it.
Without a connected AI, Colleague, sessions and background helpers (prompt
hints, titles, Router) find no available routing and report setup instead of
falling back. The numbered upgrade `20261022-free-model-retirement` unsets
routing roles that named Big Pickle (`freeModelRetirementUpgrade.js`) and keeps
a Colleague chat bound to it as a previous conversation
(`vibe64-colleague/src/server/freeModelUpgrade.js`); the historical routing V2
upgrade restates the original included row for its frozen interpretation.
Managed OpenCode Helper turns retain native tool definitions while the
trusted session registry and execution plugin deny tool execution in restricted
non-project workloads. Routing admits any available connected model for Router,
Explain & check and Quick helper as well as Senior, Junior, Colleague and Fix it
with AI. Catalogue availability,
account access and the actual execution profile remain authoritative; accepting a
routing assignment does not grant a Helper coding access.
New OpenCode keys are checked against the complete trusted provider
catalogue and verified before replacing a working connection. The browser cannot
supply a network route, verification model or access policy. Only redacted
metadata is returned. Existing model-access restrictions,
Zen checks and runtime invalidation apply equally in both editions. All account
management routes use the host's management policy before reading or changing
connection state; request bodies cannot supply the acting user.

Codex provider setup offers OpenAI, DeepSeek and GLM. OpenAI keeps its existing
ChatGPT device login and OpenAI API-key flow; AI Accounts labels that provider
**OpenAI** (row, picker and **Codex - OpenAI**), while the Models catalogue and
refusals name the sign-in itself **Codex (OpenAI)**. The curated catalogue owns the
DeepSeek API route and Z.AI's dedicated Coding Plan Responses route
(`https://api.z.ai/api/v1`). The distinct `zai` pay-as-you-go option attempts
that same Responses endpoint and `https://api.z.ai/api/anthropic/v1/messages`
with its own key. Z.AI documents these compatibility endpoints for Coding Plan;
ordinary API account access and billing remain unverified pending a suitable
live key. Setup states that limitation. The regular `/api/paas/v4/responses`
route previously returned 404 and is not used as an inferred compatibility
endpoint. API and Coding Plan credentials, connection identities and routing
selections remain separate even though both use the `glm-5.3` model ID.
Helpers and helper threads therefore take their provider home from the
connection their selection names, never from the model ID, so a helper on the
pay-as-you-go `zai` connection uses that connection's own key.
The existing GLM history handling applies to both routes. OpenCode keeps its
regular Chat Completions integration.
JSKIT supplies native protocol endpoints, model capabilities, Codex catalogue/
thread configuration and Claude's provider environment. The shared Codex
configuration facility interprets live catalogue responses and reasoning options,
projects native model labels, and formats configured-only catalogue rows without
performing discovery. This subsystem retains offered choices, product labels,
recommended effort, account policy, credential storage and verification before
replacement. Its curated filtering and preferred defaults use the original native
row identity/default fields; native metadata alone never grants connection access.
For a fixed provider the browser submits only a provider id and key. Connections
use the provider's name automatically, and the browser cannot set its endpoint.
The existing host Codex-management policy authorizes reads and mutations, and
lists never return keys.

The `custom` provider is the one exception: a model server the owner already runs
or reaches (`docs/local-llm.md`). It is for advanced users: no provider list
shows it until it is set up for that tool. Each tool's provider picker (Codex's
and Claude Code's, OpenCode's, and the exported provider select) ends in a
collapsed Advanced (`CustomEndpointAdvanced`), closed by default, that names the
API the tool needs (Responses with a `/v1` base URL, Messages without `/v1`,
Chat Completions with `/v1`), says Ollama serves all three, warns against
exposing a server without a key or a private tunnel and opens the form; Add a
connection still offers an orchestrator whose only open choice is its custom
endpoint. Codex, Claude Code and,
for this provider alone, OpenCode each save their own `{ baseUrl, model,
contextWindow, apiKey }` under `ai-connections/<engine>/custom`. The server
accepts only an `http(s)` base URL without credentials, query or fragment, a model
name and a context of at least 32,768 tokens; the key is optional and an empty
field keeps a saved one. Before the check, the save resolves the address's name
and refuses (`vibe64_custom_endpoint_url_refused`) one where clouds answer their
metadata (169.254.0.0/16, fe80::/10, `fd00:ec2::254`, NAT64's form of the IPv4
range, and IPv4-mapped forms); loopback and private addresses stay allowed, for
Ollama on this computer or its network. The check, Ollama's context read and
Health's probe all go through `createOutboundFetch`'s `notMetadata` policy
(`vibe64-core/src/server/outboundFetch.js`), which connects only to the address it
checked and follows no redirect. JSKIT's `checkCustomEndpoint` then sends one
request on that engine's own API (Responses, Messages or Chat Completions) for up
to 2 minutes and, when the server is Ollama, refuses a loaded context below the
entered one; each refusal keeps the check's own fix-it wording. Lists return the
endpoint without the key. The connection is owner-only Personal use, ranks below
cloud AI in recommendations, and is never installed, started or polled by
Vibe64: Codex reaches it through the history adapter's `custom~<base64url>`
route, Claude Code through its provider environment with a placeholder token,
and OpenCode through an inline `@ai-sdk/openai-compatible` provider. Studio
Health adds an optional **Custom endpoint · <engine>** row per saved endpoint
from one model-list read (`probeCustomEndpoint`), never sent to a saved address
the save would now refuse (it reads as not answering); a stopped server warns and
never blocks, even with runtime packs. Saved endpoints Health cannot read (a
damaged or unreadable file) warn in one optional **Custom endpoints** row, and
every other row still shows.

The connection store delegates Codex's private `config.toml` serialization and
Responses key probe to JSKIT's existing Codex configuration owner, and its
Messages key probe to JSKIT's Claude process/account owner. These operations
retain the original single bounded request, native response validation and
sanitized failure wording. Vibe64 still authorizes the curated provider/key,
checks only the selected orchestrator, serializes changes by that exact pair,
and publishes that pair's connection generation. Codex and Claude records live
under `ai-connections/<engine>/<provider>`; OpenCode retains its original store.
Every runtime lookup names its intended orchestrator. Regular GLM API and Coding
Plan remain separate providers; existing model and billing/access policies stay
with their exact routes. Subscription credentials and native history retain the
host's original HOME, including existing Claude API history; new saved records
do not copy keys or claim a historical native binding has been restored.

Codex provider mutation uses the existing native owner to enumerate trusted
loaded thread/provider identities, pause selected goals, stop selected turns,
unsubscribe selected observers and prove those threads are not loaded before
publishing. Filtered observation journals and context generations preserve other
threads' work, queues and shared server. Unknown inventories or retained native
subscribers block publication with explicit retry guidance. Genuine account,
socket and execution changes retain the original whole-runtime lifecycle.
Intentional account changes do not bypass the native account identity guard.

Removing a Codex connection, once its runtimes are confirmed stopped, also
deletes what JSKIT's `codexHomeDisposablePaths(codexHome, { retired: true })`
lists in that provider home: the diagnostic log database with its `-wal` and
`-shm` files, `.tmp`, `cache` and `tmp`. Nothing launches from that home until
it is reconnected. Auth, the catalogue, sessions and the state databases that
retained conversations read stay. The `20261029-codex-unused-caches` upgrade
(owner `codexCacheUpgrade.js`, supplied by `bin/upgrade-state.js`) removes what
earlier releases left: the plugin and app caches JSKIT lists in the managed
`~/.codex` and every curated provider home, and the same runtime-only data in a
provider home without `connection.json` (that upgrade reads the key file where
editors then kept it, beside the home). It reaches each home only through real
directories, warns about and skips a linked one, never reads a key, and keeps
no backup because nothing it removes is saved state.

The new explicit `20261009-independent-provider-credentials` upgrade is prepared
for later stopped-service execution. It appends after the existing assistant-
workflow boundary without inserting into or reordering the published ledger
prefix, including installations that have already applied that workflow. Its existing verified publisher owns private
before/after copies and exact retry. It clears all three providers from both
curated stores, the original OpenCode store and generated native credential
files, including isolated Codex helper config and exact managed OpenCode
`verify-<UUID>` auth files left when a key check crashes before its normal cleanup.
It preserves unrelated provider
configuration, native history/subscription credentials, project files and saved
routing. Removed routes remain unavailable until independently reconnected.
The historical routing helper freezes the original shared-store flag inventory
so older upgrades preserve original choices before this new reset. No request,
read or startup migrates or copies credentials.

The setup form uses the shared Accounts command feedback, clears unsaved keys
when changing providers, and keeps an in-flight save open. The shared AI Accounts list composes this form in both editions. DeepSeek is a
workspace-use API connection; the GLM plan is owner-only. Provider definitions
follow the official [DeepSeek Codex guide](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/)
and [Z.AI Codex guide](https://docs.z.ai/devpack/tool/codex).
The native fixture verifies Vibe64's routing and lifecycle against a local
Responses server; it does not establish live provider availability or quota.

The owner can connect a Claude subscription through the existing Accounts flow.
The unmodified CLI runs `claude auth login --claudeai`. Its browser-opener
invocation writes an atomic private JSON handoff, giving the UI a Continue to
Claude button without parsing terminal prose. The handoff uses the pinned CLI's
hosted manual-code callback, so a browser on another machine never needs to
reach the server through localhost. The user pastes the browser's
authorization code into the guided form, which forwards it to the owned login
terminal. Claude performs the exchange and stores its own credentials. Realtime
completion rereads `claude auth status --json`; a failed login offers Try again,
and the native terminal remains available for recovery. Vibe64 neither reads
OAuth tokens nor implements a replacement OAuth client. Login and logout stop
no Claude process and wait on no turn: Claude Code reads its credentials for
every request, so a running turn continues on the newly connected account, and
after a logout its next request ends at once as signed out. The change only drops
the account's cached model and usage reads (`prepareClaudeAuthChange` in
`vibe64-accounts/src/server/accountAccess.js`); each conversation applies the new
account at its next idle admission. The browser shows the logout's returned
account row at once (`showAccount` in `useVibe64Accounts.js`) and reloads the
other rows in the background. The project page holds one account status
(`src/pages/app/project/[slug].vue`): the account settings in its app bar show
it, and its sessions greet the person by its personal profile's name unless a
host names them itself (`VIBE64_WELCOME_NAME_KEY`), so a page load reads it once
and each account change once.
The CLI's signed-out JSON response is a normal disconnected state even though
its exit code is nonzero.
Account status reads share one native query and keep its public result until
the native `.credentials.json` metadata changes. The
accounts path (`managed-bin/claude`) and conversation hosts
(`operator-clis/bin/claude`) share that entry, which JSKIT keys by the account's
configuration root, credential home and Claude identity variables. Sign-in and
sign-out change the credentials file and invalidate the result immediately;
Claude Code's `.claude.json` rewrites, during turns and after each status run,
do not. A timed-out read backs off for 30 seconds; other failures are not
cached. The wrapper
does not read those files' contents. On macOS, where credentials can live in the
keychain, only concurrent reads are shared.
JSKIT owns this native status interpretation and cache. Vibe64 supplies the
managed command, credential context and capture policy; the common conversation
runtime uses the same reader through its supplied execution facility.
The cache is keyed by the exact command, environment and credential context, so
Vibe64 has one Claude status reader: the terminals service's, with the inputs
Claude conversations run with. Accounts, assistant readiness and a conversation's
account identity all read through it, so one account costs one status read per
cache period. Accounts still reports a credential context the host refused
without running Claude Code.
Model and allowance reads reuse a running process owned by the current account.
When no such process exists, a temporary query publishes cached results only
after verified process exit. Failed cleanup stays owned for retry
before another query or authentication change; a failed query whose process
stopped does not block switching accounts.
Starting sign-in again returns the existing matching login session before
requesting another managed execution. A closing login reports that it is still
finishing, so retries cannot wait for a resource scope that was never launched.
A finished login session stays readable so the browser can show how it ended.
When a later sign-in of the same account finishes, or that account signs out,
the earlier finished login terminals are closed and their session records,
cancellation marks, Codex completion marks and Claude browser files are
forgotten; GitHub logins are matched per user. Cancelling a login also releases
its cancellation and Codex completion marks.

The Accounts surface reports required providers, guides supported sign-in, and
keeps credentials in host-owned storage. The session picker names Codex and
Claude explicitly, with their model in the description. Connected choices have
no recommendation badge; the preferred choice still controls initial selection.
Native Codex availability comes from the Accounts service's sign-in state,
including disconnection and required reconnection. Overall AI readiness accepts
any connected assistant, including included OpenCode or Claude; missing Codex
authentication does not fail readiness. Studio Health consumes this aggregate
AI status and the project's required repository connections rather than forcing
a Codex/GitHub pair for every project. With no connected AI, the
session picker directs the user to account setup before creating a session.
The global `vibe64.studio-health.read` action resolves the current actor without
requiring project access. HTTP and automation share that context; input cannot
supply a user or project. The health service receives the trusted actor for
account-readiness policy.
Studio health performs read-only checks
of workspace access, account readiness, command-line tools, Genesis, and the
managed browser runtime. Failures identify the concrete host capability that is
missing without attempting project-specific repairs.
The needed **AI commands** row is the one that writes: every command an AI
session runs starts through a helper Vibe64 writes for the session below the
attachment root (`VIBE64_CODEX_ATTACHMENTS_ROOT`; the PreToolUse hook makes
each command `"$VIBE64_WRAPPER"` and the command), so the row writes its own
helper there and starts
it as the app (sessions may write in that root, so each check makes a fresh
0700 folder, `codex-git-command/health-check-XXXXXX/`, creates
`vibe64-command-check` in it exclusively and never through a link, sets its
mode on the open file and removes the folder after; it never writes, changes
or starts a name a session could have chosen), through the same command path as the other rows, as a session's
shell starts its helper. A failure shows the exit and the shell's last line and,
when `/proc/self/mountinfo` puts the root on a `noexec` mount, names that mount:
on a host whose homes are mounted noexec, a root below the daemon's home failed
every AI command with exit 126 (18 Nov 2026).
The managed launcher relies on cgroup v2 CPU accounting and does not assign the
deprecated `CPUAccounting` property. Launcher deprecation output must not precede
version output and make installed runtimes appear unavailable.
The browser check validates the pinned Chromium installation and launches its
headless shell within the bounded health job, rather than starting desktop
browser services. Execution failure reasons take precedence over incidental
browser log messages in the short Health summary. Without runtime packs, Health
checks the person's own tools: a plain non-zero exit shows the tool's own output
rather than the command line, and the browser checks are named for the installed
Playwright instead of pinned versions.

Each Claude Code, Codex or opencode process resolves its program when it starts,
so a program installed after Vibe64 started is used after **Check again** without
a restart. AI Accounts reads the status's `missingTools` list to mark a missing
orchestrator in Add connection and to show the install warning before the
OpenCode provider catalog would try to start a missing program; the setup
cards read it too and say "Needs [program] on this computer" before a choice.
`operatorCliInstall` picks each official install line by the server's
`process.platform` (the CLI runs there): the shell installers on macOS and
Linux, PowerShell installers for Claude Code and Codex on Windows and
`npm install -g opencode-ai` for opencode, which has no PowerShell installer.

Account sign-in completion arrives through actor-scoped realtime refresh hints
when available. The hint contains only the session identity and status version;
the browser rereads the protected auth-session endpoint for output and account
state. A cancelled sign-in publishes one last hint with status `cancelled`
(`cancelAuthSession` in `authSessionViews.js`), and every other view following
that session forgets it at once without reading it again. A bounded fallback check remains available for missed events, but
repeated failures back off instead of keeping the browser in a tight retry
loop.

Account sign-in and sign-out are account-wide operations and do not require a
selected project. The login terminal uses the same workspace scope as its HTTP
routes, including code submission and terminal recovery, while preserving the
signed-in user's account access checks. Connected Codex status includes the ChatGPT email from the
selected account's local identity token when available, without exposing tokens,
starting a runtime, or changing the authentication generation. Missing identity
metadata and API-key connections remain usable without an email. The connection
surface shows a Disconnect action for connected accounts and sign-in choices for
disconnected accounts. The setup title, connection status and Refresh action
share one wrapping header row, with an optional Close control at the top right.
Codex device sign-in uses a single-column Prepare / Connect flow. The code
and adjacent Copy action share a responsive surface; Continue to ChatGPT is
the primary authorization action. Each step keeps its reference screenshot
behind an optional help disclosure. Copy feedback is announced in place,
code preparation reserves a skeleton region. The authorization step omits a
repeated introduction and routine waiting message once its code is ready.
The settings link and continue action share a wrapping row. Previous step and
Cancel login sit beside the overall sign-in status, and the terminal uses its
existing surface-class seam for a distinct themed background. Active sign-in replaces disconnected warning chrome
with a neutral status; the existing session polling, authorization URL, API-key
choice and terminal recovery continue to own authentication.
When Codex authentication changes, Vibe64 retires idle active and
detached owned Codex runtimes before accepting the new account state. It reports
success only after process exit is verified; a runtime that cannot be proven
stopped leaves the account transition visibly unsuccessful rather than allowing
an old credential-bearing process to survive silently. The change never stops or
waits for a running turn: JSKIT's owner pauses that runtime's active goals, keeps
it only for the running turn and stops it through the same verified stop when the
turn completes. Each sign-in's `loginId` is part of the Codex runtime directory
and provider identity (`currentCodexLoginGeneration`, read from the marker below
and cached by its file identity), so a session's next message starts a runtime on
the current account beside the finishing one, and a session saved on the previous
sign-in moves to the new directory. Once the previous runtime stopped, the
terminals service's `continueGoalAfterAccountChange` marks a goal the change
paused as stopped by its account and continues it through the goal's resume;
without a Codex sign-in the goal stays paused, waiting for an account its person
can use, and the next AI account set continues it (serviceGoalAccountWait.js). Recording the session's runtime for the new
sign-in reports the directory it recorded before (`supersededRuntimeDir` from
`writeCodexAppServerIdentityMetadata`), and JSKIT removes that directory once its
runtime has verifiably stopped. A running Codex process keeps its own sign-in in
memory and never writes it back over a newer `auth.json`: Codex 0.163 re-reads
the file before refreshing and skips the refresh when the account changed or
signed out (verified against a local mock token endpoint).
The existing `<systemRoot>/auth/codex/status.json` marker owns a random local
`loginId`, written atomically after native authentication succeeds. Each
successful Vibe64 sign-in replaces it; status reads, token refreshes, runtime
retirement retries and server restarts preserve it. Failed or cancelled sign-in
attempts do not replace an existing identity. Logout removes the marker, and so
does a live read where Codex itself answers that it is signed out. A read that
gets no answer from Codex (it is missing, did not start, or timed out, an
`error` row) changes nothing: the marker, its `loginId`, every Codex runtime and
any pending transition stay as they were (`rememberCodexStatus` in
`codexAccountStatus.js`); only the read that completes a sign-in still retires
the earlier sign-in's runtimes whatever it finds.
Ordinary status reads use the marker, except the server's first read while the
marker is missing: it asks Codex itself (`accountStatusReads.js`,
`codexAccountStatus.js`), so a Codex already signed in outside Vibe64 shows as
signed in on a fresh Vibe64 and gets its marker without a manual refresh.
Existing connected markers without an ID are repaired once by the stopped-service
`20260923-codex-login-id` state upgrade, never by an account read. Invalid existing
IDs block the upgrade instead of being replaced silently. This ID is local
bookkeeping, never an OpenAI account/workspace ID, and is neither written
to native `auth.json` nor supplied to OpenAI authentication requests.
The upgrade command, ledger, backup and authoring contract are documented in
`docs/state-upgrades.md` and the runtime-release Program.
If isolated temporary runtime removal finishes before thread deletion, cleanup
reconciles the removed runtime's ownership records without reconnecting to its
old account. The same reconciliation works on a later status retry in the
running server. When the shared process has a verified exit and retained exit
proof, a helper already durably marked `cleanup_required` can be detached from
its stopped client without blocking the account transition. Its history and
ownership record remain for the next connection's ordinary cleanup retry; this
does not claim deletion or resume the old account's work. An unverified exit or
failure to persist that cleanup state still fails the transition. A successful
sign-in status refresh clears the earlier login error in the browser.

An ordinary account read automatically retries a persisted `reconnecting`
transition through the same live status and runtime-retirement path, including
after a server restart. Concurrent status readers share that recovery, while
sign-in completion waits for an existing read before checking the new
credentials. Failed retirement leaves the transition pending for a later read;
settled account reads remain local. Recovery happens when account status is
requested, without adding a background timer. A confirmed `reconnect_required`
state still requires a new sign-in.

Accounts reads each account row on its own. A provider whose status read throws
becomes its own row with status `error`, the failure's code and message and its
usual `required` flag, and the read logs `vibe64.accounts.status_failed` at warn;
every other account still reports, and the read itself succeeds. Claude's row
follows the same rule for a status read that returns no answer instead of
throwing (`readClaudeStatus` in `accountStatusReads.js`): a read that timed out,
was refused, printed unreadable output or had its credential context refused is
an `error` row with code `vibe64_account_status_failed`, and one whose Claude
Code did not start is the `unavailable` program row; both log
`vibe64.accounts.status_failed`. Only Claude Code's own signed-out answer is
`not_connected`. When a Codex
read fails while a `reconnecting` transition is pending, the row keeps that
local state and carries the failure's code and message, so the configured Codex
connection stays visible until a later read finishes recovery.

The assistant-capability service can read the complete provider registry from
the pinned OpenCode runtime without a project or configured provider
credentials. It starts a temporary OpenCode service, gives only native Zen's
non-secret `public` identity so paid definitions are not hidden, reads the
native provider and agent APIs, proves that service stopped, and removes its
private state. Provider data is allowlist-sanitized before caching: consumers
receive exact provider ids, native defaults, safe model capabilities and limits,
definition revisions, and whether Vibe64's one-key connection flow is
compatible, but never raw environment names, credentials, request options,
headers, costs, or upstream connection state. Malformed and empty registries
fail instead of becoming an authoritative empty catalogue.

For OpenCode Zen, Vibe64 also reads Zen's official public `/v1/models` endpoint
and reconciles those current ids with the pinned runtime's complete sanitized
metadata. A newly advertised id missing from that runtime receives only a safe
id-and-label fallback until OpenCode supplies its metadata; an actual key check
still decides whether it works. The bounded request sends no provider
credential, and neither catalogue operation reads a saved owner key. JSKIT's
read tries again after 250 ms and 750 ms when Zen's answer may change, within
10 s. When Zen's list still cannot be read, the catalogue is kept without it
rather than failed: every other provider stays on offer, Zen's models are shown
unavailable rather than stale, the Zen provider's message says its list could
not be read and to try again in a minute, a Zen model's connection check is
refused with that reason as a retryable 503, and Zen's list alone is read again
by the first full-catalogue read a minute later, without starting the temporary
service again. Any other failure of that read still fails the catalogue.
A host's release check (1 Dec 2026) could not connect DeepSeek while
Zen's list went unread once. This live Zen result shares the existing
short-lived catalogue cache; it is loaded only by explicit full-catalogue
operations, never by opening or creating a session or sending its first
message. A connected-only
capability read (model routing and session setup) with no connected OpenCode
connection returns the configured answer and never starts the temporary
service.

The host may contribute redacted connection metadata that identifies the
preferred new-session provider, and restricts a connection to
one recommended model or a finite enabled-model allowlist. The sanitized
catalogue retains other live model records with a locked status and
host-supplied explanation, while selection resolution and the session selector
expose only available models. A
generic owner-authenticated model-access operation delegates a warned unlock or
relock to the host; a host may reserve more involved account-management actions
for its own management surface. The public Accounts service owns the provider policy and protected connection
store. Runtime admission checks that policy again, so a durable selection cannot
bypass a later restriction. Changing model access therefore only publishes the
change: running OpenCode answers, runtimes and native terminals continue, and
the new policy applies when the next message is admitted. Credential changes
(create, replace, remove) also stop no OpenCode work; they reach the running
server as described below.

Zen's rotating model roster never makes its saved connection stale. Provider
revision checks still protect connection setup and other provider definitions,
while current Zen ids independently control which models are presented. A keyed
Zen connection's recommended model therefore remains connected and available
when other models rotate or a prior session selection is no longer enabled.

The Zen model check (`aiConnectionStore.js`) runs as one background job per
store, registered only once its start is saved: a start that cannot be saved
never runs and blocks nothing. The job ends in memory even when its end cannot
be saved, so the stored check reads as interrupted and the next check starts.
Cancel stops a running check, or marks a stored check that never ended
cancelled; a check that already ended (complete, failed or cancelled) keeps
its outcome.

The short-lived private-credential-free catalogue snapshot is independent of
credential-bearing assistant runtimes. Replacing or removing a connection
reaches those runtimes but does not discard an unexpired catalogue and force an
otherwise redundant cold discovery.

A host may ask Vibe64 to verify one exact OpenCode provider, model, and API key.
Vibe64 first checks that provider and model against the same current catalogue,
including Zen's live model ids for the native Zen provider, then runs one
finite, tool-free request with a tiny output allowance
in isolated temporary credential storage. Provider rejection is distinct from
a stale catalogue or unavailable managed execution, error details do not expose
the submitted secret, and the temporary credential state is removed on every
outcome. No provider URL override is required: the pinned OpenCode runtime owns
its native provider destinations.

The retired native and OpenCode helper-setting endpoints are gone; nothing
recreates those preferences. Provider profiles
continue validating the resolved model's availability and supported thinking
controls; configuration changes do not rewrite already captured tasks.

Schema 4's Helper assignment (Quick helper since schema 5) replaced the retired
third chat role, preserving its exact model, thinking, explicit-choice provenance
and recommendation scores. It is a background assignment only. Quick helper and
Router execution respects each saved
thinking preference, including provider default; a task cannot silently force Low.
The restricted execution profile is `helper` across all three providers.
`assistantHelperUpgrade.js` owns the schema-4 conversion through the existing
verified publication engine and session inventory, including archived metadata,
helper ownership and pending cleanup references. New chat preferences use Junior;
already accepted work keeps its recorded destination and receipts.

The configuration view loads independent orchestrator catalogues concurrently,
then checks model-specific access in bounded batches. Catalogue assembly still
verifies pagination progress and a single revision. The client reuses the same
actor/project's configuration for 30 seconds when reopening the dialog;
connection changes invalidate it and saves reload it. An AI account set
(`aiAccountWasSet` in
[accountRealtimeEvents.js](../../../packages/vibe64-accounts/src/server/accountRealtimeEvents.js):
a sign-in or account connected now, an API key saved, an OpenCode provider
connected; never GitHub, a sign-out or a removal) also tells the terminals
service to continue the Main chat goals an AI account stopped
(`vibe64.accounts.goals-after-account-set` in
[accountsSetup.js](../../../packages/vibe64-accounts/src/server/accountsSetup.js),
which calls `continueGoalsAfterAccountSet`; a chat's request is never continued
by it; [direct chat](../conversation/direct-chat.md#interrupted-turn-resumption)),
without waiting for them. Dispatch always resolves
current access and catalogue compatibility independently. Missing roles and denied
access fail before native catalogue discovery;
eligible destinations still require the current catalogue before dispatch.
Senior and Junior
must run in the same tool.

OpenCode keeps each working directory's provider credentials in memory until that
directory reloads. Credential mutation validates the selected provider first and
returns once the private store is published; it stops, kills and waits for no
turn, retained conversation or shared server. Only a running OpenCode native
terminal refuses the change before the write, with close/retry guidance, because
a terminal's turns cannot be seen. After publication the OpenCode session
provider gives JSKIT's shared runtime the host's saved connections
(`opencodeSessionAgentProvider.js` invalidation preparation `connections`, read by
`configuredConnections()` in `opencodeServerProcess.js`). JSKIT sets or removes
each changed key on the running server, reloads every idle directory at once and
each busy directory when its turn ends, and starts new work in a directory only
after that reload; a reply already in flight finishes on its earlier key. A turn
whose provider was removed fails with a reconnect notice that links to AI
Accounts, never a hang. The default store remains usable independently; its
optional private publication facility is supplied only by the server
composition, never browser or action input.

Claude credential mutation uses the existing manager's terminal opening fence before
its reconnect marker and private-key publication. Pending PTY openings drain first;
selected bindings and live PTYs without a confirmed provider binding refuse before
marker, runtime invalidation or key writes. Known other-provider PTYs stay running.
The server-private prepare/publication continuations place the existing marker and
write operations within that same fence; no HTTP/action input supplies them.

Both fences read native terminals from the terminal store rather than from the
manager's binding record. Only a terminal that is still running or closing
counts; a binding whose terminal exited or was closed elsewhere is forgotten.
The refusal names the sessions that still hold a terminal. An operation the
manager sends to every provider waits for all of them, and a provider that
throws becomes its own failed result naming that provider, so the other
providers' outcomes are still reported.

A Claude account change (sign-in, sign-out or Remove AI) leaves features that
run their own conversations, such as Colleague, alone: their hosts allow an
account change, so each conversation rebinds at its next message. A refused
Claude account change carries the first failure as its `error`, with every
failure still listed in `failed`, so the person sees why instead of a generic
failure.

Every account and AI connection change leaves one operational log line from
component `vibe64-accounts`: starting, finishing and cancelling a sign-in,
sign-out, saving and removing a Codex provider key, and saving, removing and
changing model access of an OpenCode connection. A completed change logs
`vibe64.accounts.change_completed` at info; a refused or failed one logs
`vibe64.accounts.change_failed` at warn with its code, error and any per-provider
or per-session failures. Each line names the operation, the acting user, the
account or provider and the duration; it never carries a credential.
