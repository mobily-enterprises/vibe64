# Subsystems

## `bin` Launcher

Starts Vibe64 from the command line.

### Source
- Directory `bin`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `application-root` Application root

Hosts the main server and application configuration.

### Source
- Directory `.`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `server` HTTP host

Registers server routes and request handling.

### Source
- Directory `server`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `config` Configuration

Declares application bindings and configuration.

### Source
- Directory `config`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-main` Composition

Connects the application to its framework. Its client provider attaches, for
the app's realtime connection, the reconnect recovery that reads every Vibe64
query on screen again (Editor support's live query predicate) and the liveness
check that cycles a connection which still says connected but has not heard the
server past its ping limit, while the tab is visible.

### Source
- Directory `packages/main`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `src` UI composition

Composes the editor application, router and selected project/session views. It connects package-provided features and host facilities to the shared application shell, preserving the existing source and conversation identities.

More specific declared roots such as Components, UI behaviour, Pages and Editor support own their files. This owner covers the remaining UI composition files; it does not absorb those nested directories or create a second subsystem map.

### Source
- Directory `src`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `src-pages` Pages

Defines the editor’s registered application routes and page entry points, including project selection, dashboard tools and session/history views. Pages connect URL parameters and navigation to the corresponding views and existing controllers.

They are route composition rather than independent copies of the file, database or conversation services. Architecture’s UI projection uses evidenced registrations and controller connections, independently of this directory’s source ownership.

### Source
- Directory `src/pages`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `src-components` Components

Owns the reusable editor views and controls that present project selection, session workspaces, conversations, files, plans and settings. These components render the current state supplied by their existing composables and product services, and emit explicit user intent through those owners.

The same source viewer and editor serves Files and Architecture: opening a source from a subsystem or Program does not create another editing, saving or explanation implementation. Conversation, account, execution and project permissions remain with their services; a component’s placement here does not make those business operations part of this directory’s API.

This is a broad presentation boundary. The directory contains several UI features rather than one executable entry point. Other subsystems may consume its components individually; currently observed imports and available exports must be reviewed separately from an explicitly intended public interface.

### Source
- Directory `src/components`

### Program
- `genesis/program/editor/project-workspace.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `src-composables` UI behaviour

Coordinates reactive editor state and user workflows for project/session selection, conversations, file editing, previews, routing and settings. Composables connect the reusable views to existing product operations and shared HTTP, realtime and conversation facilities.

File edits, navigation and source explanations share their existing lifecycle and save/conflict coordination. Session and conversation composables preserve selected identity, asynchronous request guards, retained drafts and current authority instead of owning parallel server state. Each returned state object or operation is a file-level interface; cross-directory imports identify actual consumers without declaring every export part of an intended directory API.

### Source
- Directory `src/composables`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `src-views` View shells

Provides application view shells, including the route fallback shown when no registered page matches. The shell delegates product workflows to their views and services instead of defining another navigation or conversation owner.

