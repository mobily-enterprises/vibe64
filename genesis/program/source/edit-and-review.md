# Source editing and change review

People can inspect and make focused source changes, see every file that differs
from saved project work, and inspect one exact file change at a time.

## Sources

- `packages/vibe64-runtime/src/server/projectBackups.js`

- `src/components/studio/vibe64-session/Vibe64SessionFiles.vue`
- `src/components/studio/files/Vibe64FileArea.vue`
- `src/components/studio/files/Vibe64FileAreaToolbar.vue`
- `src/components/studio/files/Vibe64FileAreaListing.vue`
- `src/composables/useVibe64FileAreaBrowser.js`
- `src/composables/useVibe64FileAreaCommands.js`
- `src/composables/useVibe64FileAreaFocus.js`
- `src/composables/useVibe64FileAreaUploads.js`
- `src/lib/vibe64FileAreaRequest.js`
- `src/lib/vibe64FileLinks.js`
- `src/composables/useVibe64FileLinks.js`
- `packages/vibe64-source-editor/src/server/fileAreaLinks.js`
- `tests/server/fileAreaLinks.unit.test.js`
- `tests/client/vibe64FileLinks.vitest.js`
- `src/components/studio/files/Vibe64FileUploadQueue.vue`
- `src/components/studio/files/Vibe64FileConflictDialog.vue`
- `src/components/studio/files/Vibe64FileTransferDialog.vue`
- `src/components/studio/files/Vibe64ImagePreview.vue`
- `src/components/studio/files/Vibe64ProjectFiles.vue`
- `src/pages/app/project/[slug]/dashboard/project-files/index.vue`
- `src/composables/useVibe64FileUploads.js`
- `src/lib/vibe64FileUpload.js`
- `src/lib/vibe64FileAreas.js`
- `src/lib/vibe64FileSize.js`
- `packages/vibe64-source-editor/src/shared/fileTypes.js`
- `tests/server/vibe64FileTransfers.unit.test.js`
- `tests/client/useVibe64FileUploads.vitest.js`
- `tests/client/vibe64FilesUi.vitest.js`
- `tests/client/vibe64ImagePreview.vitest.js`
- `src/components/studio/ArchivedVibe64SessionDetail.vue`


- `src/components/studio/IntegrationsPanel.vue`
- `src/composables/useIntegrationsPanelNavigation.js`
- `src/lib/integrationConfigurationEdits.js`
- `src/components/studio/GoogleAdsSearchPanel.vue`
- `packages/vibe64-source-editor/src/server/integrationSetupCommand.js`
- `packages/vibe64-source-editor/docs/application-google-ads.md`
- `src/composables/useVibe64Integrations.js`
- `src/lib/integrationProviderSetup.js`
- `src/pages/app/project/[slug]/dashboard/integrations/index.vue`
- Main: `packages/vibe64-source-editor/src/server/service.js`
- `packages/vibe64-source-editor/src/server/sourceFiles.js`
- `packages/vibe64-source-editor/src/server/filePolicy.js`
- `packages/vibe64-source-editor/src/server/fileAreas.js`
- `packages/vibe64-source-editor/src/server/fileAreaIncoming.js`
- `packages/vibe64-source-editor/src/server/fileAreaTransfer.js`
- `packages/vibe64-source-editor/src/server/integrations.js`
- `packages/vibe64-source-editor/src/server/explanations.js`
- `packages/vibe64-source-editor/src/server/fileIndex.js`
- `packages/vibe64-source-editor/src/server/searchIndex.js`
- `packages/vibe64-source-editor/src/server/searchIndexWorker.js`
- `tests/server/vibe64SourceFileIndex.unit.test.js`
- `tests/server/vibe64SourceSearchIndex.unit.test.js`
- `packages/vibe64-source-editor/src/server/starredFiles.js`
- `packages/vibe64-core/src/server/personalStars.js`
- `packages/vibe64-source-editor/src/server/registerRoutes.js`
- `packages/vibe64-source-editor/src/server/routeInputs.js`
- `packages/vibe64-source-editor/src/server/fileTransferRoutes.js`
- `packages/vibe64-source-editor/src/server/streamRoutes.js`
- `packages/vibe64-source-editor/src/server/sourceEditorActions.js`
- `packages/vibe64-source-editor/src/server/inputSchemas.js`
- `packages/vibe64-source-editor/src/server/integrationAssistantContracts.js`
- `packages/vibe64-source-editor/src/server/integrationConfigurationInput.js`
- `packages/vibe64-source-editor/src/server/integrationSetupInput.js`
- `tests/server/vibe64IntegrationActionTools.unit.test.js`
- `tests/server/vibe64IntegrationsService.unit.test.js`
- `tests/server/vibe64SourceEditorRoutes.unit.test.js`
- `src/composables/useVibe64StarredFiles.js`
- `src/components/studio/vibe64-session/Vibe64StarredMenu.vue`
- `src/components/studio/vibe64-session/Vibe64StarredFilesList.vue`
- `packages/vibe64-terminals/src/server/repositoryHistory.js`
- `packages/vibe64-terminals/src/server/gitRecords.js`
- `packages/vibe64-terminals/src/server/sessionWorkOperationCommand.js`
- `packages/vibe64-terminals/src/server/sessionWorkOperations.js`
- `packages/vibe64-terminals/src/server/sessionWorkSave.js`
- `packages/vibe64-terminals/src/server/sessionWorkInspection.js`
- `src/composables/useVibe64SourceEditor.js`
- `src/composables/useVibe64SourceEditorTree.js`
- `src/composables/useVibe64SourceEditorFile.js`
- `src/composables/useVibe64SourceEditorDiscovery.js`
- `src/composables/useVibe64SourceEditorExplanations.js`
- `src/lib/vibe64SourceEditorTree.js`
- `src/lib/vibe64SourceEditorExplanations.js`
- `src/lib/vibe64SourceEditorRequest.js`
- `src/composables/useVibe64SourceEditorFileSync.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue`
- `src/components/studio/vibe64-session/Vibe64SessionSourceEditor.vue`
- `src/components/studio/vibe64-session/Vibe64SourceEditorHeader.vue`
- `src/components/studio/vibe64-session/Vibe64SourceEditorFinder.vue`
- `src/components/studio/vibe64-session/Vibe64SourceEditorSidebar.vue`
- `src/components/studio/vibe64-session/Vibe64SourceEditorSideRail.vue`
- `src/components/studio/vibe64-session/Vibe64SourceNewFileDialog.vue`
- `src/components/studio/vibe64-session/Vibe64SourceMarkdown.vue`
- `src/composables/useVibe64SourceCodeMirror.js`
- `src/composables/useVibe64SourceFilePresentation.js`
- `src/composables/useVibe64SourceEditorDownloads.js`
- `src/composables/useVibe64SourceTreeExpansion.js`
- `src/composables/useVibe64SourceExplanationDock.js`
- `src/lib/vibe64SourceEditorLanguages.js`
- `src/lib/vibe64SourceFilePaths.js`
- `src/components/studio/vibe64-session/Vibe64SourceInterface.vue`
- `src/components/studio/vibe64-session/Vibe64SourceExplanationPanel.vue`
- `src/components/studio/vibe64-session/Vibe64SourceExplanationDocument.vue`
- `src/lib/vibe64SourceExplanationDisplay.js`
- `src/composables/useVibe64RepositoryWorkspace.js`
- `src/composables/useVibe64RepositoryHistory.js`
- `src/lib/vibe64RepositoryRequest.js`
- `src/composables/useVibe64AutopilotView.js`
- `src/composables/useVibe64SessionToolPane.js`
- `src/composables/useVibe64SessionRuntimeHost.js`
- `src/components/studio/repository/Vibe64RepositoryWorkspace.vue`
- `src/lib/vibe64RepositoryStatusText.js`
- `src/components/studio/repository/Vibe64RepositoryHistoryList.vue`
- `src/components/studio/repository/Vibe64RepositoryBranches.vue`
- `src/components/studio/repository/Vibe64BringInBranchDialog.vue`
- `src/components/studio/repository/Vibe64RepositoryVersionDialog.vue`
- `src/lib/vibe64RepositoryVersionLabels.js`
- `src/components/studio/repository/Vibe64RepositoryFileBrowser.vue`
- `src/components/studio/repository/Vibe64RepositoryDiff.vue`
- `src/components/SectionContainerShell.vue`
- `src/lib/vibe64RepositoryRealtime.js`
- `src/pages/app/project/[slug]/dashboard/changes/index.vue`
- `src/pages/app/project/[slug]/dashboard/repository/index.vue`

- `packages/vibe64-source-editor/src/server/sourceInterpretations.js`

## Public contract

The named `vibe64.source-editor.*` actions own ordinary source, file-area,
integration and explanation inputs. HTTP JSON handlers execute those actions;
downloads and multipart uploads retain transport framing while dispatching the
same domain operation. Every action resolves the current actor and project access
before calling the existing service. File-change publication follows successful
create/save/integration writes as the action's declared event, including for
non-HTTP callers. It reaches only the pages watching the file's project or its
session (their realtime rooms), never every connected client.
Unknown inputs fail canonical validation; integration setup cannot accept an
executable, environment or source root supplied by a caller. Existing service
revision, owner, path and session-admission checks still apply.

Live file observation and streamed explanation/follow-up responses retain their
transport-owned callbacks and lifetime. Explanations and follow-ups exist only as
these streams; there is no separate non-streaming create or follow-up action.
Each stream validates its body against the same selection and message schema an
action would (`inputSchemas.js`) and receives the authenticated actor, rejecting a
malformed request with an ordinary 400 response before streaming starts. Repository investigation and editing
belong to coding conversations. Colleague discovers two read controls here:
`integrations.read` projects the same authorized configuration read into slot IDs,
providers, display names, account modes, authentication methods and scope counts;
it omits settings, registrations, references, extensions and source details.
The summary reports the full count, considers at most 50 slots and flags omitted
long IDs or extra slots as incomplete. It cannot be used to replace configuration.
`integrations.providers.read` searches the installed UI provider catalogue by ID,
name and description, returning at most 20 names/descriptions and a next offset.
It still checks the selected session but requires neither valid configuration nor
Env preparation or external provider calls. These results describe configuration
and available choices, never connection or implementation readiness. The full
configuration HTTP read retains its existing behavior. Its Development metadata
also supplies the exact `baseHash` for configuration changes.

`integrations.save` owns the complete framework configuration schema and an
alternative `changes` contract for named integration/registration edits. Exactly
one must be supplied. The changes contract derives field types and indirect
credential constraints from the installed JSKIT schema, without create-time
defaults or application extensions. Omitted records/fields remain unchanged;
null removes, objects merge and arrays replace. The existing source-write lock
holds the fresh revision read, merge, provider/payment validation and file write.
Only installed providers can be edited through changes; unrelated custom-provider
records and extensions survive. Removing a registration still fails if the final
configuration references it. Successful actions publish the existing file-change
event, so a clean form refreshes and an unsaved form retains its draft and marks
the revision conflict. Colleague uses changes, not reconstruction from metadata;
its response contains only the new revision and bounded slots. It never resolves
Env credentials, runs setup or claims a saved configuration is connected or ready.
OAuth client registration is not yet exposed to Colleague.

Colleague also discovers the existing `integrations.setup` command action. Its
input lists the native operation names and structured chat-request/Ads selection
fields; the same application-command owner still checks operation-specific
requirements, current bindings, member/owner access and source admission. Native
parser results remain bounded and allowlisted. The Colleague response omits
authorization URLs, callbacks, protocol IDs and internal saved-request details,
preserves verified account labels/scopes/times and pending attempt identity, and
reports whether human consent is needed. A saved Configure request outcome does
not imply that the coding conversation resumed. Status can prepare development
Env through the existing owner; it reads current connection state without claiming
fresh provider verification. Connect, cancel and disconnect retain their existing
semantics and require the user's intended operation, with browser consent in
Integrations and a status check after cancellation or consent.

The package exports the shared integration setup input fields and bounded
assistant projections for hosts that select a staging release. A host can
restrict available operations while reusing the same public command semantics;
source/release selection, Staging Env and host permissions remain with that
host. Staging projections retain the actual release ID and environment,
require the reviewed release on subsequent calls, and preserve the human consent
handoff. Saved Configure requests and advertising operations remain development
controls. Staging configuration is read-only here; changes go through a coding
conversation and the requested Save/publication workflow.

Payment and Ads result records pass through their existing protocol parser rather
than a second shape/validation implementation. Complete review digests, account
identities, pending/drift state, manual/unknown readiness checks, pagination and
decimal-string amounts are retained. Tool instructions require approval of the
exact account/environment/review before publication, explicit real-spending
approval before Ads launch and the person's tracking/billing confirmations.
Source selection and payment environment are distinct. Uncertain provider writes
must be inspected before retry; disconnect does not stop advertising or revoke
provider-side permissions. Application extensions remain with the ordinary form
or coding agents. Named Development slot and registration changes share the
canonical save action.

Files presents Repo, Session Dropzone and Session as icon-labelled areas, separate from
folder navigation. The project Dashboard's Project files page presents Project
Dropzone and Project Backups the same way. Repo retains source editing, stars,
explanations and selected file sync. Drop Zone belongs to the selected session
and lives outside its Git source.