### Source
- Directory `src/views`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-colleague` Colleague

Host-owned workspace conversations can register an authorized observation source
with the existing watch scheduler. Colleague owns the subscription and delivery;
the host retains its conversation, permissions, diagnosis and repair operations.

Owns each person's independent conversation for discussing ideas and operating
Vibe64 across projects, including focused targets, conversation watches,
bounded implementation assignments
and bounded Helper summaries. JSKIT owns its model/tool loop, native bindings,
replacement and canonical transcript transactions. The product stores those
transactions with its policy state in one private record; its numbered upgrade
retires the former native binding without replay. Spoken requests use ordinary message admission;
JSKIT owns local turn detection and speech controls through the shared root host.
The supplied JSKIT browser binding owns retained drafts, delivery, transcript
streaming and shared-socket subscriptions; Colleague retains its product toolbar,
model selection, focus and navigation receipts.
Conversation owns the shared conversation-host provider; Colleague contributes only its
optional product facade and schemas, without changing its IDs or routes.
The model picker uses the same shared HTTP facade and the original authorized
product selection action; catalogue and access policy remain application-owned.
Transient actor-private reply and user-transcript projections reconcile to the
canonical chat. Assignment records retain user intent, exact participants,
turn allowances, authorized communication links, dependency waits and evidence;
existing conversation owners still execute work. It also
owns acknowledged project/session and global Management navigation commands.
Plan-viewer requests reuse that navigation contract. Conversation owns the native
viewer and its read-only opener; the host reveals Main chat and acknowledges its
actual open tab. Colleague receives no second plan state or lifecycle authority.
It owns bounded discovery and lookup of the release's task-oriented usage guides,
used to explain UI steps and offer authorized assistance. Hosts compose their
additional guides into the same released documentation; other subsystems retain
their operation authority and human-completion requirements.
It also serves those mechanisms as an MCP server at the editor's `/mcp`, for an outside agent acting for one person:
its tools run the same actions with the person's current access, its watches use Colleague's own watch reading and
report as MCP notifications, and the editor's sign-in is its OAuth authorization server, with each person's approved
agents and personal access tokens kept hashed in private application filesystem data.
The Integrations panel owns its actual slot selection and publishes bounded view
state for Colleague's acknowledged navigation and captured request focus.
The existing project layout owner supplies actual pane visibility and reveal
operations; the integration owner refreshes status through its current command.
Code subscribes to session events and reconciles watched conversations through
their existing authorized actions. Colleague owns that ordinary conversation and
assignment watch scheduler; the numbered practice-sessions upgrade removes saved
Learning watches. Colleague teaches lessons from their steps through Training's lesson and step
operations and its own acknowledged navigation and guides. Shared Core predicates
normalize watch observations and cursors. Browser and navigation IDs are transient and must be rebound through a fresh access check after restart;
queued or running notifications are suppressed when the watch is paused, stopped
or leaves its exact target.
It consumes existing native conversation, the JSKIT instruction lifecycle runtime,
transcript policy and action catalogues. Coding work and ordinary product operations retain their
existing subsystem owners. State is private application filesystem data.

### Source
- Directory `packages/vibe64-colleague`

### Program
- `genesis/program/colleague/product-conversation.md`
- `genesis/program/colleague/mcp-server.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-training` Learning

Owns versioned local topic/lesson/visual validation and reproducible authoring
bundles, verified server-only installation from admitted owner-selected local
sources, and read-only validation of pinned topic snapshots. Consumes the existing
CLI entry point without changing editor launch. Owns private server-only pinned
learner reservations outside projects, reusing Core atomic writes and Kernel locks,
and each learner's private teacher notes (Colleague's short summary of that person,
read and rewritten for them only; never step results or completion).
Owns installed immutable course definitions/locks and revisioned enablement, and
declared visual asset reads from exact installed lesson pins. These are internal
server facilities without source access for Colleague. The presentational lesson
picker (the Learning **Courses** pane) displays parent-supplied installed courses,
read-only per-lesson progress and the owner's custom-course form, and emits
explicit start/resume/create intent through the original Training operations. It owns
neither API reads, permission/pin/progress rules nor writes. One shared client
Learning UI adapter supplies actor-scoped original Training reads and captured
Start/Resume coordination for the Learning environment (L); server owners retain
admission and progress. Live learner acceptance remains a separate gate.
Owns the shared fresh-actor lesson operations (course list/create/install,
available-course list, learning read, Learn/Develop mode read/set, lesson start,
resume, restart and finish) and the step operations (lesson read, step
observe/check/review/answer/done, step evidence read, reader position, practice
list, lesson deletion and archived-lesson deletion). A step result is recorded only for the learner's own action;
a check Colleague runs reports its finding and saves nothing. Colleague teaches
every lesson from its steps. Owns bounded durable assessment receipts and lesson
resume state from version 1 lessons, checked against the installed pin and kept
readable. Internal declared exercise checks reuse the
original project/App/managed-command owners and confirm server observations, not
learner passes. A host composes the shared preparation coordinator with the
original project/repository, session and Workspace setup facilities. Without an
exercise provisioner, exercise start/resume reports unavailable before practice
effects. This subsystem owns start/resume/restart/finish/delete policy while
hosts supply concrete resources and provisioning; restart, finish, a start that
archives the current lesson and delete all close the attempt through the learning
space's one `closeAttempt`, which archives or removes its practice project through
the shared project archive. The
explicit numbered practice-history operation separately adopts only an exact
preparation-owned initial session under its saved learner/pin and immutable
project marker. Training owns authority/retry validation, Runtime owns offline
metadata/archive staging, Core owns verified file publication and the ledger;
A host retains stopped-service activation. Progress/source/native histories and
unreferenced Working sessions remain unchanged. The read-only lesson visual
resource serves the pinned diagram bytes of any of the learner's retained attempts.
The Training Feature supplies
canonical Training HTTP/action composition in Public and consumes an optional
host's exact existing services without duplicating that host's authority or writers.
Standalone learning-only admission uses the actual OS owner through the original
trusted local transport; Working/Colleague identity stays unchanged. Original
preparation reports missing exercise provisioning before project effects. JSKIT and
Genesis do not own teaching semantics. Topic source
and generated bundles are author-controlled files, rather than database tables.

Explicit local operator CLI commands install exact committed topics, read the
fresh installed catalogue and enable/disable exact course releases using its
current revision. They reuse the original installer/catalogue owners and unchanged
formats, with no browser/model paths or automatic seeding. Publication,
installation and learner admission remain separate operations.

Owns code checks: their `code` evidence/check schema, the per-step starting-file
baseline and the private server-side save ledger beside learner state, the
ordinary Files editor's save owner for practice projects, and the code check that
runs a pinned check on a private overlay copy through the existing execution
owner. The generic source-editor save and its baseHash check remain their
original owners.

Release-matched lesson-authoring guidance connects existing Colleague assignments
and same-session review to requested native Save/PR publication, while retaining
the coding/CLI and operator boundaries. Teaching usage is split into bounded
authoring, learner and pinned-recovery topics through the original usage reader.

### Source
- Directory `packages/vibe64-training`

### Program
- `genesis/program/training/content.md`
- `genesis/program/training/learning-ui.md`
- `genesis/program/training/teaching.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-source-editor` Source & interfaces

Owns the Files areas (Repo, Session Dropzone, read-only Session and the
project-shared Project Dropzone and Project Backups), their streamed uploads,
text file creation, inline image downloads and server-side move or copy between
areas. The runtime supplies each area's trusted path, the project areas' locks
and the Backups retention operation, and creates the project folders before an
agent is given their paths; the host schedules that cleanup. Backups are separate from private
workspace upgrade recovery data.

Owns editing and reviewing project source changes, including derived
filename and content indexes for each working session.
Its ordinary source-editor operations share named action contracts and current
actor/project authorization across HTTP and automation. Colleague receives bounded
integration slot metadata, provider discovery, requested Development configuration
changes and bounded application setup results through those actions. The same
save owner validates provider configuration under the source/revision lock and
preserves unrequested records and extensions. The existing setup owner retains connection,
payment and advertising authorization and revision checks. Source tools remain
with coding conversations; Colleague delegates source investigation.

A practice project is an ordinary project of its learner, so a practice
lesson's Files tab is the ordinary project-scoped editor; no route of it is
lesson-scoped. Training's ledgered save is the save owner Training installs
(`createTrainingCodeSaveOwner`, through `setFileSaveOwner`) on the ordinary
`vibe64.source-editor.file.save`, which ledgers only a save of the actor's own
practice project with an active attempt.

Provides the shared file viewer and editor used by Files and Architecture, including saved-source reads, edits, conflict checks, downloads and source references. File overviews and per-function pseudocode are generated only on request through the asker's Explain & check model. Informational answers are cached against source and guidance identity; they remain separate from authored subsystem and Program explanations. Terminal orchestration owns publishing session source through Save work.

### Source
- Directory `packages/vibe64-source-editor`

### Program
- `genesis/program/source/edit-and-review.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-system-graph` Architecture

Owns presenting Genesis explanations, authored subsystems and indexed source relationships.
System Graph reads and refresh share named actions and actor/project authority
across HTTP and direct callers; coding conversations own engineering investigation.
Its existing scan owner exposes process-local progress and last outcome, with
session notifications and remount/reconnect reconciliation for all viewers.

The Architecture canvas combines registered UI pages with directory-bound subsystems. It reads the same authored responsibilities and Program membership as Genesis. A Program opens as a capability explanation inside the canvas, with its explicitly designated main source and supporting files. Source links use the same file viewer and editor as Files, preserving navigation back to the Program or subsystem. It does not generate a competing owner list or treat every file export as an intended subsystem API.

### Source
- Directory `packages/vibe64-system-graph`

### Program
- `genesis/program/understanding/genesis-context.md`
- `genesis/program/understanding/usage-map.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-usage-recording` Usage recording

Owns recording which project functions run for each request or run of a
session's declared Output target. A web target records through Preview, whose
proxy assigns each request's identity; a terminal target records one run with
its declared parameters. Runtime tracers load inside the recorded application,
hook only runtime-level boundaries and communicate through files; they never
open a port, inspector or socket and never record request contents, headers,
arguments or values. Recordings live in the session's `usage-recordings`
directory, outside the source, and are deleted with the session. The host may
refuse a recording when resources are low. Architecture presents the results.

### Source
- Directory `packages/vibe64-usage-recording`

### Program
- `genesis/program/preview/usage-recording.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-database-tools` Database workspace

Owns inspection, diagram exploration, agent-assisted layout changes and query execution for a selected project database.
Its transient copilot consumes the supplied JSKIT bounded-task browser binding,
shared conversation UI and central Explain & check resolution. JSKIT owns its original
browser-local draft/request history and final-command lifecycle; this subsystem
supplies endpoint/input/result mappings and SQL placement through the existing
HTTP command, without a second transcript or fabricated native receipts.
JSKIT also owns the original bounded response coordinator and the generalized
structured reply/tool schema, parser, action selection and next-result prompt.
This subsystem supplies database instructions, the final answer schema and
schema/read-query actions, retaining permissions, result presentation and durable
helper-cleanup references. Copilot uses the same common runtime's scoped Helper
coordinator and shared application-tool executor. Calls are explicitly transient
and never resume after restart; native cleanup remains in the existing parent
artifact. The action callbacks retain the original reader, data bounds and host
errors, without exposing database operations to native tools or general automation.
Its fourteen ordinary HTTP operations share their named action contracts and
trusted actor/project context; the database services own query and mutation safety.
Colleague uses bounded presentations of the existing status, schema refresh and
exact-query cancellation actions. The Database workspace owns URL-backed view
selection, exact table opening through its native controls, and publishes its
visible semantic state and selected Data table identity to the Colleague host.
Runtime activity comes from the executor's
existing project/session query reservations, without a separate persisted tracker.

It keeps its files rather than tables: session artifacts
`database/schema.json`, `database/erd-layout.json` and
`database/workspace-<actorKey>.json` (`server/sessionState.js`), copilot helper
cleanup references in `database/assistant-tasks/<actorKey>.json`
(`server/service.js`), and project source `data-overview.json`, written through
the source editor (`shared/dataOverview.js`).

### Source
- Directory `packages/vibe64-database-tools`

### Program
- `genesis/program/database/diagram-exploration.md`
- `genesis/program/database/query-execution.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-voice` Voice

Connects authorized speech to the selected conversation through the existing shared voice facilities. The server provider checks current actor/project access and exposes the product’s voice endpoints; the client entry supplies the corresponding UI integration.

Conversation identity, message admission and native inference stay with the conversation owners. JSKIT owns shared voice transport and turn detection; a host supplies its audio and credential facilities.

### Source
- Directory `packages/vibe64-voice`

### Program
- `genesis/program/conversation/voice-chat.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-publishing` Publishing

Provides the local publishing experience: the project's Packages page, release
orchestration (prepare a version change for Save, plan, preflight, dry run,
the person's own confirmation, build once, tag the saved commit, fan out and
read back), publishing targets and release history kept as local project state, and
the person's publishing keys, recovery kit and toolchain licence acceptance in
the editor's private state. Assistants may read, prepare, plan and dry-run, and
never ask to publish; only the person confirms, with Publish on the page or their
own typed yes in the Main chat. It composes the host-neutral building
blocks in `packages/vibe64-packaging` (including the passphrase key store and
recovery kit) and
the Packaging contract owned by the Genesis boundary.

It keeps files rather than tables: project runtime `publishing/` (targets,
release history, confirmations, verification and build results) and the
personal store, `editor-private/publishing/` below the state root (the
age-encrypted keys file and its index, and licence acceptances), which no
session, agent or Preview can read; `20261203-publishing-private-store` moved it
there from the state root's `publishing/`. Beside it in the private state are
the toolchains (`publishing-toolchains/`: the JDK, the Android SDK and the
Python upload tools, installed outside every unit) and `publishing-tmp/`, where
each tool the editor runs with a token or an install key gets its throwaway
home; the build cache, which only Stage 1 builds use inside units, stays in the
cache folder (`~/.cache/vibe64/publishing/build-cache`). Preflight's toolchain check, version suggestions and each
target's latest outcome look through the whole release history, not only its
newest records, so dry runs never push the last successful release out of
view; the history store reads each record file once per process. Every real
release's record is kept for good, as the proof of what was published; a dry
run's record older than 90 days is removed when the next record is written,
opening only the records that aged past the limit since the last prune. No kept
record names a dry run. It reads the
project's saved Git commit and Packaging
section, and session source through the source editor for prepared version
changes.

### Source
- Directory `packages/vibe64-publishing`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-packaging` Packaging building blocks

Provides host-neutral application distribution primitives: deterministic
publish plans and their hash, the credential-free build stage that snapshots
checksummed artifacts, sign and upload with credentials supplied by the caller
and always removed afterwards (staged, and each tool's throwaway home made, in
the temporary folder the caller names, so a host keeps them where no session
reaches; a Java tool's own temporary files, which ignore TMPDIR, go to its home
there through JAVA_TOOL_OPTIONS), read-back proof, release tags on the saved
commit under the project source lock, one-shot person-only confirmation
tokens, preflight checks, the packer and destination registries, the
passphrase-locked publishing key store (an age file in a private folder its
caller chooses, unlocked only in memory, and its recovery kit: every key in one
file under a second passphrase), and the standalone `vibe64-publish`
command. It holds no state, history, custody policy or UI of its own; its
callers own those and choose where the keys live.

### Source
- Directory `packages/vibe64-packaging`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-project` Projects

Owns project discovery, the portable collaboration, engineering and deployment
settings, and the project-wide GitHub issue and pull request workflows.
Owns the portable connected-repository list (`vibe64.connections.json`) and its
Settings editor, repository-access checks and source-write coordination. Stack
supplies generic source treatment and never initializes the connection list.
Projects projects each session's own connected copies into the Stack-declared,
locally ignored Sources file (`vibe64.connected-sources.v2`) using its existing
file projection and source lock owners. The file does not grant access or
certify command execution. Its read-only input inspection compares the same
projection without repairing it. Its workspace inspection combines ordinary and
connected recipe identities with the session's copies.
Its ordinary HTTP operations dispatch canonical project actions with fresh actor
and project authority. Existing services retain source/repository review checks,
GitHub credentials and locks; secret reveal and owner settings enforce the same
permissions for direct callers.
Colleague shares these actions for collaboration preferences, engineering
profiles, prompt suggestions, pull-request policy and development database scope
through bounded settings results.

Owns the shared project archive lifecycle (`@local/vibe64-project/server/project-archive`):
archiving a project into a bundle without rebuildable dependencies, and the
light delete, for normal projects and, inside a practice scope, for practice
projects in the learning space. Hosts add their own managed resources (for
example databases, resource profiles); Learning and ownership checks stay with Training.

Owns the repository's branch reads, read only: the branch list a session or bring-in picks from, a page of branches
with each one's last commit and how far it is ahead of and behind a base branch, and one branch compared with the base
(`repositoryBranches.js`, `repositoryBranchCompare.js`).

Owns Add a service: what a session's Stack can add through its catalogue piece,
and adding it with Genesis's `stack add` under the session's source locks.

Owns project values supplied to managed application work.
Colleague uses the canonical Project Env read/save actions through a bounded
metadata presentation and explicit user-value patches. Shared service guards
protect host-owned values; stored-value inspection and secret reveal stay in Env.

### Source
- Directory `packages/vibe64-project`

### Program
- `genesis/program/environment/project-values.md`
- `genesis/program/preview/application-identities.md`
- `genesis/program/projects/add-a-service.md`
- `genesis/program/projects/catalog.md`
- `genesis/program/projects/collaboration-approach.md`
- `genesis/program/projects/connected-projects.md`
- `genesis/program/projects/engineering-approach.md`
- `genesis/program/projects/github-issues.md`
- `genesis/program/projects/github-pull-requests.md`
- `genesis/program/projects/project-archives.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-sessions` Sessions

Coordinates the selected project’s working conversations through the original session services and actions. It exposes creation, selection, renewal, archive discovery and the shared browser transport, preserving conversation identity and current actor/project authority.

Sessions exposes explicit source pinning and its lifecycle guards. Browsing another session does not change a pinned server selection.
Sessions also owns each person's last opened session per project, a small record under the project's runtime state (never inside a session) that the project page uses to reopen that session.

Runtime owns the stored session descriptors and source workspaces, including archive recovery and renewal staging of each session's connected copies. Its session store keeps a session's trusted records (Core's `trustedSessionRecords.js` names them: the GitHub actor, routed request and goal, goal intent, creator, approval queue, consent questions, where its Save pushes and its Git fetches, its connected copies, and each temporary chat's and AI task's record) in the editor's private state, and never reads one from the session's own folder, which the session's AI writes (`metadataFilePath`, `conversationRecordPath`). Sessions owns the session metadata records it writes through Runtime's session store (`main_chat_approvals`, `session_archive_operation`, `repository_update_check`) and the session renewal state record (kept by Runtime's session store in the project's private folder, as the editor's alone), and writes each finished Save's versions to Core's saved versions record. Terminals owns native conversation admission, provider preparation and execution, including the `main_chat_note` session metadata record that holds a note from Update for the main chat's next message. Training may supply an admitted immutable learning scope; that does not give the session UI authority to change lesson content, access or grading.
Sessions creates, links and changes no session of another project for connected
repositories; each session's own copies belong to Terminals' Save work owner.

### Source
- Directory `packages/vibe64-sessions`

### Program
- `genesis/program/sessions/workspaces.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-accounts` Accounts

Owns AI account setup, provider-key and custom model endpoint storage and
validation, connection selection,
the owner and team AI setups (Models) and their recommendations,
and connection health. Workspace Studio health also resolves current actor access
independently of any selected project. Every editor shares these
operations; hosts supply credential context and access policy.
JSKIT interprets Claude's native account status and owns its metadata-invalidated
cache; this subsystem supplies managed execution and the actor's credential home.
Workspace account actions resolve the actor independently of project selection.
Shared provider-connection actions enforce owner and host management policy;
HTTP and machine callers retain the same credential/revision service checks.
The same routing owner supplies bounded Colleague read/preview/save presentations
and paged role choices; there is no second routing store or permission policy.
The existing connection list supplies an owner-only, bounded Colleague projection
of regular Z.AI saved setup facts. Account writes and paid consent remain excluded.

### Source
- Directory `packages/vibe64-accounts`

### Program
- `genesis/program/accounts/connections-and-health.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-pages` Pages

Owns pages: HTML pages an AI makes that everyone with access to a project can
open. It keeps each project's pages in that project's Vibe64 state,
`<project state>/pages/<page id>/`, with `page.json` (title, maker, session,
times, archived) and the files of the last ten versions; never in the
repository. The session agent publishes, updates, reverts and lists pages with
`vibe64-helper pages`, whose wrapper and socket live with Terminals' other
agent commands and reach this package's service through the pages provider
slot. Project members list, read, star, archive, restore, delete and bring
back versions through named actions behind the ordinary project access check;
none is an AI tool. Each member's starred pages are kept with the project's
pages in `<project state>/pages/.stars/`, through Core's personal star store,
which starred files use too. Viewing goes through short-lived viewing links
that name one page: the frame host and the page's files are served sandboxed, with an opaque
origin and a Content-Security-Policy that admits only that link's own files.
The link is the files' authority, so a host that signs people in before its
API lets those requests through, as `@local/vibe64-pages/server/link-authority`
names them; the frame host stays behind the sign-in.
The client part holds the Pages list, the viewer beside the chat, the chat's
page link cards, every page's star and the starred pages of the chat's Starred
menu; the application places them in the Dashboard, transcripts and that menu.
The `_vibe64/page.css` stylesheet gives pages Vibe64's colours, font, light and
dark modes and ready components, and the page design guide the agent reads with
`vibe64-helper pages guide` shows how to build a page from them.
A page can keep itself up to date: its refresh, set by the agent command and
kept in the project's private folder of the editor's private state (not beside the page, where a session's AI could
name another person to run it as), writes it a new `data.json` on a
schedule, as the person who set or last resumed it, from the project as last saved; Refresh now runs as the
person who pressed it, and a change to the page by anyone else pauses an AI refresh until someone resumes it. One server
timer waits for the next refresh due; a command refresh runs its script in a
throwaway checkout through the execution gateway, and a prompt refresh is an AI
task that AI tasks run in the session it was set from, through a scheduler seam
AI tasks set because they already require pages.
Each page change (publish, update, data refresh, version restore, archive,
restore, delete) is announced on Pages' own changed event with the page's
id, version and action, never its contents; the open Pages list and viewer
follow it, and read again when the live connection comes back.

### Source
- Directory `packages/vibe64-pages`

### Program
- `genesis/program/pages/publishing.md`
- `genesis/program/pages/pages-list.md`
- `genesis/program/pages/viewing.md`
- `genesis/program/pages/stars.md`
- `genesis/program/pages/refreshes.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-browser-loan` Browser loan

Owns lending a person's own browser to one session's AI. The person lends it
for one of the offered lengths, or until they stop it where those include that;
while the loan holds, the session's AI drives it with `vibe64-helper browser`,
one of vibe64-helper's own groups, which this package registers with Terminals
so the session is always the one the session control admitted and only the
lender's own requests may use it. The Vibe64 browser extension, kept in this
package's `extension/` folder, pairs once with the loan's one-time code over
the editor's socket and keeps the AI to its own tab group, within the lender's
allow and block lists of sites, asking before each new site unless the lender
switched that off, and asking again before downloads, sensitive fields and
authorization pages whatever the switch says. The loan lives in the editor's
memory alone: it ends at its time, at Stop, when the browser disconnects, when
its session is archived and when the editor restarts, and the session's viewers
see it change live through the session's realtime room. The site lists and the
asking switch are one file in the editor's private state, never in a table or a
repository. The client part holds the Lend my browser switch and the session's
banner, which the project page places in its top bar and above the session,
and Your browser, a tab of the account settings. The extension's download is
zipped from its folder at each request, and a packer makes the Chrome Web
Store's zip; the release ships the folder as files, never bundled.
Two things are the host's to say, through two optional capabilities a host
composition provides, and nothing else is: who may lend, for how long, and what
each operation asks of them (without one, the local editor's own rule: the
person at this computer, from their own editor's page, never Colleague or an
automation, for 15, 30 or 60 minutes or until they stop it), and which editor
addresses the extension pairs with besides the local editor's (without one,
only the editor on this computer). The local editor's access gate lets the
socket's upgrade through to the extension's origin check and the relay's
one-time code.

### Source
- Directory `packages/vibe64-browser-loan`

### Program
- `genesis/program/browser-loan/browser-loan.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-ai-tasks` AI tasks

Holds every specific job given to an agent as one AI task: the problem, the
conversation, the proof and the outcome. The server decides how a task ends, so a
task keeps going without a browser and is right after a reload, on another
device and for another team member. A task sits as a nested `task` field on its
temporary conversation record, and only the machine in this package writes it; a
record without `task` is the person's own temporary chat, which stays with
Terminals. Starting a task creates that conversation and closing it deletes the conversation,
through Terminals' session conversation machinery, which keeps owning turns,
routing, delivery, attachments and native engines. The editor's task chat
(`useAiTaskConversation` with its record, saves and messages composables, and
`src/lib/vibe64AiTaskConversation.js`) and the window's host live in the
application beside this package's window, tray and button.

### Source
- Directory `packages/vibe64-ai-tasks`

### Program
- `genesis/program/conversation/ai-tasks.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-terminals` Terminals & outputs

Owns the Main cross-provider history allowance and the shared reader/writer of
native Codex context-usage metadata. Sessions' renewal advice consumes that same
reader; persisted session metadata remains in Session runtime. Native usage comes
from JSKIT's existing provider owners. The transfer changes neither saved history
nor process sharing and allocates no new persistence.

Owns which sessions a unit of a session sees (`sessionViewResolver.js`, installed into Execution's session view where
managed execution and the project catalog are on): every open catalog session its own session's person made, from
each session's trusted `created_by`, and none of another person's; a session with no record is placed with the
workspace owner's but never takes the owner's credentials. Owns the owners of tool-less helpers
(`helperExecutions.js`): the conversation, AI selection and profile each helper's own turn reported, kept in the
project's private folder beside its execution (or beside the Colleague history or learner records it serves), which
alone its close uses; a record a session can write never names what a close deletes.

Owns direct conversations, the person's temporary chats and the conversations of
AI tasks with connected coding agents,
including retained text/voice admission and bindings to the shared JSKIT voice host.
Preserves the three native interactive terminals alongside chat: their authorized
launch/access and presentation remain application-owned, while JSKIT owns native
arguments, attach/resume and shared engine identity. Terminal presentation reads
managed execution's existing PTY owner; it creates no second lifecycle registry. The
Codex terminal-access facility also owns managed PTY request and startup-shell
preparation. Its private interactive-terminal workflow owns the original authorized
session/global launch, input and access sequence, using those same helpers and the
same native owner at the original preparation phases. Its startup-health module projects the existing background-task
receipts, retaining attempt guards and publication order without owning a native
process. Claude's named environment facility supplies the original managed command,
project environment, selected configuration and Genesis registry facts without
native lifecycle state. Its explicit native-state acquisition belongs to the shared
driver; application projection appends PTY status and historical metadata, leaving
passive initialization free of native identity allocation. All three renewal
proof-release paths use the configured common runtime and original native owners;
authorization and successful binding retirement remain application-owned.
Its existing Main binding module now constructs the application conversation
contract once, using the manager's registered provider and that provider's native
host/history facts. The same binding module owns original context validation,
runtime/session snapshots and workspace/selection gates, retaining each engine's
established snapshot and scoped-context policy. Before a native ID exists, the
manager's admitted Create enters the common runtime through its configured host;
the selected native owner returns the identity before the parent records it and
starts a turn. Selection policy uses the saved-binding retirement owner.
Explicit Codex, OpenCode and Claude readiness enters the common runtime API, whose
drivers and original native owners decide inspection, recovery and acquisition.
Application preparation retains current-record/context policy, source-write leases,
account/configuration, health/result projection and guarded store effects. Codex
uses the same managed-provider registry for passive verification and keeps
write-admitted preparation separate. Session/scope close now enters
the same runtime for retained, unready and uncached owners; its configured host
prepares application policy while the native owner performs cleanup. Codex and
OpenCode project cleanup likewise uses the common runtime without opening a
conversation, preserving the project action authority and shared peer retention.
All three engines' account cleanup now follows the same configured-owner route.
Claude's retained native owner groups contexts and drains account queries;
Codex keeps its shared shutdown/drain operation; OpenCode keeps its pending-start,
target-release and failed-start cleanup sequence. Their native owners retain the
original closing fences. Application storage and terminal facilities retain
their original read/effect positions. Startup reconciliation now uses the same
configured runtime route for all three engines. The manager retains inventory,
engine grouping and permissions; each native owner retains its original loop
and failure behavior. The common application binding owns original actor, Genesis opening/explicit
rendering and authored-message admission policy, with each native owner retaining
its Send/steering phase order. Actor receipts, checkpoint projection, renewal
completion and context-renewal advice use their existing focused application owners.
Terminal closure retains its distinct
host contract. These staged moves do not finish the entire lifecycle.


Owns shared or session-scoped warm supporting services through the existing managed
execution owner, including exact-session and project cleanup. Also owns running
project applications, their preview identities and declared
project services shared across sessions. Project Close drains those services
through the existing execution owner after stopping individual outputs, and
records why the project closed (idle cleanup's `idle-timeout`, a person's close)
in Core's project runtime state; a closed project's output status carries that
reason, so Preview names an idle close. The idle-close delay and reason are
shared with the browser (`@local/vibe64-terminals/shared/projectRuntimeDormancy`).
Output lifecycle, status, logs and result access share canonical terminal
actions with current actor/project authority and existing service admission.
Colleague uses bounded output status and terminal lifecycle presentations of
those actions and the canonical Project actions for its named application
identity list. Browser identity exchange and downloads remain UI operations.
Current-app output discovery uses the same fresh project authority before
inspecting the selected project or session declaration.

Owns assistant messages to exact or selected sessions in open projects through Main admission, with source attribution, self-delivery rejection and existing access checks. A plan never travels as a message: it goes in the other session's plan queue.

Coordinates workspace preparation and Save work using the existing project, session, execution and source owners. Working-session preparation consumes the project-owned connection file under existing source admission; Stack supplies generic development treatment. It retains actor/project admission, provider selection, native conversation bindings, checkpoints, output lifecycle and recovery. JSKIT owns shared native-engine and conversation-runtime behavior; Runtime owns the session store and Git workspace records. Voice transport is a separate subsystem.
Owns each session's connected repository copies (`connected_copies`, whose
shape Core validates): workspace preparation makes the missing ones, and Save,
Update with its conflict review and recovery, update checks, work inspection,
turn checkpoints and Save recovery cover them through the same native Git owner
as the session's own repository.
Owns the editor's server run records (`<systemRoot>/server-runs`), which tell
the next run how this one ended, and the restart recovery that resumes each
interrupted Main chat, temporary chat and goal turn once and writes its red
history entry; AI Tasks resumes its own tasks' turns through the same rule and
entry. Core's crash records describe a crash and count the turns it resumed.
Owns Report a problem's collection: one masked report of what the editor saw
around a person's problem (the page, the session's described turns, timeline,
plan and routed request, its Preview, crashes, versions, and the chat only when
included), kept as that person's draft and handed to an optional host's
delivery; Core's problemReport module owns the bundle's shape and masking. The
session's AI raises a problem through its vibe64-helper command, with a report
of the session and never its chat, and a shared server's restart or stop is
raised the same way first. Owns each session's problem consents (its
`problem_consents` metadata, written through the Runtime session store): the
host's questions about a delivered problem, answered by the signed-in person
through the session's routes. The routing's delivery is observed for the
session's timeline (its failed and refused deliveries), without changing a
routing decision.

Owns each session's secret questions (its `secret_questions` metadata of names,
labels and states, written through the Runtime session store, and the 0600
files that hold the values given, in the session's 0700 folder
`v64-session-secrets/<the temporary folder's name>` beside its temporary
folder, `sessionSecretsPath`): the AI asks, lists and forgets them through its
vibe64-helper command, Colleague may ask for one, and the person gives or
declines each through the session's routes; the Main chat's AI is told a given
value's file, never the value.