A link to a file in any chat transcript (Main, AI tasks, temporary chats,
Colleague, an archived session's) opens it in the area it is really in. The
shell context's document listener (`useVibe64FileLinks`, registered by
`Vibe64AssistantShellContext`, which every host renders inside its App, so it is
added before the App's in-app links) takes an anchor inside `.assistant-transcript` whose target names a file
(`fileLinkTarget`: an absolute path, a path relative to the session's source,
or a path below `$VIBE64_DROP_ZONE`, `$VIBE64_PROJECT_DROP_ZONE` or
`$VIBE64_PROJECT_BACKUPS`) and is not a page of the app, and asks the server
where it is: `GET …/sessions/:sessionId/files/locate` for the chat's own session
(`data-vibe64-links-session`, the Main and archived chats), else the session on
screen (`shownSessionId`, the rule Colleague's focus uses: the selected session
view, else the selected assistant layer, else `?session=`; Colleague, AI task and
temporary chats name none), or `GET …/project-files/locate` with none. `locateAreaLink` resolves the link and
each area root with realpath and answers the deepest area containing it among
those the caller may open (Session only for the owner; an archived session's
own areas are gone), with its path and whether it is a file, a folder or
missing; anything else is `vibe64_files_link_outside` (404), the same whether it
exists or not. It only names the area: the area then opens the item with its own
rules and follows no link. So a Repo folder linking to the Session Dropzone, or
the agent's spelling of a folder through a linked parent, opens in that area.
The answer becomes a Files address (`fileAreaLocation`): `…/dashboard/files` or
`…/dashboard/project-files` with `area`, `path`, `type` and an optional line.
The session pane opens it in `Vibe64SessionFiles` (Repo files through the source
editor's open request, Repo folders revealed open in its tree, other areas by
`Vibe64FileArea`'s `openRequest`), asks for the project side, and drops those
fields from the address; Project files does the same for its areas. A missing
file shows its folder with a message, and an unsaved edit is kept with a
message. **Copy AI path** copies the open folder's path, not only the area's. Project members may list, preview, download,
upload, create text files and folders, rename, edit text and delete files or
directory trees in every area except the read-only Session. Larger files placed
there by the assistant remain downloadable. Unsaved text stays in its area when
switching tabs; uploads cannot discard it.

Uploads reuse the chat attachment queue (`useAssistantAttachments`) and its
single-file browser transport (`src/lib/vibe64FileUpload.js`, shared with chat),
one file at a time, up to 500 MiB each and 200 per batch, by picker or by
dropping files on the area. `useVibe64FileUploads` also owns the one name
question per batch, for every area including Repo. Each file goes to the folder
open when it was added, with no intermediate step. In Repo that folder is the open
file's folder or the source root, or the folder whose **Upload here** was
chosen; the source editor offers these only when Files hosts it. The docked list
shows per-file bytes and percent, a batch total, Cancel for anything unfinished,
Cancel all, the reason a file failed with Retry, and Remove. Cancelling aborts
the request. The server streams every upload, text file and copy into the
area's incoming folder and publishes it by link or rename, so readers never see
a partial item and an aborted, failed or malformed upload leaves nothing behind,
including when the multipart parser closes the file stream before copying
starts. A file publishes by hard link, which never overwrites a name taken
meanwhile, then its staged link is removed; a folder publishes by rename into a
name checked free. Other areas stage in `.vibe64-incoming` at their root, which
Files hides and refuses as a name in every operation; Session also hides and
refuses its `drop-zone/.vibe64-incoming`, the Session Dropzone's, and a copy of
its `drop-zone` folder leaves it out. Repo stages in
`vibe64-file-incoming` inside the checkout's own Git directory (resolved with
`git rev-parse --absolute-git-dir` and refused when outside the checkout), so
`git status`, an assistant's `git add` and Save work never see a staged item;
a replaced item is also set aside in the incoming folder. The incoming folder is
created when needed, held open and checked like the destination folder below,
and refused with a clear conflict when something else sits at its path. A Repo
upload streams in without the exclusive source write and takes it only to check
the folder again and publish, waiting up to 30 seconds while Save work, Update,
an assistant start or another source write holds it before refusing as busy;
after 1.5 seconds of waiting with every byte sent, its row says it is waiting
for Save or another change to Repo. Project Dropzone and Project Backups writes
each hold their area's lock (Backups' is shared with retention) and refuse as
busy; uploads there also stream in first and lock only to publish. A Session
Dropzone upload streams in without the session's mutation lease, which every
other writer of the session shares, and takes it only to publish, refused when
the session has started closing or was archived meanwhile; archive does not wait
for it and removes the Drop Zone with its staged item. Each area's
next write removes, under its lock, items in its incoming folder whose change
time is over 7 days old; writing or renaming an item refreshes that time, so
only items a stopped server abandoned age, and nothing outside the incoming
folder is ever swept. When a failed move cannot put its item back, the error
names where in the incoming folder it is kept. Once an item is published the
operation succeeds: a staged link or replaced item it cannot clear away stays
in the incoming folder for that sweep. Uploads refuse the paths the
destination protects; the built-in `.git` and `.vibe64` names match in any
letter case. Uploads and new files publish through their destination folder
held open, as below.
Before an upload or move/copy, Files asks the destination which names already
exist and asks the person once: Replace, Keep both (`name (n).ext`) or Skip.
Without a choice an existing name is refused; nothing is overwritten silently.

Move and copy run on the server between Repo, Session Dropzone, Project Dropzone
and Project Backups in any direction, for a file or a whole folder; Session is a
copy source only. The browser sends only the source item, mode, destination area,
destination folder and conflict choice. A move renames when both areas share a
filesystem and otherwise copies, publishes, then removes only the files it
copied that are still unchanged (identity, size and modification time) and the
folders it copied that are empty. Transfers refuse links and special files, paths either area
protects (`.git` anywhere in Repo and its root `.vibe64` contract), more than
10,000 entries, a copy (or cross-filesystem move) over 2 GiB from the planned
sizes, a folder into itself, a move into its own folder, and a Replace of the
item itself or a folder holding it; replacing a folder first checks it as a
transfer would, so Replace never deletes a nested `.git`. The source's folder and
the destination folder are opened and checked to be exactly where they belong
under the area's real root (`openedFileWithin`, through `/proc` on Linux), and
the rename, link or Replace names items through those open folders, so a folder
swapped for a link cannot redirect them. The plan lists each folder through
itself held open, starting from the open source folder. Each copied file must
be the one the plan listed, unchanged before and after it is read, and must
really be at its path in the area; a renamed item must be the planned one, or
it is put back. A move into Project Backups refreshes each
item's change time, keeping modification times, so its 14 days start at the
move. Moving or copying into Repo is an ordinary
session change; Repo's file and search indexes refresh afterwards. From Project
files an item can also go to the Repo or Session Dropzone of the session open
beside the Dashboard; only project areas may name another session, so one
transfer never holds two sessions' leases.