Owns each Main turn's count of its repeated shell commands
(`agentCommandRepeats.js`), in memory and for the running turn only: a turn
that clearly reruns too much tells its AI once through Main chat's note and
shows the person its numbers when it ends, never stopping or slowing a command;
a loop on one command (five runs of it in a turn) wakes the turn once per
command through the same note path. Owns the quiet-wait watchdog
(`quietWaitWatchdog.js`, built with the loop's wake in
`serviceCommandServices.js`'s `createRoutedTurnWakes`), in memory in the server
owning the turn: a Claude Main turn whose reply is written and that waits only
on background items gets one Vibe64 note once they have been quiet 10 minutes
with no chat event and no progress from them (Claude's `task_progress` frames
count as a helper's activity), once per quiet stretch (its own note starts
none), and the turn carries `quietWait` until the stretch ends.

Owns Main chat's request routing and plan workflow (`assistantRouting*.js`, with
the shared rules in Session runtime's `assistantRouting.js` and
`assistantFinishing.js`): Router, Auto's and the direct chats' reported
outcomes, the plan's simple state (`shared/planState.js`: on until the person pauses it,
Building with its Review and Deslop last, then Checking, then Done; waiting for
the person, still on, where it can't go on by itself, until their next message;
Paused until their Resume: one record beside the plan, `plans/state.json`, with
the person's flag, its phase, why it waits and its one automatic fix, which the
state upgrade `20261215-plan-on-flag`, `planOnFlagUpgrade.js`, moved every
earlier record to), the person's Pause and Resume (`controlPlan` in
`assistantRoutingAdmission.js`), the
plan's finish (`assistantRoutingPlanFinish.js`: archive, automatic save, then the next queued plan), the plan queue
(`workPlanQueue.js`, the plans folder's `queue/`: plans waiting after the current one, and whether the queue is paused
and why; `assistantRoutingPlanQueue.js` puts a plan there with Vibe64's line in the chat and starts the next one
after a completion that is saved (or archived, with automatic save off), or on Resume queue, on Senior first, as its
queuer, the person and session Vibe64 recorded when it queued it (`planQueueQueuers.js`, the session's trusted
record `plan_queue_queuers`), never the names in the queue's own file, which a session's AI writes; a plan with no
such record pauses the queue;
Stop, Pause, a save that didn't run and the rest pause
it until the person's Resume queue; `projectPlanQueue.js` queues one in another session of the project and tells the
session it came from what becomes of it), which the plan view's Queued tab reorders, removes and resumes, and its
final check after the Review and Deslop (`assistantRoutingPlanChecks.js`; skipped, the plan Done at once, when the
chat's "Run full test suite after plan" is off; after a failed check, one automatic fix, then one report-only turn). Owns when the project's full
test suite last passed (`fullTestSuiteRecord.js`, the project's `settings/full-test-suite.json`, written by a passing
final check and, through the host check policy's `recordWholeRun` in `hostChecks.js`, by a whole run that passed every
Verification entry on one tree). Owns the chat's Passes list (`projectPasses.js`:
Genesis's passes and runs, each run an ordinary request, and the "Full test suite is due" reminder beside them; the
suggestion's Later and Dismiss in the project's `settings/pass-suggestions.json`). It never writes Genesis's
own pass record, which Genesis owns: a plan's Review and Deslop never count as a pass. It owns the moment a pass is
finished: a completed plan that Vibe64 archives, after its final check or as the person closes it, has Genesis record
the pass of its pass ledger, if it has one, in a commit of its own in the session's source (`finishArchivedPlan` in
`serviceSessionWork.js`, the session work child's `pass-finished` operation; the archived plan's `<id>.finish.json`
keeps what Genesis did, so no plan is asked twice; the message the session's AI recorded for the work, while it
describes it, becomes the record commit's message with Genesis's line last), and Save ends a commit of its own on the
saved branch at each such record (`saveSegments` in `sessionWorkSave.js`), as Update keeps each one a commit of its own
on the newer saved version (`keptPassRecords` in `sessionWorkUpdate.js`; both read them with `sessionPassRecords.js`).
They keep a merge commit the session holds the same way, with its extra parents: Update's bring-in of another branch
(`update-bring-in-prepare`, `prepareSessionWorkBringInDirect`) merges that branch into the session's saved work as one,
and the update check counts the commits of the project's branch a session saving to another branch lacks
(`mainBehind`).
Owns pass ledgers (`passLedger.js`, `passLedgerStart.js`, `passLedgerReads.js`, `passLedgerCommands.js`,
`passLedgerDone.js`): a pass's files kept beside its plan, one line a file, made by `vibe64-helper pass start` (every
file of the session's source with what is left out and why, or, for a next run, only what changed since the pass's
recorded commit), ticked only by reads of the session's agents that read coverage saw received the file whole since the
pass started, never undone, with files added or left out by the AI (`vibe64-helper pass leave-out`, recorded as "the AI",
or "the AI, at the person's word" with `--person`, never as the person's, each with its reason); a file the AI leaves
out waits for the person's own Leave out (or Add) in the chat's Passes (`passLedgerPerson.js`, a person's act and no
tool), and only that and the ledger's declared rules (`LEFT_OUT_RULES`) settle a left-out file; a plan read's first page
carries the open ledger's counts, and its plan completes only once nothing on it is unread or waiting. No plan command gates or recounts a
pass's reads (24 Dec 2026: the deep-run gate that did took 80 s and more and is gone).
Owns the Master pass's request (task `master-pass`: Colleague's `genesisTask`, Passes' Run with every pass selected, or
a typed "Master pass", which admission sends as Genesis's run request). While a pass run is open, as Genesis's status
says, the AI's Save and Update are held (`sessionPassRunOpen` in `serviceSessionRecords.js`, from `masterPassRecord.js`;
the hold is described whole in Save work's `program/source/save-work.md`) and automatic save waits
(`automaticSaveWait.js`), and the person's message or Resume carries the open run on (`carriedPassRun`); each pass plan ends with one review that commits its own fixes, and nothing records
or saves a pass plan on its own. However the request ends (finished, stopped, cancelled, failed, its plan archived, a
new request replacing it), it has Genesis record each pass that settled at the commit it had seen through, by the same
record commit, only from a run log that names that request (`masterPassRecord.js`, `finishEndedMasterPass`), with the
chat's note and its Retry, then, when its chat's Automatically save changes is on, saves the Master pass's work once
(`masterPassEnded` in `assistantRoutingPlanFinish.js`), also after a refused record; a failed record saves nothing, and Retry records, then
saves. It serves
`vibe64-helper passes page`, a Vibe64 page per run that the session publishes and keeps up to date as a pass's plan
changes and its ledger takes a start, tick, added file or file left out (`passRunPage.js`), and publishes itself, with
its link in the chat, when a running Master pass's first plan is written; it shows only which pass runs (N of M), each
pass's state with its done commit and date (Genesis's run status and pass record), and the running pass's files read
from its ledger, its findings and fixes, and the time since its last tick; the pages themselves stay the Pages
subsystem's.

### Source
- Directory `packages/vibe64-terminals`

### Program
- `genesis/program/conversation/direct-chat.md`
- `genesis/program/conversation/repeated-commands.md`
- `genesis/program/conversation/temporary-assistance.md`
- `genesis/program/execution/workspace-setup.md`
- `genesis/program/operations/problem-reports.md`
- `genesis/program/operations/secret-questions.md`
- `genesis/program/operations/secure-requests.md`
- `genesis/program/preview/managed-application.md`
- `genesis/program/source/save-work.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-current-app` Project outputs

Discovers the selected project’s declared output targets through the existing project and Genesis boundaries. It supplies output metadata used by the editor’s App presentation without starting those targets merely to inspect them.

Terminals and managed execution own launch, status, logs and shutdown. Current project authority and declared output identity determine which source and target may be inspected.

### Source
- Directory `packages/current-app`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-studio-health` Host health

Reports read-only platform health using the current account and workspace services. Checks expose runtime, managed-execution and account readiness to the UI through the same authorized actions.

Reading health does not create an account, repair a project, launch a native conversation or run application setup. Connection and execution owners retain those effects and their recovery controls.

Serves the editor server's crash records (Core's `crashRecords.js`): the banner's summary for every person, the whole records and their acknowledgement for the workspace owner or the person at their own computer, none of them an assistant tool.

### Source
- Directory `packages/studio-health`

### Program
- `genesis/program/operations/crash-records.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-runtime` Session runtime

Owns isolated working sessions, their lifecycle and recoverable workspace history.
Its explicit offline-copy operation prepares saved session work through JSKIT;
the invoking host owns isolated file transfer and native goal pause.
Owns the selected source alias and optional pinned source alias; pinning keeps that
selection fixed and protects the session and project until explicitly unpinned.
The same Runtime/Store accepts a constructor-authorized practice learning scope
(`noExercise: false`, with its actual session source; the source-less
`noExercise: true` scope is retired and refused with
`vibe64_learning_scope_invalid`) and atomically retains its immutable
owner/attempt/pin/conversation binding. A practice scope reuses the original
actual-source creator, descriptor, Genesis environment and Git owner.
It preserves the existing supported storage format, archive history and native
state readers; it does not authorize Training content or create a parallel
runtime. Historical learning reads cannot acquire an executable root; no browser
selects a Learning session.
Sessions exposes the open/archive actions and bounded discovery; Runtime retains the stored descriptors, archival history, Git workspaces and native state readers. It does not own teaching content or UI presentation.

### Source
- Directory `packages/vibe64-runtime`

### Program
- `genesis/program/runtime/development-copy.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `src-lib` Editor support