Images (`png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `bmp`, `ico`, `svg`) open in
place in every area through one preview component that Repo's editor shares:
fitted to the pane or at actual size, with dimensions, size, Download, Move or
copy and Delete; arrow keys walk the folder's images and Esc closes. Downloads
with `inline=1` return a previewable image with its real content type and
`Content-Disposition: inline`; every download carries a policy that blocks
scripts and sandboxes the document, and SVG is only ever loaded as an image.

At compact and medium display widths, repository navigation starts hidden and
can be opened from the file toolbar. Browsing and editing take turns occupying
the workspace; opening a file hides navigation and search again. The editor
stays mounted so toggling navigation preserves its draft and position. Secondary
file actions live in a menu while Save and the filename remain visible. Drop Zone
and Session previews combine navigation and file actions into one compact row.
Expanded displays retain the existing source browser and toolbar.

Session exposes the complete regular-file runtime tree, including hidden files,
read-only to the workspace owner. Local loopback editor access acts as ownership.
Session History exposes the archived runtime tree under the same owner check;
archive browsing uses the session store's temporary extraction and cleanup.
Owners can also download the original archive directly without extraction. No Session
operation writes, including paths descending into its Drop Zone. Both areas use
relative paths and reject symbolic links and traversal beyond their root.

Every request runs in the resolved project request context. The host's project
access gate verifies its authenticated caller on each request; the shared Files
boundary then checks the requested area and operation and resolves the session
from that project's store. Project areas are also reachable without a session at
`/project-files/:area`. Bodies cannot supply identity, project roots or an
alternative session. Every Drop Zone mutation runs under the session store's
mutation lease and rechecks closing admission before touching published files;
an upload streams into the incoming folder first and takes the lease only to
publish. Repo writes take the source editor's exclusive write and report busy
instead of waiting.
A transfer holds its source area's lock and then its destination's, each at most
once. These API rules do not claim Unix or shell isolation.


An explicit integration request in saved assistant history can open the exact
development slot through the existing dashboard route. The route carries its
session and turn association. The panel ignores a selection for another session,
restores the requested slot on reload, and reports a removed slot. This only
selects configuration; connecting remains an explicit application setup operation.
The requested detail scrolls into view after rendering, without animation or a
keyboard-focus change. The request is discarded if its selected slot, project,
session or environment changes; connection updates do not keep scrolling it.

Integrations is a typed form over the selected session's `integrations.json`.
A provider's setup guide keeps its title height as it opens, so Open
Development Env (Open Staging Env) and the provider link do not move under a
pointer that has just reached them.
Provider setup instructions can vary with the selected authentication method.
For Granola, API-key steps explain key creation and Env storage; OAuth steps
explain MCP client registration, callback and consent. The OAuth registration
request is shown only for OAuth, so API-key users are not asked to register a
client. These forms configure the project's connection; they do not grant the
editor access to provider data.
Configuration-only providers such as Google Analytics save public settings and
show Configured, without starting a connection command or claiming provider
verification. Direct setup requests for these providers are rejected before Env
preparation or application execution. Their assistant draft asks the selected framework to wire those
settings into the application; Analytics tracking and consent remain app-owned.
Removing configuration-only settings explains that application reload or deployment
is still needed and does not promise deletion of provider data or prior events.
Chat status recovery also recognizes these providers from the saved configuration.
It reports configuration-only guidance and hides Connect without invoking the
application setup command or fabricating a verified/completed request. Configure
opens the normal settings panel. Skip retains its ordinary explicit dismissal
meaning and does not imply that tracking works.
The chooser lists available services alphabetically and wraps provider names
and descriptions. Search filters both available services and configured slots
(by slot ID, display name or provider), including Staging configuration.
An empty search result has an explicit message; filtering never changes the
selected configuration form or its draft.
JSKIT owns configuration validation and provider field components. Vibe64 uses
the existing source path policy and agent-write lock, validates before writing,
requires the previously read file hash for replacement, and creates a missing
file exclusively. Creates and saves publish the ordinary source-file event.
The AI form uses JSKIT's static model catalogue and settings-dependent
authentication metadata. It preselects no model, so a provider and model must be
chosen before saving. It saves administrator keys as existing Env references and
supports app-owned individual-key references. Selecting another provider clears the old credential reference.
Saving creates no AI request, OpenCode process, OAuth app or inference gateway.
The generated application's framework owns AI execution and private user-account
management; non-JavaScript apps need not install JSKIT to consume the text file.
The catalogue supplies forms for Google Calendar, Gmail, Drive, Sheets, Docs,
Slides, Search Console, Resend, Firecrawl, Airtable, Notion, Brevo, ElevenLabs,
GitHub API, Apify, Calendly, HubSpot, Linear, Pipedrive, GitLab API, Tally,
Contentful, Asana, Stripe, Replicate, Sentry, incident.io, Fireflies,
HeyGen, Perplexity, Supabase, Google Analytics, BigQuery, Paddle, Mailgun,
Fireworks AI, GatewayAPI, Polar, Storyblok, Oura, Twitch, Slack, Algolia, Twilio, Gong, PostHog,
Chargebee, Ashby, Lexware, Sevdesk, Apollo.io, Attention, Clay, Telegram, KLIPY, Mapbox,
Logo.dev, Google Maps Platform, WooCommerce, PrestaShop, ClickHouse, WordPress (self-hosted), WordPress.com,
n8n, Sanity, Inngest, Amplitude, Atlassian, Canva, Figma, Miro, AWS S3, AWS Athena, Amazon Redshift, Xero, Semrush, Wave, Zoho CRM, Zoho Books, Granola, Hex, Confidence Flags, Confidence Exp, Lightspeed, Databricks, Microsoft Fabric, dbt Semantic Layer, Firebase Cloud Messaging, Salesforce, Google Ads, LinkedIn, X (Twitter),
Microsoft Outlook, OneDrive, Excel, Teams, OneNote, Word, PowerPoint and
SharePoint, and preserves other provider records and application extensions.
Sentry now declares an assistant-owned MCP OAuth connection with an organization
slug and optional project slug. The application binds both consent and tool
requests to that resource. Its inline guidance distinguishes MCP credentials from
the application's error-reporting DSN. The owner can use the existing registration
action to save the client ID in configuration and its secret/callback in
development Env. Phone and desktop checks cover registration and connection
controls with controlled provider responses; coding-assistant attachment is deferred.
dbt Semantic Layer stores a GraphQL hostname, an exact decimal Environment ID
and a service-token reference. Its shared and assistant modes use no OAuth
registration. The runtime verifies environment metadata and browses metrics,
dimensions and saved-query metadata; warehouse execution and managed account
provisioning remain unfinished. Saving does not call dbt.
Microsoft Graph forms identify delegated permissions and account types. Outlook
retains six mail/calendar choices and required Mail.Read, with setup instructions
for registration, callback and Env. Its runtime reads folders, messages and bounded file attachments, sends approved
plain-text mail, sets read state, moves messages and creates personal calendar
appointments. Inline instructions distinguish accepted mail from delivery and
exclude recurrence, invitations, outgoing attachments and a full mail-client UI. OneDrive
retains five file-permission choices and explains how to reduce the initial
selection to reading only. Its instructions cover registration, Web callback,
Env, expiry and shared/per-user consent. The adapter browses nested folders,
returns private short-lived download links and uploads up to 5 MB with explicit
conflict behavior. Native framework clients own larger/resumable transfers; no
file-manager UI or app-folder automation is provided. OneNote retains five notebook
permissions and explains clearing organizational permissions for personal accounts
and optional writes for listing only. Its runtime traverses notebooks, sections and pages, returns bounded HTML content,
and creates/appends escaped text. The app owns safe rendering and write approval;
no rich-text editor, attachments or page replacement is supplied. The Directory
(tenant) ID field accepts an applicable audience keyword or a directory GUID;
the same setting selects runtime authorization and refresh endpoints. Changing
it requires reconnecting existing grants. Word and PowerPoint browse matching
files and folders and read file metadata, with no document editing or download
in these initial adapters. Excel verifies a connection by listing drive files without a workbook ID. Its
required Files.Read permission supports browsing; optional Files.ReadWrite is
needed for worksheet/range reads and cell writes. The JSKIT adapter supports
bounded A1 values/formulas and explicit persistent or temporary workbook sessions;
the generated app owns workbook selection, authorization and presentation. Inline
guidance explains personal-account session restrictions, uncertain writes and
the absence of a spreadsheet designer. All-file permissions remain explicit optional
choices. Its setup instructions explain registration, Web callback, secret
Value, Env bindings and the distinction between shared and per-user consent. New integrations
use the provider's first declared account mode and shared grant-specific defaults; Oura exposes only individual
user accounts and defaults to daily-summary permission, with optional personal
profile and email permissions.
Twitch retains 23 permission choices and defaults to email/profile and followed
channel reads. Its application-specific Client ID, secret reference, callback
reference and ownership mode use the same file. Inline guidance covers registration,
secret rotation, callback/domain changes, eligibility, reward ownership and
revocation. Current Hype Train status replaces the retired events label.
The project runtime provides stream/channel reads, chat, polls, predictions,
rewards, schedules, clips, analytics and WebSocket subscription operations.
The application owns its EventSub socket, reconnection and event deduplication;
there is no editor event gateway. The runtime validates Twitch tokens before
operations; startup and hourly validation of maintained idle connections remains
an explicit application responsibility.
Slack selects a connected user or an installed bot independently of application
ownership. Its form shows 52 user or 49 bot permissions from 57 distinct choices;
changing identity preserves compatible selections and removes incompatible ones.
The same parser rejects incompatible scopes in CLI configuration. Identity,
registration references and remaining permissions survive saving and reloading.
An individually owned bot connection still acts as a workspace bot, not a person.
The runtime lists conversations, reads bounded history and user profiles, and
posts text/thread messages with the selected identity. Optional Signing Secret
references remain in text configuration while values live in application Env.
Inline setup distinguishes OAuth redirects from app-owned event/interaction
routes. The application verifies signed callbacks, binds installations and owns
action authorization and deduplication. Other saved scopes do not imply additional
operations or application login.
AWS S3 and Athena expose the same 18-region selector and explicit access-key ID,
secret-key and optional session-token references. S3 adds a bucket and local
read/write operation limits; the form explains that AWS policies decide actual
access. Athena adds a workgroup (default primary) and optional result location.
Clearing optional references removes them from the file. Both use signed backend
requests, without OAuth callbacks or a fallback to host credentials. S3 checks
listing before connection and can construct temporary GET/PUT URLs; Athena
checks workgroup metadata and exposes separate query lifecycle and catalog/schema
browsing operations. Athena setup explains SQL/IAM workgroups, the additional
Athena/Glue discovery grants, result storage and the Save → Env → Connect handoff.
A successful connection does not establish table or query-result access.
Saving fields does not contact AWS, issue a URL or run SQL. Managed AWS account
assignments, IAM provisioning and STS renewal remain host work.
Redshift selects its shared settings schema from the deployment type. Serverless
requires a workgroup name; provisioned requires a cluster identifier and accepts
an optional database user. Switching type removes inactive fields while retaining
the database, region and credential references; CLI mixed-mode fields are rejected
by the same schema. Its region selector has 34 choices, subject to AWS availability.
The shared-account runtime checks table metadata and offers database/schema
discovery plus explicit query start, status, results and cancellation operations.
Inline guidance names the required Data API and credential actions and the
Save, Set credential in Env, then Connect account sequence. It checks statement targets before
returning results or cancelling; application authorization still owns each query.
Saving does not execute SQL. Per-user Identity Center federation remains unfinished.
BigQuery separates the saved execution/billing project ID from its OAuth client
registration. Inline setup explains query-job IAM, dataset sharing and the fact
that consent and a successful project-list check do not prove dataset access.
The application runtime exposes dataset/table discovery, table schema, query
submission, paged results, job inspection and cancellation. These operations use
the configured project; the application must authorize SQL and job access and
handle query costs. Credential values remain in Env. Desktop and compact form
checks cover rejected project IDs, saved references, setup guidance and a
controlled OAuth connection/reconnection/disconnection flow. Deployment-owned
identity federation is not yet implemented or covered by those checks.
Xero exposes 24 permission choices with read-only defaults. New registrations
automatically select HTTP Basic client authentication while retaining ordinary
Client ID, secret-reference and callback-reference fields. The shared runtime
discovers tenant connections, checks organisation access before accounting reads,
and offers organisation metadata, contacts and invoice summary pages. The host
still authorizes which organisation each caller may use; data access does not
implement application login or managed registration assignment.
Semrush identifies its V4 API-key reference and supports shared or assistant
ownership. It exposes no OAuth fields for this key flow. Inline guidance distinguishes
V4 reports from the separate optional V3 Env credential, which enables regional
domain overview and organic/paid keyword pages for domains, URLs and subfolders.
The same V3 key supports campaign discovery, available dates and organic/paid
position pages; campaign IDs come from discovery and harvested data remains a
provider prerequisite. Captured OAuth support remains incomplete. V3 keyword
pages translate application limit/offset inputs to the provider result-window
contract; application code owns further pagination and report-unit usage. The runtime reads project pages,
creates/renames/deletes projects, and retrieves keyword metrics and bounded
backlink reports. Guidance explains report-unit usage, application-owned pagination
and authorization, permanent provider deletion versus local disconnect, and that
checking project access does not verify every report entitlement. Managed account
allocation remains outside this project-owned credential flow.
Wave exposes 32 permission choices with four read defaults, the same registration
references, and shared, personal or assistant ownership. Its setup panel explains
the provider subscription and approval requirements. Runtime reads cover the
connected user, businesses, customers and invoice summaries. Wave refresh keeps
the original callback URL; changing it requires reconnection. Additional selected
permissions do not add operations, and saving does not initiate consent.
Microsoft Fabric retains an exact tenant GUID and GraphQL API endpoint. Its
user-consent and service-account modes use different resource scopes; changing
mode removes incompatible scopes and the service mode omits the callback.
Service credentials cannot be assigned per-user ownership. Client IDs and tenant
IDs require GUIDs, and credentials remain references. Saving configuration makes
no provider request. The runtime verifies the root GraphQL type; optional schema
discovery needs introspection enabled in Fabric. Explicit document execution can
include mutations and must be authorized by the application. Inline setup explains
exact documents/variables, partial-error uncertainty and the absence of automatic
table dashboards, pagination or subscriptions.
Databricks uses the shared OAuth flow selector for user consent or a service
principal. Its file records the workspace URL, client ID, secret reference and
grant-specific permissions. User consent requires a callback reference; service
accounts omit it and cannot use personal ownership. Switching flows removes
incompatible values, and the same JSKIT validation applies to CLI edits.
Configuration editing does not request a token, execute SQL or run a job.

Lightspeed stores the required X-Series domain prefix, registration references
and 49 permission choices, initially selecting 16 reads. Shared, personal and
assistant ownership use the same file. The runtime binds grants to that store,
persists rotating refresh tokens and reads bounded product, customer and outlet
pages. Changing the prefix requires reconnection; saving does not initiate consent.

Confidence Flags and Exp use separate assistant registrations and grants with
four identity/refresh scope choices. They share OAuth infrastructure and use
different MCP paths. The form preserves each connection's references and
permissions independently; neither saving nor identity consent authorizes
arbitrary tools. Flag evaluation in a deployed application and warehouse setup are separate.

Hex selects its standard, EU or HIPAA workspace endpoint and persists four
identity/profile/email/refresh scope choices. Assistant ownership and client
references use the same form and file contract. The runtime uses the selected
issuer and MCP resource; changing endpoint requires reconnection. Identity
permissions do not authorize every tool. Registration, consent and tool
attachment remain separate from saving the form.

Granola saves an API key reference with shared or assistant ownership. Permissions
belong to the key in Granola; the form has no OAuth registration or permission
fields. The runtime verifies access by listing notes and supports bounded note,
folder and transcript reads. Its separate MCP connection is not implemented.

Zoho Books exposes eight data centers, an optional organisation ID, and thirteen
permission choices, with organisation, contact and invoice reads selected initially.
The same schema validates and persists these values for CLI and UI users. Leaving
the organisation ID empty permits discovery in the application runtime; saving the
form does not connect an account or choose an organisation.

Zoho CRM exposes seven data centers, three CRM environments and twelve permission
choices with five read defaults. It uses ordinary registration references and
shared, personal or assistant ownership. The runtime verifies the current CRM
user and reads lead, contact, account and deal pages. Token API domains must match
the selected region and environment; a settings change requires reconnection.
The host owns organisation policy and consent; saving configuration does not
connect to Zoho or grant managed access.
OAuth forms edit app registrations and
permissions; API-key forms edit the credential reference. Reference fields reject
pasted HTTP/HTTPS URLs while preserving named environment and custom bindings.
Paddle exposes its
sandbox/live environment, Mailgun its US/EU API region, GatewayAPI its Global/EU
platform, Polar its sandbox/production environment, and Storyblok its five
space regions. Storyblok's inline instructions distinguish Public and Preview
tokens and app-owned preview/cache permissions. Its runtime retrieves lists and
individual stories, including requested relation/link/asset metadata; the app
maps content to native components and owns cache refresh. It does not create a
site, publish content or attach the coding assistant.
Algolia adds a validated application ID and a separate optional
frontend key reference; clearing that optional field removes it from the saved
file. Its primary API-key reference remains for backend access. Twilio provides
US1, IE1 and AU1 region choices, validates separate Account and API Key SIDs,
and labels its primary credential as an API key secret reference. Its separate
optional account Auth Token reference is for application-owned signed callbacks.
Inline setup explains sender numbers/services, POST webhook configuration and
the distinction between API-key revocation and removing provider callbacks.
The application owns SMS/voice behavior, TwiML handlers and event deduplication;
the editor does not receive those callbacks. Gong provides
an access key, a secret reference and an optional company API origin. It rejects
unrelated hosts and restores the default Gong origin when the field is cleared.
PostHog records a numeric project ID, EU/US region and public project-token
reference. Its credential hint explains that the token is publishable and cannot
read private analytics. Runtime verification uses the token; it cannot confirm
that the separately saved project ID matches that token.
Chargebee validates a site name without a URL or domain suffix and pairs it with
an API-key reference; its guidance distinguishes test/live sites and the
transactional read permission required by the customer-list operation.
Ashby and Lexware edit API-key references with provider-specific setup guidance;
Lexware's Public API key remains a private credential. Sevdesk labels the same
reference field as an API token reference and links to its token-reveal steps.
Telegram labels its credential as a bot token reference and explains bot ownership;
KLIPY edits its own app-key reference and links to Partner Panel setup. Both use
the shared file configuration. Runtime verification reads bot information or
trending clips, with credentials attached only by the backend runtime.
Mapbox offers backend geocoding with a separate optional public browser token,
or browser-only maps with a required public Env reference and no backend
credential or setup command. Its shared settings metadata drives both the editor
and server guard. Removing an optional value removes it from source. Backend
verification does not verify the browser token. Native app SDK composition owns
map rendering; JSKIT also supplies bounded directions with GeoJSON results. Google Maps Platform similarly
edits separate server and optional browser key references. Its guidance explains
that runtime verification needs an explicit address and can incur geocoding usage.
Logo.dev edits a publishable
key reference; its browser library constructs public image URLs, with delivery
reported by image load/error events. It does not create a server connection grant.
The editor shows Configured without account controls, and rejects setup commands
for this configuration-only provider before preparing Env or invoking the app.
WooCommerce and self-hosted WordPress preserve HTTPS installation paths and
validate the site's URL alongside its consumer key or username. The matching
secret or Application Password remains an environment reference. WordPress
runtime verification reads the authenticated user, rather than public posts;
WooCommerce product verification does not establish order permission.
PrestaShop similarly preserves the HTTPS store's installation path and saves a
Webservice API key reference. Its setup instructions identify GET permissions
and multistore key association. The runtime uses Basic authentication with an
empty password, verifies product reads, and returns explicit product/order
pages without modifying the store. No OAuth registration is needed.
ClickHouse saves the HTTPS database endpoint, optional username and password
reference. Its Authentication selector distinguishes Basic credentials from
No credentials. Switching to No credentials removes the username and password
reference; switching back starts with empty fields. Empty password references
are omitted from the file. Both modes require runtime verification, and changing
mode or destination invalidates an existing connection. The runtime performs
fixed SELECT queries with typed parameters for table, column and bounded row
reads. It does not expose arbitrary SQL or establish an application's login.
WordPress.com has its own OAuth registration and permission form. User, site
and post permissions default on; the remaining five permission families default
off. The runtime reads the authenticated profile to check the token's client
and actual permissions. The optional JSKIT adapter also creates draft posts or
pages, retrieves and edits them, and performs explicitly confirmed deletion and
restoration. Inline guidance explains publication and permanent-deletion effects;
the application owns its authoring screens and action authorization. Media supports
paged reads, bounded multipart upload, metadata edits and confirmed permanent
deletion, retaining per-file upload errors for application handling. Comments
support paged reads, replies, explicit-status moderation and confirmed deletion;
the site controls visibility and moderator permissions. Stats returns the site's
summary/visits, while taxonomy supports category/tag management and assignment
of existing IDs to posts. Batch combines bounded reads from one site and retains
individual resource errors; it does not support grouped writes. This
is a provider-data connection, not app login.
n8n and Sanity offer assistant-only MCP token configurations. n8n also has an
explicit Discover OAuth settings action: it reads public instance metadata,
updates the draft's authority and advertised scopes, and enables the common
OAuth form. It does not register, connect, write source or access Env. The
request is bounded, and a response for another selection or edited draft is
ignored. OAuth instructions explain callback policy, one client-registration
POST, client ID, secret/callback Env references and consent. The registration
panel uses the discovered endpoint and selected scopes. Changing the MCP URL
requires matching discovery again. n8n preserves HTTPS installation paths;
Sanity uses a fixed hosted endpoint. Both expose token setup instructions.
Saving does not attach tools to an assistant or authorize a tool call. The
shared runtime passes tool names and arguments to the assistant host's policy.
The n8n Register client and connect button calls its source-editor registration
route. It saves the draft and Env, then invokes the application’s normal Connect
operation. An uncertain failure requires explicit review before another attempt. Under the existing session write lock it checks
the draft's base hash, an unused own registration and unused Env keys, then sends
one n8n client-registration request. It delegates private values to the project's
normal Env service before saving public configuration. The client ID is also
saved as a nonsecret Env value for recovery if source saving fails. The shared
session lock already supports nested operations; no second token store or lock
is introduced. After provider creation, local failure is reported without a
retry or secret response. Controlled browser verification covers registration through pending consent;
a real temporary project Env test covers nested locking, masking and dotenv
materialization. A controlled registration failure keeps the registration button
disabled until explicit recovery acknowledgement; a subsequent successful
attempt resumes consent. Switching to personal-token mode hides discovered
OAuth permissions and displays the six token setup and rotation steps. Static
permission controls of other providers remain unchanged. Provider calls remain
controlled fixtures.
n8n discovery and every provider's OAuth client registration reach the server a
person typed through the service's `integrationDiscoveryFetch`, by default
`createOutboundFetch`'s `public` policy (`vibe64-core/src/server/outboundFetch.js`,
reusing vibe64-deploy's `internalWhy`): it resolves the name itself, refuses a
loopback, private, link-local, unique-local or own-network address, a one-label
name or a name resolving to any of them before connecting, connects only to the
address it checked (so DNS rebinding cannot pass) and follows no redirect. It
reads at most 1 MB of each answer (`maxResponseBytes`,
`INTEGRATION_ANSWER_MAX_BYTES` in `vibe64-source-editor/src/server/service.js`):
a larger declared length is refused before its body is read, and a body that
grows past it is cut off, and that discovery or registration fails. A refused
server ends in the catalogue's ordinary discovery or registration failure,
having been sent nothing; a self-hosted n8n on a local network therefore cannot be
discovered or registered.
Amplitude instead uses an assistant OAuth registration, with US/EU region
selection and separate read, write and refresh permissions. Its form saves the
client ID, secret/callback references and chosen scopes. The JSKIT setup helper
can register a confidential client explicitly; saving this form does not invoke
that helper or begin consent. The runtime binds consent and token requests to
the selected regional resource and verifies tool discovery before saving a grant.
Atlassian uses an assistant OAuth registration for Rovo MCP v2 and exposes 32
product/profile permission choices. Jira and Confluence read/search permissions
start selected; writes, deletes and administration start unselected. The form
preserves independently chosen permissions and credential references across
reload. The runtime uses its v2 resource and authorization server, verifies tool
discovery and delegates exact tool/site authorization to the assistant host.
It does not reuse old v1 grants or provide application login.
Canva uses a hosted client metadata URL and a callback reference. New Canva
registrations explicitly select authentication without a client secret; the
form hides that field and validates the metadata URL. It exposes 16 permissions
and starts with profile, design and folder reads. The shared JSKIT helper builds
the public client metadata document, which the host must serve at the configured
URL; neither saving nor building metadata publishes it or obtains Canva's
callback approval. Changes to client authentication invalidate existing grants
and pending consent. Runtime grants remain encrypted text files.
Figma and Miro use assistant OAuth registrations with client IDs and secret/callback
references. Figma's single MCP permission can expose writes; its setup guidance
requires approval for new clients, and the host authorizes exact tools and arguments.
Miro starts with board reads and separately offers writes, identity and email scopes.
Its consent flow selects a team; reconnecting selects a different team. These
definitions use the shared forms and runtime. Saving does not register clients,
connect accounts, configure app login or attach tools to a chat.
Inngest edits separate Signing Key and Event Key references and an optional
ASCII branch name. Clearing the branch removes it from source. Metadata
verification uses only the Signing Key; it does not validate the Event Key or
run a workflow. The runtime sends an event only after application policy
authorizes its name and payload. A delivery receipt does not prove completion.
Apollo.io guidance requests saved-account search permission and explains its
workspace-wide key limits. Attention guidance uses organization administrator
key creation and replacement steps.
Clay identifies its Public API key separately from its legacy workspace key.
Verification reads user/workspace identity. Query creation and each next-page
request are explicit authorized operations because Clay advances a stateful
search iterator. Its form stores only the key reference; no OAuth callback
or registration is required for this flow.
Known provider settings
use shared schema validation and defaults on save; custom provider records remain
editable without installing their runtime in the editor. Each provider has
setup instructions. Secret values remain outside the source;
the form records their references. A saved configuration is distinct from an
account grant verified by the application runtime.
An outside change reloads a clean form or preserves and flags a dirty draft.
Leaving the page or changing sessions warns before discarding unsaved edits.

The source browser lists, searches, opens, edits, and saves allowed project
files inside the selected session source. It rejects paths outside that source
and reports concurrent changes rather than silently overwriting them. Every
create and save (the editor's, Integrations', the Data overview's and a
release's) goes through the source-tree writer `writeSourceFileAtomic`, Core's
one atomic writer (see Environment's project values): the whole text goes to a
hidden `.vibe64-write-*.tmp` file beside the file, which is renamed over the
file (keeping its permission bits) or, for a create (`exclusive`), linked into
place, which fails when a file already exists there. A reader therefore opens
the old file or the new one, never an empty or half-written one, and the
temporary file takes its folder's group and inherited permissions before it
becomes the file. One a killed write leaves is never committed and is removed by
the next write in its folder once stale, as for every write into a session
source. The
source editor publishes successful creates and saves with project, session,
path, hash, and originating-tab identity. In a visible editor, a foreign create
refreshes the file tree, while a foreign save refreshes a clean matching file
or warns without overwriting a dirty draft. A hidden editor admits no new file
revalidation reads; foreign creates mark its tree for one refresh on return,
including when no file is selected. Changing source discards that pending tree
refresh. Reads already in flight may finish.
An assistant turn becoming idle refreshes the visible tree's already-loaded
directory pages and selected file. Hidden editors coalesce that work until
return. This adds no recursive watcher or continuous tree polling. Tree refresh
keeps the previous tree visible until replacement pages are ready, preserving
expanded folders, selection and editor position; concurrent local edits are
never replaced. The existing Refresh action uses the same path.
A load is never an edit: another file (or the same path after the selection was
cleared) starts a new editor state with its own Undo history, and a refresh of
the open file stays out of that history, so Undo reverts only the person's own
edits and never autosaves loaded text over a file.
Changing session first saves the selected file's edits still waiting for
autosave to the session they were made in.
Folders remembered open, per session in this browser, load once the tree
reaches them, unless already loading; one whose load failed waits until it is
opened again.
Browser records kept per session (open folders, dismissed notices, the
Integrations panel's place) keep the 50 sessions written most recently, and a
session keeps its latest 20 dismissed Save and Update operations.

Open file reuses one filename discovery result per resolved source root for up
to 30 seconds. Concurrent queries share that scan; creates and root-tree refreshes
invalidate it. Failed or incomplete scans remain retryable; a folder or file
ripgrep cannot read (another identity's, or removed mid-walk) is left out of a
listing that keeps everything else, even when nothing else is left, and the
listing is never read as an error message. ripgrep is missing only when its own
start failed (`spawn rg ENOENT`); a listing a signal stopped, or one that never
started, fails saying how it ended. Each match's ranking score is calculated once per query. Eight recent
filename indexes stay in memory, and an invalidation stays until its source's
next read uses it, or for 30 seconds, after which every snapshot it could hide
is too old to use; a recent disk snapshot can be reused after restart. Find in
files keeps an invalidation the same way: until its source's next search, or 30
seconds past both the invalidation and that source's last refresh, when the
index's status is stale and the next search refreshes anyway. So neither grows
with the sessions an editor has served.

Find in files builds a persistent SQLite trigram index on first use. Index state
lives under the project's runtime `source-editor/indexes/<source-root-hash>/`,
outside Git and session source. These are disposable derived caches, not a
project database resource. A finite Node command through the execution gateway
owns indexing and querying, keeping SQLite and text work off the HTTP event loop.
The runtime artifact bundles that helper. One refresh runs at a time per service;
there are no recursive watchers or scans while idle. Index metadata compares
file identity, size, modification and change timestamps, rereads changed files,
and removes deleted files. Unchanged content survives browser and server restarts.

Ignored files remain included. The index applies the same file policy as the
tree, Open file and reads (`filePolicy.js`): VCS internals, the protected
`.vibe64/` source contract and policy exclusions are never indexed or returned,
and a refresh drops rows from paths the policy no longer allows. Symlinks and
binary content stay excluded, and so does a folder or file below the source
root that cannot be read; an unreadable source root fails the refresh. Streaming overlapping chunks include large text files and long lines
without keeping a whole file in memory. Trigrams select candidates; literal
matching checks smart case and returns line/byte-column positions. Short or
non-ASCII queries scan indexed text with a time budget, without rereading source.
Results are limited and report truncation when the result or time budget is met.

Editor saves/creates, integration configuration writes (OAuth client
registration included) and root-tree refreshes mark content discovery stale,
and that mark outlasts the other sources' bookkeeping.
Subsequent searches also refresh after 30 seconds, so external writes appear on
Refresh or the next expired search. Existing results remain visible while the
incremental refresh runs. The Files view shows build/refresh counts, polls only
while indexing is active and the editor is visible, and stops on completion,
errors, session changes or unmount. A failed refresh shows its error and can be
retried with Refresh. Each request still resolves its authorized session before
using any cached data.

The selected file header and file-row actions offer Star and Download. Downloads
return the saved file's original bytes and filename, including binary files and
files too large to edit. An unsaved selected file offers Download saved file or
Save & download; a failed save does not download a supposedly saved draft.
Source containment, excluded-path and symlink protections also apply to downloads.
The download handler awaits Fastify's streamed reply so its async completion
cannot send an empty response before the file stream starts. Route verification
checks original bytes over real HTTP, including nonempty binary, text, large and
genuinely empty files.
Opening a binary or oversized file from a chat link or the file browser shows
its filename and a Download action. That selection stays outside the editable
buffer, autosave and text-file observation. Opening another text file restores
editing; changing sessions discards the selection and ignores pending file-read
results. Download failures show their error message and leave retry available.
Repo displays PNG, JPEG, GIF, WebP, AVIF, BMP and ICO files inline through the
existing project-scoped, authenticated download route. Images fit the pane's
width and scroll vertically, with a loading skeleton and retry on decode or
request failure. Refresh reloads the displayed image; it never enters the text
buffer or autosave path. Other binary files retain the download-only view.
An SVG file is text, yet Repo opens it as the image it draws, from the saved
file through the same preview; its header switches between **SVG source** (the
CodeMirror source) and **Image** (`svgRenderable` in
`useVibe64SourceFilePresentation()`). An embedded single-file view keeps
Interface/Code for it, as for every file.

Stars are personal and project-scoped, not Git changes or shared project settings.
The server stores at most 100 paths per authenticated account in private project
runtime state, with serialized atomic updates. Stars follow the account across
devices and sessions and retain their insertion order. Missing or excluded files
remain listed as unavailable in the selected session until unstarred. Availability
checks touch only the bounded starred paths, never the whole source tree.
The collapsible Starred section and chat's searchable star picker share one
client state. The file browser shows one filename per row, with an ellipsis for
long names and the full path on hover and in each button's accessible name.
More than four stars start collapsed.
The picker, the chat's **Starred** menu, is a popover on larger screens and a
bottom sheet on compact screens, with a compact search field and Close on one
row; it lists starred pages (Pages Program `stars.md`) above starred files under
small Pages and Files headings, and its search filters both. Opening a star uses normal Dashboard Files navigation without
clearing the chat draft. Toggle failures roll back only the affected star and
show action feedback without shifting the list. Once pending changes settle,
a failed batch rereads saved stars to restore authoritative ordering without
losing successful changes. Newer edits supersede an in-flight reread; reconciliation
remains pending until a current read succeeds. Successful toggles alone do not
add a read or generate toasts. Opening the picker
reloads saved stars, so other-device changes appear without background polling.
Selected-file observation follows the active session and editor pane.
Retaining an inactive session does not retain its file connection; returning to the
editor reconnects and revalidates the selected file through the existing sync
owner. Events from a replaced connection do not update the current editor.
A transport error or a non-fatal sync error keeps the connection, which the
browser reopens; a fatal sync error closes it until the file, session or pane
changes, and the editor revalidates the selected file once, so a file that is
gone or unreadable shows its refresh error instead of silently stopping updates.
Successful revalidation clears its own previous error even when the file is
unchanged or has a local draft, without hiding a failed tree load or another
file's failed open. Switching to Preview retains the selected dashboard tool
inactively; returning to Files keeps its selected file and draft. A cold Preview
does not mount a source tool, and explicitly choosing another dashboard tool
still unmounts the previous one.

When its source is not yet known, opening Files or another source-backed tool
directly waits for the selected session's initial detail read. The Project pane
shows its existing loading skeleton during that wait, keeping the requested route
and bringing the pane into view on compact screens. A loaded session opens Files even when its repository is unavailable, keeping
Drop Zone and owner Session access useful. Other source-backed tools still need
a ready source; failed session detail uses the normal environment fallback.
Navigating elsewhere while detail loads is respected. Only the active session
host hydrates or redirects the
shared tool route; a retained hidden host waits until reactivation to reconsider
its source and the current route.

A source explanation is short-lived helper assistance for a selected code range or file.
The server resolves `source_explanation` to the actor's effective Explain & check
role before requesting a profile or consulting the answer cache. This can use
another orchestrator; a team member's explanation uses the team setup even while
the working conversation uses the owner's personal connection.
The editor's explanation controls use this purpose's availability; ordinary file
access remains independent. Answers name the actual orchestrator and model.
A matching cached answer can appear without starting a provider conversation;
its first follow-up starts an independently owned conversation through the same
verified low-cost execution profile. A retained native conversation is reusable
only for the same actor, connection and effective selection; a changed destination
requires regeneration. The server retains source, account, profile,
and conversation authorization. The browser submits the explanation identity
and question, not a provider thread or model configuration. Failed conversations
offer regeneration instead of another follow-up; unavailable assistants leave
the existing answer readable with generation and follow-up actions disabled.
An explanation answers only the person who started it: start (a fresh start
under an existing id included), follow-up, stop and delete pass one owner check
(`requireSourceEditorExplanationOwner` in `explanationRecords.js`), decided from
the signed-in person (`context.agentAccountIdentity`), never from ids the browser
sends, using the owner kept on the running turn, in memory and in the cleanup
ledger (which outlives a restart); another person's explanation is refused as not
found. The ledger's reads and rewrites see only the caller's own records, and
cleanup by tab (`originId`) stops only the caller's own turns; closing the session
still closes every explanation.
Stop targets the selected explanation. Closing keeps its answer visible and
disables conflicting actions until cleanup is acknowledged. Failed cleanup
retains the answer and reports action feedback so Close can be retried. Changing
session or unmounting releases the old stream's pending browser state; a late
Stop response, cleanup result or streamed event cannot reopen that explanation
or overwrite a newer request, including a follow-up in the same conversation.
Hiding a retained editor does not cancel an explanation the person started;
its answer remains available when they return.

Git log appears in project-level Dashboard navigation rather than the active
session rail or its direct tool controls. Its existing repository route and
history reader retain selected-session context for review and update actions.
Without a selected session, the same history, version-files and version-diff
reads use the project's repository at its default branch; Current changes and
update checks still require a session. With a session, they are pinned to its
recorded canonical (or base) commit, never to the clone's local branch, which a
new session does not have; a session without a recorded commit reports
incomplete history context.
With a session open on a GitHub or Vibe64 Git project, Git log and Current
changes offer **Bring in a branch…** beside Update session: its dialog
(`Vibe64BringInBranchDialog.vue`) lists the project's branches 10 at a time,
searched on the server, leaves out the session's own and preselects the
project's branch, and brings the chosen one in through the session's Update
(`bringInBranch` in `useVibe64RepositoryWorkspace.js`); a refusal stays in the
dialog in its own words, while a conflict shows as Update's.
**Branches** sits beside Git log in the project Dashboard for those projects
(`Vibe64RepositoryBranches.vue`): every branch compared with the open session's
branch (its work answer's destination, or until that loads the branch its record
was created on or started from), or the project's without a session, with its ahead and behind counts,
last commit, author and date, searched and paged on the server (20 a page,
**Load more branches**). A branch opens to the commits the base lacks and the
files it changes; with a session open, one that has commits the session lacks
offers **Bring <branch> into this session**, through the Dashboard context's
`requestUpdateWork`. Sources: `tests/client/vibe64BringInBranch.vitest.js`,
`tests/client/vibe64RepositoryBranches.vitest.js`.
The Current changes view presents the session's complete current changes against saved project
work, even when those changes are already committed inside the session. It can
open an exact changed file without exposing staging mechanics to the user.
Current changes opens outside the dashboard navigation shell, using the full
project pane like Files. Its Dashboard button restores the last dashboard page;
a direct link returns to Env when there is no previous dashboard page.
Current changes and the toolbar repository status refresh when a Claude, Codex
or OpenCode turn becomes idle, when a turn checkpoint is recorded or fails, when
a starter is applied to the session, and when Vibe64 observes editor, Save,
Update or repository-status events. Every
refresh reason the client names must be one a server publishes
(`tests/server/repositoryStatusRealtimeReasons.unit.test.js`), so work completed during a
turn appears without a manual reload. Arbitrary filesystem writes that produce
none of those events are not promised to appear immediately.
Current Changes first renders from the last locally proven canonical version
while Vibe64 checks the configured GitHub, managed-Git, or local-repository
authority in the background. Save remains unavailable until that authority
check succeeds. The initially selected file difference comes from the same
immutable worktree snapshot as the file list.

Switching away from a retained session retires its History and Current Changes
readers and realtime listeners. Late responses cannot start further review work.
Returning starts a fresh read; transient History paging and version details
reset. This does not tear down chat or session-wide status tracking.

History file paging and differences belong to the selected commit. Selecting
another version clears the previous version's loading and error state. Late
results from that previous selection cannot change the new view or prevent it
from loading more files.
Closing version details retires that selection, including a pending file list;
its later response cannot start an unused diff behind the closed dialog.
After Save, History refreshes before a separate authority-check result is applied,
including a check already in flight. A check for the displayed version does not
load it again; a newer version still refreshes the list, and a failed check does
not discard the successfully refreshed history.
A replaced Save request does not keep the current authority check busy after
the latest History response has arrived.
Loaded history and version files remain usable if a later page fails, and the
same page can be retried without discarding earlier content. A failed first load
offers an explicit retry. Once a version's file list arrives, its files are
selectable while the independently owned first diff is still loading.
In both History and Current Changes, a selected filename is literal, not a Git
search pattern, even when it contains wildcard or colon characters. Whitespace,
tabs and literal backslashes remain part of the exact filename through listing,
selection and diff requests. An exact file diff never includes descendant files,
including when a deleted file has been replaced by a directory; Git submodule
entries remain independently readable.
The full-screen history view scrolls its file list independently from the diff,
so long versions keep later files and their Load more action reachable without
moving the selected difference out of view.
Desktop Current Changes also scrolls its file list and selected difference
independently. In short windows, status notices and the review pane can scroll
below the fixed heading without collapsing the pane. Dashboard navigation owns
its own scrolling, so reaching a lower section does not shift the page content.
The shared file browser in Current Changes and History has a draggable divider.
Left/Right resize it; Home/End select its bounds. The browser remembers the
preferred file-list width and clamps it to leave room for the difference without
discarding that preference when the pane narrows. Narrow panes stack the list
above the difference. Resizing preserves the selected file and mounted diff.

Files opens Markdown (`.md`, `.markdown`, todo files) in a formatted `rendered`
presentation; its header switches between **Rendered** and **Markdown** (the
CodeMirror source). `Vibe64SourceMarkdown` converts the current editor text,
including unsaved edits, with `marked` (GFM), and the existing `GithubMarkdown`
component sanitizes that HTML with its DOMPurify allowlist. An AI writes these
files, so the preview loads no image (`images: false`, as lesson text and
teacher notes do): an image would make the browser request any address the file
names. A Markdown image of a project file becomes a link that opens it in the
image preview; any other image shows its alt text, and raw HTML `<img>` is
dropped (`tests/client/sourceEditorMarkdownImages.vitest.js`). Clicks are intercepted: web and mail links open a new tab, and
`markdownDocumentLinkTarget` resolves other links relative to the document
without leaving the source tree. An embedded single-file view (`singleFile`)
keeps Interface/Code, whose presentation its host records.

## Implementation map

- `useVibe64SourceEditor()` composes the session's source editor from four parts
  and returns the members the editor view reads: `useVibe64SourceEditorTree()`
  (directory pages and the selected file's revealed folders),
  `useVibe64SourceEditorFile()` (opening, revalidating and saving the selected
  file), `useVibe64SourceEditorDiscovery()` (Open file and Find in files) and
  `useVibe64SourceEditorExplanations()`. It keeps the session lifecycle: the
  refresh after the agent's work, the switch to another session and the final
  save on unmount.
- `Vibe64SessionSourceEditor` lays out the editor view from its parts:
  `Vibe64SourceEditorHeader` (the file's name, presentation switch and file
  actions), `Vibe64SourceEditorFinder` (Open file and Find in files),
  `Vibe64SourceEditorSidebar` (the file list's toolbar, starred files, find
  results, source tree and dropped uploads), `Vibe64SourceNewFileDialog` and
  `Vibe64SourceEditorSideRail` (a collapsed panel's rail). In it,
  `useVibe64SourceCodeMirror()` owns the CodeMirror view, its theme, languages
  and source-path clicks; `useVibe64SourceFilePresentation()` chooses Interface,
  Code, rendered Markdown or image (a binary image, or an SVG's image view); `useVibe64SourceEditorDownloads()` downloads
  files, asking first about unsaved edits; `useVibe64SourceTreeExpansion()`
  remembers each session's open folders in the browser; and
  `useVibe64SourceExplanationDock()` keeps whether the explanation dock is
  collapsed, once the layout settles moves focus to the control that follows a
  collapse, expand or close, and sends Explain, Retry and a follow-up only
  while the AI is available.
- `Vibe64FileArea` presents every Files area except Repo from its folder
  toolbar (`Vibe64FileAreaToolbar`) and item list (`Vibe64FileAreaListing`).
  `useVibe64FileAreaBrowser()` owns the listing, the open file and their
  refreshes; `useVibe64FileAreaCommands()` the one-at-a-time saves, creates,
  renames and deletes; `useVibe64FileAreaUploads()` dropped and chosen uploads;
  and `useVibe64FileAreaFocus()` where focus returns after a dialog.
- The source-editor service owns explanation cache lookup, helper conversation
  creation and cleanup. `useVibe64SourceEditorExplanations()`, which
  `useVibe64SourceEditor()` composes, owns the selected explanation,
  request generation, streamed messages and acknowledged Close state;
  `Vibe64SourceExplanationPanel` presents the answer, follow-up, cancellation
  and recovery controls; inside a file's Interface it shows the answer through
  `Vibe64SourceExplanationDocument`, which reads it as a document with progress,
  Stop and Retry. An answered cache record does not need a thread id to
  enable its first follow-up. Each explanation owns its manager scope and uses
  the exact captured selection, connection identity and branded execution profile.
  Its cleanup ledger stores scope/native identifiers and profile snapshots, not
  questions, source contents or answers. Ownership is retained before native work
  and before acknowledging new native identifiers. Confirmed deletion removes the
  reference and scope; failure keeps them for explicit Close or session-close retry,
  including after restart. The ledger is in the editor's temporary folder, which
  a session can write, so a close or delete takes the conversation and AI only
  from the owner the helper's own turn kept (`helperExecutions.js`); a reference
  that names only a thread has no kept owner and is retired with no native call,
  never deleting a thread in the session's own agent.
- Source explanations use a lock for their own conversation rather than holding
  the session source lock while awaiting an answer. Source edits, previews and
  other explanations can proceed; a second turn in the same explanation receives
  an explanation-specific busy response. Session renewal admission still applies.
- The existing explanation task map owns an AbortController and completion
  promise per active explanation. Stop, Close and session shutdown abort and await
  that task, including a late native startup. The manager interrupts the current
  native turn; startup or Stop failure remains an error. Successful cancellation
  preserves a stopped answer and its exact turn identity. A delayed Stop response
  still checks the targeted message and native turn before publishing state, so
  it cannot overwrite a newer follow-up or reopen a removed explanation.
  `Vibe64SourceEditorFeature` connects explanation cleanup to terminal session
  shutdown; failed cleanup blocks a successful shutdown acknowledgement. Session
  close tries every recorded explanation, logs each failure with its explanation
  and session, and names the failed helpers with their reasons. An unreadable
  ledger is a coded `vibe64_source_explanation_ledger_invalid` error that leaves
  the file unchanged; other session-close steps still run.
- `runSessionWorkOperation()` admits each Current Changes, file-diff, work-state,
  or update-check request as one managed job. Canonical Save uses one managed
  checkpoint-and-summary job before commit naming and one managed
  publish-and-reconcile transaction under the project source lock.
  `sessionWorkOperationCommand.js` performs each operation's exact Git work
  inside its admitted child instead of paying managed-host admission cost for
  every individual Git command; `sessionWorkOperations.js` holds the operations
  it runs and the answer it writes. It loads the Genesis compiler only for Save,
  so update checks and other inspections avoid that compiler startup cost, and
  it loads neither a logger nor the kernel's server runtime: Git's command-line
  parser has its own module (`gitInvocation.js`), and its refusals are the
  kernel's `AppError` from its errors subpath, so the child starts on 60
  modules instead of 122.
- `refreshWorkState(observedWork)` accepts the complete work-state snapshot
  already returned by Current Changes. The runtime host also projects Save and
  Update task events directly from the mounted realtime session, so visible
  progress does not wait for repository inspection behind an active source
  lock.
- Current Changes calculates its initial selected-file difference inside the
  file-list managed job, reusing that job's exact worktree tree instead of
  admitting and scanning the worktree a second time.
- Concurrent update checks for one session share the same exact server
  operation, and repeated repository refresh events collapse into one bounded
  follow-up Current Changes inspection.
- History validates its pinned Git snapshot once per files or diff request. When
  that exact commit is selected, its object resolution is reused; older selected
  commits still receive their own resolution and reachability checks.
- A history page's cursor holds the pinned snapshot and the first version of the
  next page, and that page's log starts there: a page costs its own size, never
  a walk past the pages before it.

Firebase Cloud Messaging uses the shared service-account credential mode. The
form stores a reference to private JSON and an explicit target project ID.
Server/native mode needs no browser fields; web-push mode requires public API
key, app ID and VAPID key. Switching back removes those three fields. Adding
this provider does not create an OAuth registration or callback. Saving still
only writes the session's text configuration; provider verification and
notification sending are separate application-runtime operations.


Salesforce stores the environment and matching My Domain URL alongside ordinary
client and secret/callback references. Production includes Developer Edition;
Sandbox requires its sandbox domain. Invalid URLs and mismatched environments
cannot be saved. Shared, individual and assistant ownership use the same form,
with explicit API/refresh permissions. Saving remains a source-file operation;
OAuth consent and org API access are verified by the application's runtime.

Google Ads uses project-owned Web OAuth and an optional manager customer ID;
Google Cloud API access approval belongs to the account owner. The public editor's
GoogleAdsSearchPanel edits `extensions.googleAdsSearch[integrationId]` separately
from OAuth settings, preserving consent when campaign copy changes. Shared-account
owners can discover accounts/goals, prepare a Search plan, validate it, create it
paused and separately review launch, pause and bounded reports. Existing
integrationSetupCommand owns the `ads-*` transport and rejects unexpected display
fields; the generated application's command owns all provider requests, refresh,
authorization and credentials. JSKIT supplies the reusable Search service; other
frameworks implement the same portable JSON/Env and documented command contract.
Conversion tag snippets display as text and are installed by the app's own consent
and tracking implementation. Billing, website and advertiser readiness remain
manual confirmations. Current editor management uses development Env, which may
connect to a real Ads account. No account provisioning, PMax/Demand Gen, automatic
coding-assistant tools, host registration or advertising gateway is added.

LinkedIn saves its confidential Web OAuth references and the four captured
permission choices. OpenID and profile are required by shared configuration
validation and shown checked/disabled in the shared fields; email and member
publishing are optional and initially off. The same file supports shared,
per-user and assistant ownership. Its JSKIT runtime reads member
userinfo, accepts missing optional email fields, and requires reconnect at
ordinary access expiry unless LinkedIn supplied an approved refresh grant.
Approved text publishing derives the author from the connected member and needs
the publishing grant; media/organization publishing and application login remain
outside this adapter. Token refresh cannot expand granted permissions. Saving the form
does not perform consent or activate a managed gateway.

X (Twitter) stores an app-only bearer-token reference for shared or assistant
access, with no OAuth registration or permission fields. Its setup explains
that a real public username is required for runtime verification. The runtime
reads public profiles, post pages and recent search with author/media expansions,
while preserving large string IDs and explicit query pagination; this
credential does not authenticate individual app users or authorize posting.
Saving remains a text-file edit. The application owns its token, query permissions,
attribution and display; Vibe64 does not allocate managed tokens.

Self-hosted WordPress retains its site URL, username and Application Password
reference. Inline guidance now distinguishes successful account verification
from WordPress capabilities needed to edit, publish or trash content. The
application runtime can read/create/update/trash posts and pages; creation
defaults to draft, updates preserve omitted fields and trash cannot force permanent
deletion. The app owns review decisions and resource authorization. Media operations
include metadata reads/edits, bounded multipart uploads and explicitly confirmed
permanent deletion. User operations include reads, creation with explicit roles,
profile updates and permanent deletion with a replacement author. WordPress
capabilities remain authoritative. Uploads and follow-up content writes are
separate actions; failures do not trigger retries or automatic cleanup. No
WordPress.com behavior changes.

TikTok's form labels its OAuth identifier Client key and keeps the secret and
static HTTPS callback as backend references. Basic profile permission is required;
profile details, statistics and video metadata permissions are optional. Shared,
individual and assistant ownership edit the same portable file. Its JSKIT runtime
verifies the creator, rotates refresh tokens and reads explicit video pages;
declined optional permissions remain unavailable. Saving does not perform consent,
post videos, create application login or activate a managed registration.

Wix stores an account ID and API-key reference for shared or assistant ownership.
The form validates these with the same JSKIT schema used by CLI consumers and
preserves them across reload. Its runtime reads explicit site pages under that
account credential. It has no callback or per-user OAuth registration, and saving
does not create, publish or change a Wix site.

Snowflake stores an account URL, optional role, exact warehouse/database/schema
defaults and confidential OAuth registration
references in the same text file. Editing the role updates its required OAuth
permission; clearing it restores default-role access with refresh selected.
Shared, per-user and assistant ownership survive reload with the exact settings.
The runtime lists bounded database metadata pages and supports parameterized SQL,
explicit polling/partitions/cancellation and warehouse create/resize/resume/suspend/delete.
It sends the configured role and requires new consent after account or role changes.
The application owns query, handle and warehouse authorization. Defaults do not
restrict resource access; Snowflake grants do. Inline instructions explain registration
SQL, Env references, data and warehouse privileges, callback changes and billing.
Registration provisioning belongs to the target Snowflake account; saving the
form neither provisions it nor runs SQL. Managed assignment remains unfinished.

Gemini Enterprise stores the project ID, location and engine ID with Google OAuth
registration references. The location selector supports global, US and EU engines;
CLI configuration uses the same validation. Shared or assistant ownership and all
fields survive reload without rewriting other providers or extensions. The runtime
checks engine metadata and searches explicit document pages as the connected
Google account. Search/source permissions remain separate from metadata access;
this initial fragment provides no app-user Google identity or managed gateway.
Saving configuration does not provision Google resources or retrieve documents.

Workday stores the REST API, token and authorization endpoints for the same tenant
with confidential registration references. The authorization host may differ from
the API host. Only personal account ownership is available, and permissions are
configured as functional areas in Workday rather than selectable URL scopes.
The editor and CLI reject mismatched tenant endpoints and preserve all fields on
reload. The runtime checks the connected worker and reads Staffing v7 pages;
Workday domain permissions determine visible records. Saving does not contact
the tenant, create a registration or implement application login. The managed
gateway remains unfinished.

Shopify accepts the permanent myshopify.com store domain and either an installed
organization app's client ID/secret reference or an existing Admin API token
reference. An organization grant has no callback field. New registrations use
the provider's declared first grant type, so service-only providers start with a
usable credential shape. The Shopify runtime reads and changes individual products
through the pinned GraphQL API; saving configuration makes no provider requests.

Its shared Assistant permissions panel stores access enablement, a default and
all captured per-action choices in `assistantPolicy`, outside credential settings.
Changing Manage all permissions clears individual overrides. Disabled access
disables the permission selectors while preserving their values; re-enabling and
file reload restore them. Normal Shopify scopes remain separate. The CLI uses the
same strict policy validation, and policy changes do not invalidate the store grant.

An application composes assistant tools with the shared runtime's assistant
execution mode. The existing host authorization callback owns real approvals;
the runtime requires an explicit approved result for Ask each time and denies
Never allow. The editor's actual Connect/approval journey, workspace-level
availability, store creation/claiming, other merchant consent and the remaining
variant/discount operations are not implemented by this configuration panel.

Wiz stores a service-account client ID/secret reference, a token endpoint,
optional comma-separated CI/CD policy names and a BLOCK/AUDIT/DISABLED findings
filter. Its client-credentials registration has no callback. Shared validation
rejects invalid policy lists and raw secrets; clearing policies restores tenant
defaults. Both captured endpoints round-trip, while the form explains that Auth0
execution still needs a compatible runner. The JSKIT scanner runs an installed
Wiz v1 CLI on a host-authorised source snapshot and returns its revision, policy
verdict and report. The editor does not execute scans from this form. Workspace
access, scan scheduling, security findings and managed assignment remain host
work, separate from the coding-agent implementation.

## Application-owned integration setup declaration

The public Genesis boundary inspects the opaque `Integration setup` Stack
section as `vibe64.integration-setup.v1`. It accepts exactly one command:

```markdown
## Integration setup

- Command with `nodejs` in `.`: `node` `scripts/integrations.js`
```

An application using another framework declares its own executable and arguments.
The parser preserves exact argv, validates runtime identifiers and relative paths,
and computes an operation hash. Missing setup or `- Nothing.` is unconfigured;
conflicting inspection diagnostics block it. Inspection executes no command.
The command adapter implements bounded capture through the existing execution
service. The project-scoped POST route
`/sessions/:sessionId/integrations/:integrationId/setup` accepts operation,
attempt ID, verification inputs and an optional editor setup-request association.
That association contains the originating turn, request fingerprint and current
configuration hash. Authenticated request context supplies the actor; body actor
fields are ignored. Session and integration selection come from
route parameters; the server selects the development environment. The service
validates the request and inspects configuration, the declared command and runtime
availability under the source lock before preparing Env. Missing setup, invalid
selection and a busy source therefore do not provision resources. Env preparation
uses the project service outside that lock; the service then reacquires the lock
and repeats inspection before executing the application command. Missing declarations remain
unconfigured. Personal account connect/cancel/disconnect belongs to the
application and is refused here.
When an editor request is supplied, the service checks its saved slot/request
identity and configuration hash both before Env preparation
and before command execution. An already-decided request cannot run another connect command. Status can reread
the application's live state and return the original saved decision. A connected result must include an application verification timestamp
before the session store records completion. A concurrent Skip remains Skipped.
A newly completed decision publishes a session refresh through the existing
core publisher; status restoration emits nothing. The event contains no provider
result or credential metadata. The association never enters the application command protocol, and this operation
does not deliver an assistant continuation. The Configure card supplies this association through the route. The shared
Integrations model attaches it only to the matching development slot and session,
never staging. A returned decision reloads the conversation. Subsequent
explicit account reconnection omits a decided request association.
Connecting or checking an application integration, and dismissing its saved chat
request, do not invoke AI and do not require access to the chat's personal model.
Project access and the separate owner gates for payments, advertising and OAuth
client registration still apply. AI preparation buttons only fill the main-chat
draft; the selected chat mode resolves the person's permitted model when sent.

`runApplicationIntegrationSetup` also accepts a host-selected release source root
and private Env-file reference. It reuses the same file policy, provider
configuration checks, Genesis operation inspection and bounded command protocol.
With the host-selected release Env file, it explicitly reads the artifact
directory through Genesis 1.7.7’s directory inspection mode. Published artifacts
need no Git metadata and never resolve to a containing repository. Development
inspection retains its ordinary Git discovery and trust checks.
After the command returns, it rereads the configuration and rejects a changed
file with a conflict response. This catches external CLI edits and command-owned
source edits that bypass the editor lock; it never repeats the command to recover.
It does not select a deployment, read session state or prepare development Env.
The calling application owns release selection and coordination for the entire call.
`readApplicationIntegrations` supplies the same validated file snapshot to a
release reader and the development form. An absent file yields an empty
configuration; malformed or unsafe source is still rejected. A staging release
may expose that snapshot through its own project routes.

A host-supplied staging API path (`stagingIntegrationsApiPath`) enables the
shared panel's Development and Staging selector. Staging configuration is
read-only and names its release;
the command body carries that release ID, including status after cancellation.
Staging operations require the host's owner flag and do not depend on a
development session or its suspended source operations. The server independently
authorizes them. Returning to Development restores its tab-memory draft. The
chosen environment and slot are remembered per project; live connection state
is reread. Release changes invalidate old command responses and dismiss dialogs.
Every setup request requires its selected slot to exist in the current configuration;
a release that removes that slot clears its displayed connection without probing it.
Staging Env links lead to the host's page at `/dashboard/staging` with no
development prefill, its plain Open Staging Env to the Staging Env card
(`#staging-env`); the panel names that page as its Dashboard link does
(`dashboardSectionLabel`) and explains that Env changes must be published to
staging to affect the running staging release.

The Integrations panel checks saved shared-account configuration through this
route and displays application-reported state. Unsaved configuration cannot
connect. Pending consent opens in a separate provider tab and can be checked or
cancelled; cancellation refreshes status so an older grant remains visible.
If that status read fails, the panel retains the cancelled result and reports
the failure. Check connection can recover the existing grant without starting
another consent attempt. The focused client cancellation fixture covers both
the successful refresh and failed-read recovery; it does not perform live consent.
After failed key-based re-verification of an existing account, the panel rereads
application status while preserving the verification error. This lets an Env
credential replacement report Reconnect required instead of inheriting the old
key's Connected label. The recovery read does not complete a chat setup request
or make another Connect call. If status also fails, the original error remains.
Selecting a saved connection after reload checks the application again. Results
from a chat-associated Connect first recover application status under the same
source write lock used to start consent. A surviving pending attempt is returned
without another Connect call; an already verified connection can complete the
request. Disconnected or reconnect-required state proceeds to Connect. Missing
setup or incomplete bindings remain actionable setup guidance. Ordinary account
management without a chat request keeps its explicit reconnect behavior. Results
from a different session, integration or configuration revision are ignored.
Disconnect requires confirmation and keeps configuration. Individual-user
configuration explains that connection belongs to the application's own screen.

Focused service tests exercise the real Genesis inspector with a controlled
command runner: exact source, argv, runtime and Env; unchanged configuration;
staging/personal-account rejection; missing integration/declaration; and source
lock refusal, with no Env preparation for refused requests. A configuration change
to personal ownership during Env preparation prevents command execution. Route tests prove that request-body executable, Env, source path,
and session overrides are not forwarded. These are fixture checks, not proof of
a live provider connection.

Sources: `packages/vibe64-genesis/src/server/integrationSetup.js`,
`packages/vibe64-genesis/src/server/index.js`, and
`tests/server/vibe64IntegrationSetup.unit.test.js`.

The adapter uses `vibe64.integration-setup.command.v1`: one JSON object on stdin
with `protocol`, `requestId`, `operation` and `integrationId`. Operations are
`status`, `connect`, `cancel` and `disconnect`. Connect may include provider
`verificationInput`; cancel requires `attemptId`. The caller resolves and
checks project access, source, runtimes and environment before invocation. The
application command runs as its authorized setup operator; it must not interpret
an editor user ID as an application user. Individual end-user consent uses the
application's own authenticated routes.

One JSON response echoes `protocol` and `requestId` and reports a known `status`.
Optional metadata is limited to `grantedScopes`, `verifiedAt`, `callbackUrl` and
`accountLabel`. The last is bounded, escaped display text from a verified
provider response, available only for connected or reconnect-required status.
It does not identify the application's authenticated user or grant permissions.
Pending consent includes `authorizationUrl`, `attemptId` and `expiresAt`. The
application persists that attempt and completes its own HTTP callback. Returning
pending must not keep the command waiting for browser consent. Status can return
the same pending attempt after navigation; cancellation uses its exact ID.

Responses are capped at 32 KiB; commands have a 30-second bound. Unexpected
fields, invalid metadata and mismatched responses fail. Failed command output
and execution exceptions are not returned to the browser. Tokens remain in the
application store. Disconnect reports disconnected; cancel reports cancelled
without claiming the previous live grant was removed. The editor must refresh
status after cancellation to display any preserved connection.

Sources: `packages/vibe64-source-editor/src/server/integrationSetupCommand.js`
and `tests/server/vibe64IntegrationSetupCommand.unit.test.js`.


Connection UI evidence: two `integrations.spec.ts` browser tests run the
connection flows once each, at the compact width, where the form is most
crowded. `responsive` runs Google Calendar's setup issues, pending consent
restored after a reload, cancel/status recovery, connected status, reconnect and
confirmed disconnection; `responsive-tokens` runs Resend's missing credential,
verification failure, retry and reconnect. Each checks the medium and expanded
widths in place: whenever the form shows something new, every control shown is
usable in that width's own layout (`expectUsableAtOtherWidths`). They pin the
files their flows leave (`tests/e2e/support/integration-calendar-flow.ts`), from
which most other provider tests start instead of repeating the flows. A few
start otherwise: `calendar` runs the calendar flow itself from an empty source;
`google-ads-search`, `analytics`, `bigquery` and `aws-s3` start from no file;
and `aws-athena`, `shopify-token`, `slack-user` and
`microsoft-documents-powerpoint` start from the file their paired test pins
(`tests/e2e/support/integration-seams.ts`). The comment above the start in
`integrations.spec.ts` says which file each test starts from. Provider setup
responses are controlled fixtures; the tests use the source service for
configuration persistence. This does not prove application command
implementation, live authorization or staging execution.


Callback setup consumes optional `dashboardContext.stagingPublicUrl` from the
host. `src/lib/integrationCallbackUrl.js` accepts an application origin and the
provider's suggested callback path, or the registration-specific convention.
It does not derive an origin from the editor location. A user may edit the
suggestion. Set callback in Env navigates with public `prefillKey`/`prefillValue`
parameters; `EnvPanel.vue` fills its normal Add form without writing. Saving uses
its existing environment/session-scoped command. The suggestion is not evidence
of an implemented callback or a registered provider redirect URL.

The callback Copy action uses the browser clipboard and reports failure without
claiming success. Env's prefilled form detects a present record using the existing
Env resource and labels the action Replace value. It does not save on navigation;
the normal explicit command remains the only writer.

`packages/vibe64-source-editor/docs/application-integration-setup.md` documents the application-owned command
and callback contract for JavaScript and Laravel applications. It describes the
same inputs and outputs without installing PHP code in JSKIT or inferring a
framework command. The examples require application implementation and do not
claim staging setup support.


Configured OAuth client secrets and API-key/service-account references offer a
Set credential in Env link. It selects the exact referenced Env key and a blank
masked secret field; users explicitly save through the existing development Env
operation. Secret navigation never accepts a credential value from query input.
Unsaved integration configuration must be saved before this handoff.
Staging setup guidance explicitly maps credential/callback Env steps to
Open Staging Env, the staging app's environment.


The editor remembers integration selection and catalogue search separately for
each project/session through its existing browser-storage utility. Returning from
Env or reloading restores that selection; connection status is requested from the
application again, never restored as a saved Connected claim. Configuration and
credentials are not stored with this navigation preference. Session navigation retains unsaved configuration drafts in tab memory, keyed
by the session API path. Returning restores the draft and compares its baseline
with the current file; late save/reload results remain scoped to their request.
An assistant-operation busy response preserves the editable draft and allows
Save to be retried. Only a changed file or a concurrently created configuration
requires reloading before saving.
Drafts are not written to browser storage. Page unload prompts when a draft is
unsaved because a full reload would discard that memory.

While provider consent is pending, returning focus or making the editor tab
visible rechecks the application's status. Hidden/inactive views and unsaved
configuration do not run this check, and disposal removes the event listeners.
Returning from a provider does not itself prove success; a failed check retains
the pending attempt with its error and retry action. Connected accounts do not
trigger this pending-consent refresh on every focus event.

Connected accounts expose Reconnect for OAuth and Verify again for other
credential methods through the same Connect operation. Required verification
inputs remain available for the new check. Cancelling OAuth replacement asks
the application for status again, so a preserved prior grant remains Connected.
Key verification uses current Env credentials; a failed check preserves the
last verification record and displays its error, not an assertion that the
new key works or that an overwritten key has been restored.

Disconnect confirms removal of this project's development connection and pending
consent. Both confirmation and disconnected status distinguish this local action
from provider-side revocation. Configuration and Env remain; the provider's own
revocation controls can affect other apps sharing that registration or key.
Changing the selected integration or project/session context dismisses pending
discard, removal and disconnect confirmations so they cannot target another
account. Callback overrides and copy feedback reset with that context.


The setup result accepts only fixed `credentials-missing` and `callback-invalid`
issue codes on an unconfigured result. The panel supplies actionable text for
those settings problems, distinct from a missing application command. Arbitrary
issue strings and issue codes attached to Connected results are rejected by the
command adapter; raw execution failures remain redacted.

The compact integration browser fixture covers Google missing-credential and
invalid-callback guidance plus Resend missing-key guidance, followed by recovery
into the existing connection flow. These checks use controlled app-operation
responses; they do not establish real provider consent.

The development connection panel labels granted permissions using the selected
provider's metadata, retaining unrecognized scope identifiers verbatim. Its
last-verified timestamp comes from the application's status result; checking
local readiness does not imply a new provider verification. Missing timestamps
are omitted. Requested permissions remain in the separate configuration form.

When an application reports missing integration setup code, Prepare setup request
uses the existing session composer prefill operation to append a framework-neutral
request to the current draft. The user reviews and sends it normally. Only the
saved integration identifier/provider are included, never credential values.
The action follows assistant access and source-operation availability and is
unavailable with unsaved configuration. This is a composer handoff, not an
automatically submitted setup task or a completed chat-card lifecycle.

Callback setup displays the application's reported callback separately from the
suggested URL. Each has an explicit Copy action. When they differ, the screen
explains the required Env and provider redirect update; it does not overwrite
the configured URL or claim that the provider already accepts the suggestion.

Amplitude and Atlassian setup display a manual OAuth client registration request
before a Client ID is available. Provider metadata owns the registration endpoint;
Amplitude selects its US/EU endpoint from the form's region. The read-only JSON
uses the project name, suggested callback and currently selected permissions.
Miro uses the same registration-request panel for its MCP client endpoint,
with the selected board/identity scopes and exact application callback. Inline
instructions distinguish MCP registration from REST API apps, explain Env
credential handoff and team selection, and keep discovery separate from tool use.

Copy actions copy only public registration metadata and never submit a provider
request. Missing callback input leaves the request empty. Instructions map the
successful response's client_id to Client ID and client_secret to the project's
existing Env reference. The application still owns registration and consent;
the ordinary Prepare setup request action does not perform registration.

Individual-account configuration offers a reviewed request for the application's
own authenticated account connection screens. It requires user-derived grant
ownership and keeps app login separate. Saving this mode and preparing its draft
do not invoke the shared account setup command or connect the builder's account.

Teams exposes required team/channel/profile reads, selected optional channel
send and all-user-profile reads, and optional channel-message read and chat
read/write. Its inline guide covers Entra registration, Web callback and Env,
explains how to clear optional permissions, and distinguishes granted permissions
from the corresponding channel/chat operations implemented by the runtime.

Providers may describe text inputs needed for their verification operation.
The connection panel renders these inputs before connect/reconnect and sends
them only with Connect. Values remain in tab memory by session and integration,
including navigation away and back; they are not configuration or Env values.
The application validates them before provider consent or requests. Sheets,
Docs and Slides supply their document identifier fields through provider metadata.
SharePoint supplies its site-search term. Its permission form includes required
site/profile reads, initially selected optional site write and file read, and
optional site manage, full control and file write. Inline instructions explain
how to clear optional permissions for search-only use, register a Web callback
and transfer secret Value through Env. It accepts organizational accounts only;
site-write consent enables the documented file/list operations, while extra scopes
do not add site provisioning or administration.

PostHog supplies its flag-evaluation identity, Maps its geocoding address and X its public
username. Maps and X explain potential provider charges beside their check input.
Connect remains unavailable while a required verification input is blank. The
application validates the supplied value; the editor checks only its presence.

Callback setup shows a missing-address explanation when it cannot suggest a
URL. The person can enter the full application callback explicitly. Suggested
values remain separate from the app-reported configured callback, and moving
to Env never overwrites a saved value without an explicit save/replacement.

The callback form follows changes to its supplied application origin until the
person types an override. Later origin changes preserve that override and never
rewrite the saved Env reference. The mismatch guidance calls out provider redirect
updates and possible reconnection. A focused form-state fixture covers these
transitions, including a missing origin; it does not claim host URL selection
or provider callback reachability.

Staging integration credential and callback links carry the same draft-prefill
parameters as development links to the host's Staging Env page. Credentials
carry only the key and secret flag; callback suggestions can include the public
URL. Each Env page owns the explicit save operation.

Provider setting metadata can identify additional Env credentials. The integration
panel provides an Env shortcut for each configured reference as well as the
primary credential. Algolia uses this for its optional frontend search key, with
a publication notice. Values remain in Env; clearing the optional reference
removes its shortcut, without deleting the Env value.
AWS connections use the same metadata for access key ID and optional session
token shortcuts alongside the secret access key. All three point to the selected
project's Env entries; the integration file contains only their references.


Canva setup renders a public client metadata document through the catalog's
existing metadata builder. The current client URL, display name and callback
suggestion feed a read-only JSON field and copy action. Invalid or incomplete
inputs show guidance instead of a usable document. The application owns hosting
the JSON and obtaining callback approval; the editor neither publishes the
metadata nor automatically attaches assistant tools.

Notion configuration distinguishes Application data (REST) from Hosted assistant
tools (MCP). The shared provider settings constrain authentication and account
modes; changing credential family creates a fresh registration. Setup text may
resolve from settings before the authentication-specific fallback, so MCP
registration instructions do not show REST client setup. Runtime and form
compilation are fixture-checked; the controlled browser journey verifies all
three modes, their guide links, saved settings and connection lifecycle.

Connection lifecycle commands suppress the generic success snackbar because
the panel already displays their resulting connection state. This includes
automatic status reads; they no longer show “Completed.” on opening or
refreshing an integration. **Save configuration** suppresses it too: the
footer already says the configuration matches `integrations.json`, and the
message covered the Save button at the bottom end for its five seconds.
**Register client and connect** suppresses it as well: Client ID shows the
registered client, and on a narrow screen the message covered Save, the next
step, staying while the pointer rested on it.
Error feedback remains enabled. Provider setup
links can resolve from connection settings before the existing authentication
fallback, so Notion links to the internal, public or MCP guide as appropriate.


Pipedrive uses the shared API-token and project-owned OAuth configuration forms.
Each mode supplies six inline setup instructions and its own official guide
link. OAuth guidance explains Developer Hub registration, the single project
callback, Env secrets and private-app draft/live installation limits. The
JSKIT runtime retains the provider-returned company API address privately with
each grant; it is not a shared project setting. Controlled browser checks cover
both credential modes, errors, cancellation, reconnect, disconnect and reload.


New integrations select all required permissions as well as recommended ones.
Required checkboxes remain disabled so users cannot clear permissions the
provider adapter needs for verification. Oura's daily permission is required:
its provider would otherwise interpret an omitted scope parameter as all scopes.
The application still respects permissions declined during provider consent.


Oura's per-user configuration provides the app-user wiring request, Client ID,
secret/callback Env links and six inline setup steps. Consent happens in the
application account screen, not the editor. The controlled browser review
verifies that boundary, required daily permission and registration reload;
the JSKIT runtime tests independently verify consent and refresh behavior.

Paddle's project configuration exposes sandbox/live selection, its backend Env
key reference, six inline credential steps and the captured assistant permission
categories. The rendered review covers failed credential verification, retry,
disconnect and persistence of the environment and webhook policy after reload.
These controls configure the app's merchant connection; they do not provision
merchant accounts or certify live payment readiness.


### Payment declarations

The Stripe/Paddle integration detail renders `PaymentConfigurationPanel.vue`.
It edits `extensions.payments` in the same integration draft and preserves the
existing Save/conflict/navigation lifecycle. Shared payment schema validation
runs before client submission and in source-editor Save. Env buttons navigate
to the existing Env editor; no payment secret is put in the declaration. The
host's application address supplies suggested billing/webhook URLs. These
screens do not execute payment operations or mark checkout ready. Paddle has a
separate public client-token Env reference and entry action; its inline steps
explain that this browser token is distinct from the private backend API key.

Sources: `src/components/studio/PaymentConfigurationPanel.vue`,
`src/components/studio/IntegrationsPanel.vue`,
`src/composables/useVibe64Integrations.js`,
`packages/vibe64-source-editor/src/server/integrations.js`


Payment preview/publication uses the existing Integration setup command runner.
The request adds an explicit payment environment and publication review ID;
response parsing accepts only bounded catalogue display fields. Source-editor
preflight validates the saved payment binding, requires owner access and checks
the returned merchant ID. The existing post-command source hash check remains.
`useVibe64Integrations` keeps reviews separate from account-connection state,
clears them when selection/source changes, and never retries publication on
failure. `PaymentConfigurationPanel` displays changes and requires publication
confirmation. Development controls only are exposed in this increment.

Sources: `packages/vibe64-source-editor/src/server/integrationSetupCommand.js`,
`packages/vibe64-source-editor/docs/application-integration-setup.md`

Native Laravel application guidance is documented in
`packages/vibe64-source-editor/docs/application-payments-laravel.md`; it defines app-owned configuration,
provider composition and conformance requirements without a PHP implementation
in the JavaScript framework. Native runtime conformance is not yet established.

Payment catalogue setup also offers a draft action under the existing assistant
and owner controls. `IntegrationsPanel` adds saved payment requirements and imports
the public `application-integration-setup.md` and `application-payments-laravel.md`
as text; those canonical documents travel in the draft rather than being assumed
to exist in the app. Payment schema, semantics and conformance examples come from
the canonical static payments-core package exports and are included for every
framework. They are data and instructions, not a requirement for Laravel to run
JavaScript. The draft asks for customer-scoped provider history with separate
authorization and preserves invoice/transaction distinctions. The action is disabled for dirty,
busy or staging state. `PaymentConfigurationPanel` emits `prepare`; the parent
uses the existing `requestAssistantDraft` boundary and never sends automatically.
Stripe setup instructions include failed-payment/action-required invoice events.

The payment branch of `integrationSetupCommand.js` accepts `payments-readiness`
with the same environment and owner checks as catalogue management. Its result
requires all nine bounded check identities and rejects an overall approval flag.
`useVibe64Integrations` stores it as the current payment result;
`PaymentConfigurationPanel` renders the check statuses and explanations. A new
readiness report replaces a catalogue review, so publication requires previewing
again. Application-owned evidence and JSKIT/native composition are specified in
`packages/vibe64-source-editor/docs/application-integration-setup.md` and included in the payment setup draft.

Catalogue recovery uses the existing payment management command and owner/scope
checks. The parser requires a bounded pendingOperation display record for pending
reviews and validates payments-recover reviewId/providerId inputs. The payment
panel confirms merchant, environment, pending action and object ID. The app must
verify evidence and return a fresh review; the UI does not save provider mappings
itself. The public operation guide includes both JSKIT composition and native
Laravel requirements for this same recovery contract.

Payment management also works against a host-selected staging release, while
its configuration stays read-only. The owner reviews its catalogue using that
release's environment; a release change discards previous reviews and results.

The application-command parser accepts a bounded `payments-history` page for an
explicit billing subject and collection. It rejects mismatched subject/environment,
extra fields, numeric monetary totals and oversized pages. App authorization and
customer mapping remain mandatory. The existing setup routes forward subject, collection and page cursor. The
payment panel uses the shared command owner to request history, hides results
when the selection changes and displays a skeleton while requesting a page.
The app remains the customer-data and authorization owner.

Billing-history load failures render inside the reserved results area, with
retry through the existing view action, rather than inserting an error above
the catalogue. Starting a new read clears old results; the selected account and
collection must match before any returned rows are displayed.

The dashboard section shell renders its content slot once at a stable location.
Compact navigation uses a Vuetify select over the same route links; changing
viewport width only replaces navigation controls, not the active form.

Payment configuration shows field-specific repair instructions for invalid
merchant bindings and missing Paddle token or tax category. The shared payment
validator supplies these errors; the editor does not duplicate provider validation.

Integration implementation drafts include the selected provider setup steps and
guide URL from the same definition used by the setup screen, including its
settings/authentication-specific variant. They do not copy secret values.

Stripe and Paddle payment-event/checkout steps are public provider metadata
(`paymentSetup`), consumed by both the payment form and implementation draft.
The editor does not maintain a separate copy of those instructions.

S3's provider metadata requires read access in both configuration validation and
the permission controls. Its inline instructions name the project's Env handoff,
Connect action, browser CORS setup and temporary-credential renewal. The editor
uses that shared metadata rather than defining AWS permissions itself.


Amplitude setup can register a new confidential OAuth client at its selected US
or EU authority. The workspace owner explicitly supplies the application callback
and permissions. The existing registration action saves the client secret,
callback and recovery ID in development Env before saving the public client ID
in project configuration, then starts the application’s connection command.
Existing Env values are preserved, and uncertain registration or local-save
failures require inspection before retrying. This does not attach Amplitude
tools to the editor’s coding assistant.

Atlassian uses the same explicit project OAuth registration operation as Amplitude.
Its button uses the fixed Rovo MCP v2 registration authority and selected product
permissions, then saves only references/client ID in configuration and credentials
in development Env. Owner, file-hash, unshared-registration and existing-Env checks
apply before a provider request. Ambiguous results require operator review before
retry. Manual registration remains available. No editor tool attachment is added.


Tally's app-owned runtime creates draft forms, reads and updates native blocks
and status, and reads paginated submissions as well as form metadata.
Verification only lists forms; reading answers is an explicit application action.
The app authorizes each form, joins questions and answers and owns retention or
import deduplication. Public Vibe64 continues to store only text/Env setup.


Telegram provides app-owned plain text sending, chat actions and explicit update
polling in addition to bot verification. Verification does not consume updates.
The app owns its bot, chat authorization, single polling worker, durable offset
and deduplication/recovery; no Vibe64 host runs that worker.

Confidence Flags and Confidence Exp reuse the project OAuth registration action.
The owner registers against the fixed Confidence MCP authority; the client ID
is saved in configuration and the secret/callback/recovery ID in development
Env. Existing values and uncertain-registration safeguards remain enforced.
Consent and callback execution belong to the application; this does not attach
Confidence tools to the Vibe64 coding assistant.


Sanity's builder-context connector supports explicit OAuth client registration
and account consent in addition to API-token credentials. The existing registration
action uses Sanity's fixed MCP authority, saves credentials in development Env
and starts the application's setup command. Owner, source-hash, unshared-client
and existing-Env checks apply; uncertain results require inspection before retry. The public editor edits
the same app-owned client/secret/callback Env contract. No generated-app login or
central Vibe64 registration is introduced. Assistant attachment remains deferred;
the host must authorize project/dataset/tool arguments when explicitly wired.

Granola OAuth uses the same explicit project-owned client registration action.
It invokes the existing JSKIT Granola helper at its fixed authority, saves the
client ID to project configuration and secret/callback/recovery ID to development
Env, then starts the app-owned connection command. API-key mode remains separate.
Neither flow attaches Granola tools to Vibe64 coding assistants.
Granola scope choices are method-specific: API keys expose no OAuth identity
permissions; entering OAuth selects its recommended identity/refresh choices.
Shared configuration validation rejects OAuth-only permissions in API-key mode.

Hex uses the same explicit OAuth registration action, selecting its fixed
Standard/Europe/HIPAA authority from the saved endpoint settings. Returned secrets
use development Env and client IDs use project configuration; the generated host
owns consent, tool policy and execution. No notebook UI or coding-assistant
attachment is provided by registration.

HeyGen uses the same explicit project registration action at its fixed MCP
authority. API-key profile/voice reads expose no OAuth identity scopes. MCP
media tools consume the connected account plan; the app/host owns per-tool
approval, polling and rendering. Registration does not attach editor tools.

SharePoint uses its project grant for library/folder browsing, temporary file
download links, bounded uploads and scalar list-item edits. File transfer reuses
the OneDrive Graph implementation. List updates require ETags and surface conflicts;
site-collection creation, complex field editors and admin tooling remain excluded.

Teams now reads channels, messages/replies and existing chats and sends plain text
through the selected delegated grants. Inline guidance requires app approval and
separate read/send consent. Team/chat creation, membership administration, message
editing, attachments and meeting bots remain excluded.

Miro and n8n setup explicitly separate a configured MCP connection from deferred automatic coding-chat attachment. Existing project-owned MCP calls can return authorized board or workflow results to a wired host; no embedded board/workflow designer is provided.

Notion Application data setup describes page/block reads, data-source queries and bounded page/property/block writes, with separate Read/Insert/Update content capabilities and page sharing. Hosted MCP remains a distinct credential family; automatic editor attachment is deferred. JSKIT runtime and native-framework composition use project-owned configuration and Env.

Oura setup includes optional heart-rate permission alongside per-user daily data. Sleep/readiness/activity and separately consented heart-rate operations use explicit pagination; the application owns charts and synchronization. No health-data gateway is introduced.

Perplexity setup points to the app-owned native-client answer/stream recipe using the existing saved slot and private Env reference. Vibe64 edits configuration; the application authorizes requests, owns the SDK/rendering/budgets and pays the provider directly. No inference gateway or second credential copy is added.

Pipedrive supports ordinary CRM record reads and basic create/update operations. API-token users supply the company subdomain; OAuth always uses its consent-bound company address. Setup explains registration-side CRM permissions and separate app authorization. Pipeline administration and a full CRM dashboard are outside this connector.

Replicate setup explains model API inputs, explicit paid prediction submission, polling/cancellation and output retention. The project owns the token in Env, job ownership and media presentation; the editor does not execute models or provide a media studio.

Resend setup explains Full-access key storage in project Env, DNS-verified senders, opted-in contact segments, HTML unsubscribe links and draft review before explicit broadcast sending. The generated app owns contacts, templates, recipient authorization and delivery UI; public Vibe64 provides configuration, not a shared mail service. Transactional recovery composition retains its application-owned idempotency key.

The Integrations catalog groups available services by editor-owned categories,
with counts and collapsible groups. Search matches service names, descriptions
and category titles, exposes matching groups and omits empty ones. Clearing search
restores the person's expanded groups. Configured entries remain separate and
searchable in Development and Staging. Vendor icons are bundled locally and
shared by available services, configured entries and the selected detail. Their
sources are recorded alongside the assets; no third-party logo request is made
while browsing. The generic AI integration represents several vendors and uses
an AI symbol. Unknown future providers remain available under Other services.

Presentation sources: `src/lib/integrationCatalogue.js`,
`src/components/studio/IntegrationServiceLogo.vue`, and
`src/components/studio/IntegrationsPanel.vue`.


Source files open on their indexed public interface in both Files and Architecture.
That interface preserves available language visibility scopes, including Rust
crate-restricted items. Symbol Code includes attached attributes/decorators and
language declaration keywords; grouped values can share their exact declaration
range. Public fields/properties/constants and types supplement callable symbols
through the existing native index, while local declarations remain internal.
A callable has a Pseudocode field (a short purpose statement followed by informational English
steps), and exact Code. File membership links open the dedicated Program explanation inside Architecture,
with its mandatory main source and supporting files; they never open the authored
Markdown document. Amber main-file icons distinguish it in the browser.
The Program explains a capability, not each declaration. The file opens as a
document: an empty Explanation field offers Generate explanation, and saved text
appears directly with Update explanation. Selecting a callable expands its
Pseudocode field inline with Generate pseudocode or Update pseudocode. Generated
function explanations describe applicable Inputs and Outputs and use:
supplied parameters/configuration, useful returned data and operations, and how
callers consume them. Source-evidenced defaults, live state, snapshots, awaitable
results and observable effects remain distinct; missing real contracts are explicit.
File overviews describe scope, responsibilities, parts and behavior without
function input/output sections, including files containing callable exports.
Changed explanation guidance marks saved interpretations out of date without
starting a Helper request: each presentation's instructions and interpretation
version are defined together in `explanations.js`, and Genesis's shared source
explanation guidance supplies the bounded-context rule and the opening overview
sentence once. No chat
transcript or composer is embedded in these fields. Their progress, Stop and
retry reuse the existing Helper lifecycle; an update retains preceding saved text.
A file explanation reads the saved file without the project index or generating
a subsystem responsibility. Entire files within the existing character budget
are supplied, regardless of line count; validated indexed functions retain that
character limit without the ordinary selection line cap. Architecture → ⋯ → Re-scan project updates the
whole browsing index and shows its stage/elapsed time; it generates no
explanation or Program text. The file view has no scan button. Program Sources identify
participating files, not exact per-function intent. Whole-file Code preserves
the mounted CodeMirror editor, draft, autosave, conflict and realtime owners.
Function explanations reuse the original Helper service, verified profile, account
isolation, cache, admission, stream, stop and cleanup. Their optional new-write
`sourceRange.presentation` and prompt versions keep the caches distinct; existing
records without the field keep their original interpretation and need no historical
rewrite. Indexed range use requires the saved file hash to match and no local
draft. The server rechecks expectedHash before generation, resolves an optional
symbol ID against validated native Architecture facts in the admitted session's
source root, and uses the declaration's server range rather than browser
coordinates. A missing/stale identity, a mismatching file hash or an impossible
range rejects generation with refresh guidance. Native artifact reads reuse the
original no-symlink/file-identity download access and are bounded at 128 MiB;
larger artifacts retain ordinary selection/whole-file explanations and Code. The
files and symbols of the analyses of the four session sources explained from last
are kept, each with the identity of the file it came from (device, inode, size,
change times), so explaining another symbol of an unchanged analysis, or
answering from cache, neither reads nor parses it again; a re-scanned analysis
replaces its own source's, and one nobody explained from for two minutes is
released (`createSnapshotCache`, the system graph's cache, in `vibe64-core`).
Symbol identity participates in cache keys and remains on the explanation range.
Unsupported parsers and
stale indexes retain whole-file explanation and Code controls without fabricating
an empty complete public interface.

On-demand file overviews and function-specific pseudocode are stored privately by
the source-editor service, scoped to actor, project/session, actual saved source,
verified Helper profile, presentation and Genesis prompt revision. Only completed
initial answers are persisted atomically; follow-up conversations do not replace
them. A forced refresh cannot be overwritten by an older completion. Reads can
show current or explicitly stale saved text without starting a Helper. Opening
files or selecting declarations does not query the Helper. The next explicit
Generate/Update explanation or pseudocode request regenerates its stale answer; there is
no background summary job. Only user-visible Helper progress classifications
are forwarded during generation, followed by the validated final answer. These
interpretations are not Program contracts or coding-agent context.

Architecture and Files share this viewer/editor and its existing autosave,
conflict, download and source-navigation coordination. Architecture hides the
file browser while reading a selected file or Program; it does not make whole-file
Code read-only or construct a second editing implementation.

Project Dropzone and Project Backups use the same authorized Files operation
boundary and file primitives as Session Dropzone. Their roots are the project's
private runtime `drop-zone` and `backups` directories, so session changes,
renewal and archival preserve them. The session store supplies those trusted
paths and creates both folders (`prepareProjectFileAreas`) before agent command
environments expose `VIBE64_PROJECT_DROP_ZONE` and `VIBE64_PROJECT_BACKUPS`, so
an agent copying into one never makes a file in its place. Each folder is
prepared on its own and preparation never fails the command: whatever already
sits at a path is left alone, the variable is still set, and Files refuses a
non-folder there with a clear conflict. Project Dropzone files stay until
someone deletes them and travel with the project's deletion archive. Backups
mutations and retention share one project filesystem lock through the existing
JSKIT lock facility; Project Dropzone writes hold their own. Files reads do not
create either folder.
Daily maintenance, which the host schedules, expires regular, unlinked files individually after 14 days
from the later of mtime and ctime, rechecks identity before unlinking, never follows
symlinks, and never recursively deletes user folders. Unknown entries remain for
inspection. Files reports the same timestamp-based expiry, including copied files.