Provides browser-side support for editor presentation and exact source navigation: reference parsing, display policy, shared constants and focused utilities used by views and composables. It also holds the shared Learning environment (L) controller, which owns only what L displays (open or minimised, surface, selected lesson step and its read results) and calls the Training actions for every change. These helpers operate within the editor and do not own server storage, provider lifetimes or project authority.

### Source
- Directory `src/lib`

### Program
- `genesis/program/training/learning-environment.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `tooling` Development tools

Owns the shared compact runtime builder, npm artifact preparation, isolated
installation proof, and the complete development preview with its bundled
example project. It also owns development source selection and disposable dependency
composition shared with composing applications; production package pins stay separate.
CI's own runner preparation lives here too (`tooling/ci`): the step that gives apt the
Ubuntu archive before the browser's system packages install. Core owns the numbered persisted-state upgrade runner and its completion ledger. Composing applications supply their own runtime requirements and coordinate stopped-service upgrades before activation.

### Source
- Directory `tooling`

### Program
- `genesis/program/operations/runtime-release.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `docs` Documentation

Explains how to operate and extend Vibe64.

### Source
- Directory `docs`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `examples` Examples

Demonstrates supported projects and workflows.

### Source
- Directory `examples`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `src-assets` Assets

Provides images and other UI resources.

### Source
- Directory `src/assets`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `claude` Claude guidance

Stores project-specific agent guidance.

### Source
- Directory `.claude`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `github` GitHub workflows

Defines repository automation.

### Source
- Directory `.github`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `opencode` OpenCode guidance

Stores project-specific agent configuration.

### Source
- Directory `.opencode`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-core` Core primitives

Provides the shared paths, errors, request/context helpers, the editor's name for atomic file publication (`atomicFile.js`, re-exporting the Atomic file writer), the personal star store (one person's starred files or pages in a project) and state-upgrade facilities used by Vibe64’s product packages. It defines common mechanics without owning project, session, teaching or conversation policy.

The shared upload byte policy keeps Files, chat HTTP admission and browser validation aligned; each product service retains authorization, streaming storage and cleanup.

Persisted-state upgrades use the existing numbered registry, preflight, backups and retry rules. Product services supply the data and admission boundary; normal reads do not silently repair historical state.

Owns the learning space (`learningSpace.js` with the Project context): practice projects live only in their learner's namespace `<root>/<learnerKey>/<practiceId>/<slug>`, apart from the catalogue, on both hosts, with their runtime roots in the shared `<systemRoot>/projects` inventory. It owns the practice slug and ID, the immutable schema-2 training marker, the one practice scope, the learning-space listing and the one admission rule: a person opens only their own practice project, and work without a person is admitted as the marker's learner. A catalogue entry with a retired training marker is skipped with a one-time warning and never fails the normal projects' listing. The host supplies only the space root; Training owns lessons, attempts and the Practice list.

Owns the editor server's crash records (`crashRecords.js`, Node only, read by hosts' own reports too) and the crash watch that writes them (`crashWatch.js`): one private JSON file per abnormal end under `<systemRoot>/editor-private/crashes/records/` (the editor's private state, since `20261224-crash-records-private`), the newest 100 kept and the removed ones counted, running markers whose process died without a trace recorded at the next start, and who acknowledged each and when.

Owns held work (`heldWork.js`, `@local/vibe64-core/server/heldWork`): work a request starts and answers before it ends, so a slow dependency never keeps a request past a hosted edge's minute. One work runs per key and later runs join it; a run answers with the work's result when it ends within two seconds, and otherwise held, with an operation id and the stage it waits on, readable with its outcome for 15 minutes after it ends; each work's timing is logged when it ends, with each stage's start from arrival (`stages`) and its duration (`stageMs`; the held answer's `answered` mark is no stage), and the fields its caller names, such as the archive's `sessionId` and `requestId` (`createHeldRequests`'s `scopeNames`); a failed outcome also names its error's code and the first lines of its message (`error`), never its output. The Main chat send (`heldMessages.js`) is built on it; a host's long routes can use it too. The caller owns the key, what the page reads and any record that must outlive a restart.

Owns the project's saved versions record (`savedVersions.js`, `@local/vibe64-core/server/savedVersions`): one JSON file, `<projectRuntimeRoot>/saved-versions.json`, holding the newest 200 versions Save made in the project, each with the saving session's id, name and time, written atomically with the shared file mode under the caller's lock. Sessions records each Save in it and reads it to name who saved the newer versions a session behind main is told about. A missing or unreadable record reads as empty and never fails a caller.

Owns the session timeline (`sessionTimeline.js`) and its reader, `vibe64 timeline` (`sessionTimelineCli.js`): one bounded, private JSON-lines file per session under `<projectRuntimeRoot>/timeline/`, holding event metadata only; it makes only that folder, never a removed project's runtime folder. Each package records its own events through it (Sessions the browser connections, Terminals the turns, conversations, engine processes and server stop, AI tasks their windows, and the route wrapper here the failed session requests); none reads it back.

Owns the editor's outbound requests to an address a person or a session names (`outboundFetch.js`, `createOutboundFetch`): it resolves the name itself, refuses an address by its policy (`public`: no loopback, private, link-local or own-network address; `notMetadata`: only where clouds answer their metadata), connects only to the address it checked, follows no redirect and reads a bounded answer; custom AI endpoints, Health's probe, integration discovery and Packages' registries go through it. Owns the one secret-name rule (`shared/secretFieldNames.js`: field names and text assignments) that the server log, problem reports, Preview diagnostics and failed commands' details use, and when a rule that ends unused records first ran on this editor (`ruleStart.js`), so personal access tokens and sign-ins from before it count from that moment.

Owns where the stores that may hold secrets live (`privateStores.js`, `@local/vibe64-core/server/privateStores`, with what an entry below the state root is in `privateStoreEntries.js`): AI connection keys, Development Env values, Colleague's transcripts, archived Learn transcripts, the state upgrades' backups, finished project archives and the person's publishing store are in the editor's private state (`<systemRoot>/editor-private`), each store a folder of its own holding the paths it had below the state root, through `privateStatePath` and `privateProjectRoot`; it moves what earlier editors kept below the state root by rename on the same filesystem, never a copy (`moveFormerStores`: the backups' folder and each finished bundle whole, the other stores' files gathered once into a fixed-name folder renamed into place whole, a link, a special file, a second name or another filesystem refused by name), run by `20261201-private-secret-stores` and the editor's start; and deletes, unread, the old copies release 20's copy recorded, gathering by rename what its archiver left part way (`removeFormerCopies`), run by `20261202-former-secret-stores-removed`; and moves each archived Learn transcript Training kept in its practice archive bundle below the state root to the same path in the private state, by rename, refusing as the stores' move does (`moveArchivedLearnTranscripts`), run by `20261203-archived-learn-transcripts`; and moves the person's publishing store Publishing kept below the state root (`publishing/`) whole into the private state by one rename, every path in it checked first and refused as the stores' move refuses, each folder 0700 and file 0600 (`movePublishingStore`), run by `20261203-publishing-private-store`; and moves each open or closing session's trusted records (`trustedSessionRecords.js`, `@local/vibe64-core/server/trustedSessionRecords`: the metadata values and conversation records the editor trusts to pick a person, a credential or a permission, which it keeps at `editor-private/projects/<key>/sessions/<id>/`) from the session's own folder there, file by file by rename, a link or a second name left unread and another filesystem or a taken place refused (`moveTrustedRecords`), with each project's publishing records (`publishing/`, whole), each page's refresh record and script, and `ai-connections/routing.json`, run by `20261203-trusted-records`, before which the upgrade command runs earlier upgrades with the records in their former place (`inTrustedRecordsFormerPlace`). Each store's owner reads and writes only there; engine homes and runtime folders stay where the engines run.

Owns the project record's deletion marker (`projectDeletion.js`, written through `workspaceProjectRecords.js`): when a deletion started, the steps it finished, and, once it fails, why (`failure`: code, the message's first lines, time) until a Retry begins it again; Projects' archive lifecycle drives it and a host's Projects page shows the reason.

Owns the project runtime's open state (`projectRuntimeOpenState.js`): `runtime/open.json` under a project's runtime root while it is open, and `runtime/closed.json` with the reason and time of its last close, kept until it opens again. A missing or unreadable close record reads as no reason (`closeReason: ""`) and never blocks an open; Terminals decides when to open and close. `projectRuntimeStatePath` names the place of any small record in that `runtime/` folder, for its other owners too: Terminals keeps the project's sleeping Previews there (`runtime/sleeping-previews.json`).

Owns the planned restart reader (`plannedRestart.js`, `plannedRestartNotice.js`): the host's notice file and its validity rules, the one list of crucial operations and their refusal, and each notice's durable record under `<systemRoot>/editor-private/planned-restarts/`, which no session can write. Each owner refuses its own crucial operation through it; Terminals steers the running AI turns and resumes them, Studio Health serves the banner's status, and a host gates its own operations through the `vibe64.planned-restart` token.

### Source
- Directory `packages/vibe64-core`

### Program
- `genesis/program/operations/planned-restarts.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-execution` Command execution

Owns the bounded workspace cache-maintenance command purpose and its daemon-only scratch-path admission.
Owns how long an archive command may run (`archiveProgress.js`,
`@local/vibe64-execution/server/archiveProgress`): a pack runs while its archive
keeps growing and an overall bound grows with the bytes handled, never a fixed
limit; Projects' deletion, Session runtime's archives and a host's dump checks use it.
Owns managed command execution and its native stdio
transport, PTY admission/I/O/subscription/cleanup and workflow accounting. Its
command spawner is the one starter of the editor's finite commands; besides
it, only long-lived starters, once per owner, and one finite exception (the
synchronous Git identity read) start processes directly. Conversation
engines consume this host facility; JSKIT owns their command/protocol setup.
The existing runtime registry owns language-toolchain paths, managed command
guards and dependency fingerprints. Hosts install the packs; project operations
declare their commands and required tools.
Owns a session unit's view of the workspace (`host/sessionView.js`): each project's `sessions/active`, the session
helpers' folders and the sessions' secrets folder are empty and read-only in it, with the folders of the sessions
the request's `sessionView` names bound back (Terminals answers it), other sessions' temporary folders hidden and,
of the per-project service folders, only those of the projects the view names; root checks each folder, and only an
owner session gets the owner's credentials bind. Owns the editor's Git rules for its own Git commands
(`gitRepositoryConfigCheck.js`, `gitRepositoryLayout.js`): a repository whose own config names a program Git
cannot switch off, or that is not its folder's own, is refused before the command runs.

Terminal orchestration supplies workspace preparation policy; Genesis supplies declared operation recipes. This subsystem runs admitted finite or managed commands and owns their process, PTY and resource lifetime. It reports execution evidence without interpreting Program descriptions or admitting application work.

### Source
- Directory `packages/vibe64-execution`

### Program
- `genesis/program/execution/workflow-accounting.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-genesis` Genesis boundary

Provides the sole Vibe64 boundary to Genesis’s project contracts, prompts and inspection results. It transports the canonical subsystem and Program facts and interprets Vibe64-owned operation sections such as workspace preparation, outputs, deployment, Staging data and packaging.

Genesis owns the portable explanation grammar, explicit directory ownership, Program membership and required main source. This package does not generate a competing subsystem list. Execution and application services implement the operation recipes; Genesis descriptions are explanatory evidence rather than runtime instructions.
Its agent specs (`./server/agentSpecs`) print each section's grammar from the
parsers' own entry tables for `vibe64 spec`.
It is Vibe64's one reader of Genesis's passes and their committed record of runs
(`listGenesisPasses`); since 26 Dec 2026 that record is written only by
Genesis's own `pass finish`, which Vibe64 runs through its pass-run adapter
(Terminals' `genesisPassRun.js`). It also reads, for a pass's next
run since a commit, Genesis's changed ranges with their context, the files
deleted since and whether the run falls back to the whole app
(`listGenesisProjectChanges`, `inspect changes`), and a pass or Master pass's
run status from its log (`inspectGenesisPassRun`, `inspect run`). The pass
prompt it composes, and the session guidance, tell a pass's AI to work through
the pass's ledger in place of the checklist parts, `Files:` lines and
`Deep run:` line Genesis's DEEP RUN asks for (`passLedgerGuidance.js`).
Its process starter (`genesisProcessStarter.js`) starts each Genesis command through Execution's spawner and gives
each `git` command the editor's Git rules first; a Stack's Verification commands never reach it: the boundary's
verify takes the caller's project command runner and refuses a call without one.
The boundary validates Connected development declarations with the existing
Workspace setup command grammar. It returns an exact recipe identity; it does
not allocate source, run treatment commands or certify source consumption.

### Source
- Directory `packages/vibe64-genesis`

### Program
- `genesis/program/execution/resource-estimates.md`
- `genesis/program/projects/application-deployment.md`
- `genesis/program/projects/staging-data.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-deploy` Deploy engine

Turns a project's Stack into what runs at a provider: Production's needs, the package each service runs, the Plan, the record of what was made and the steps that make it, with one adapter per provider (mobilynet, Google Cloud, AWS). It runs only in the editor, which gives it the credential, the record's place and the prices; it knows no host and depends on no editor or JSKIT package.

### Source
- Directory `packages/vibe64-deploy`

### Program
- `genesis/program/deploy/deploy-engine.md`

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-vibe64-atomic-file` Atomic file writer

Vibe64's one way to write a file in place (`writeFileAtomic`, `writeFileAtomicSync`): the whole content in an exclusively created `.vibe64-write-<uuid>.tmp` beside the file, renamed (or linked, to create it only when missing) into place, durable unless a writer asks otherwise, with an optional check between the complete content and its publication. Plain Node with no dependency, so the privileged helper, Genesis, the deploy engine and the editor's packages all use it, and the preview browser's worker embeds its text. `tests/server/handWrittenAtomicWrites.unit.test.js` refuses a temporary file written and renamed into place anywhere else. Each writer keeps its own file's path, modes and durability.

### Source
- Directory `packages/vibe64-atomic-file`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.

## `packages-studio-terminal-core` Terminal primitives

Supplies common terminal paths, runtime identity and credential-home facilities for the terminal and native provider consumers. It supports shared account/runtime isolation without owning a separate conversation or process registry.

Execution retains process and PTY lifetime; Terminals supplies product admission and provider preparation. Consumers use these common facilities to address the same existing resources.

### Source
- Directory `packages/studio-terminal-core`

### Program
- Nothing.

### Data owned
- Nothing.

### Data used
- Nothing.
