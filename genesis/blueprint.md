# Blueprint

## The editor

Vibe64 is the visual, managed shell around Genesis for people building software
with an AI coding agent.

The initial document shows a calm, branded loading screen as soon as it arrives,
before the editor's styles and JavaScript: the Vibe64 logo and name, a slim
loading bar and one quiet status line, in the editor's light or dark colours. It
remains visible during initialization, offers a page reload when the editor has
not started after about ten seconds, and explains a failed download or
initialization, with the reload, instead of leaving a blank page or a loading
message that never ends after failure. The editor itself downloads in few files,
so a slow link waits on its bytes more than on round trips.

Dashboard sections use a compact navigation selector on small screens while
keeping the active form mounted across viewport changes. Resizing does not
discard its unsaved values, validation feedback or loaded results.
Full-screen mobile terminals expose an Exit full screen control that restores
page navigation without stopping the process. Full screen reopens that view;
collapsible task output retains its Collapse control.

## Projects and sessions

People can open or create a project, work in isolated sessions, and have a
direct conversation with the agent while seeing the source, changes, running
application, environment, and the system's explained structure in one place.
Each session keeps valuable work recoverable and separate from unrelated work.
Sessions with an unsupported format or unexpectedly missing checkout remain
visible in an attention notice while healthy sessions stay usable. People can
recheck them and copy recovery details for their administrator. These notices
do not start AI repair, convert formats, or remove stored work.
An in-progress new session stays out of the session list until its checkout
creation finishes, so a refresh does not mistake it for lost source. Interrupted
creation remains diagnosable after its creating process has stopped.
Assistants have one discoverable command entry point for the session's preview,
browser tests, environment, database and GitHub tools. Existing individual
commands remain available so earlier conversation instructions keep working.
The top Preview toolbar can stop only the selected session's application and
managed browser without closing its chat or source. That choice survives editor
reopening and blocks incidental startup until the person or agent deliberately
starts Preview again. Scoped browser tests restore the prior stopped choice.
The chosen output and its parameter values remain saved for the next Start,
including after an editor restart or a temporary browser test.
Opening a project shows loading while its sessions are being fetched, including
when restoring the last selected session. It does not imply creation is blocked.
Opening a project link reopens its runtime before chat and Preview load, including
when returning with cached data. A failed opening or project-data load offers
Try again without requiring a browser reload. Recovery refreshes the project
data and retries opening; repeated failures keep the action available.
Opening the same project in another browser tab refreshes its runtime activity
without making existing tabs reload unchanged project data. Returning to a tab
reuses a recent repository check shared by the server; source-change events
still request an immediate fresh check.
Switching between loaded session tabs reveals their existing chats without
reloading history, repeating assistant preparation, or rechecking known repository
state. Hidden chats continue receiving live updates. Initial loading, a lost
connection, changed assistant configuration and genuine data changes still have
their own checks; ordinary tab switching does not itself disable Send or Save/Update.
Session tabs keep showing active assistant work while another session is selected.
This includes sessions not yet opened in the current browser view.
Tabs inspecting the same session share an already-running worktree inspection;
completed results are not cached, and different projects stay independent.
Clicking an already-selected dashboard tab keeps the conversation and dashboard
mounted; repeating navigation retries opening only after an opening failure.
Dashboard page titles share one Material typography style. Session history keeps
its refresh action beside the heading, including on small screens.
Warnings use the theme's amber warning roles in light and dark themes, with readable text
and restrained accents. Setup notices pair a soft warning surface with dark or
light foreground text appropriate to the theme; disabled actions remain legible.
GitHub-connected projects offer one Issues/PR entry in the project-wide Dashboard
menu, including when no session is open. Tabs return to the issue or pull request
list while retaining its filters and pagination. Opening it collapses the Dashboard menu
to give the list and conversation room, with a direct route back. People can
filter open, closed or all issues and select one or more repository labels to
match together. Clicking a label in the list or issue details searches that label
using `label:new` or `label:"some label"`, keeping the selected issue state and
returning to the first page. People can also type these qualifiers alongside
text or an issue number; typed and selected labels must all match.
Issue lists load 25 at a time and remain browsable beyond 1,000
issues with state and single-label filters. Title and description search or
multiple labels explain GitHub's 1,000-match limit when needed. Entering an issue
number, with or without #, finds that exact issue within the selected filters.
Issue descriptions and comments display GitHub's formatted content and attached
images, including private attachments available to the connected account.
Coding agents retrieve GitHub-hosted ticket attachments through the authenticated
managed GitHub CLI, using the connected account without extracting its credentials.
Images fit the available pane width; editing preserves the original Markdown.
People can read an issue and its paginated comments, add a comment, and close or reopen it when their
GitHub permissions allow. People can create an issue with a title, Markdown
description and repository labels, edit issue titles and descriptions, and edit
comments when GitHub permits. Failed edits keep their inputs. Existing issue
labels can be edited individually or in bulk: select rows or all issues on the
current page, then add or remove labels while preserving other labels. Selection
clears when changing pages or filters. Partial failures retain only the failed
issues for an explicit retry. Descriptions
and comments support immediate @username suggestions from repository collaborators
and everyone participating in that issue. New issue descriptions suggest
collaborators too; keyboard or pointer selection inserts the username while
preserving the surrounding draft. Unavailable suggestions never block typing.
People with repository write access can create labels from the issue browser or
label pickers. A small form offers a name, colour swatches, a custom colour and
a live preview. A label created while choosing issue labels is selected immediately;
the issue draft stays intact. Duplicate names are explained and failed creation
keeps the form's choices.
Labels retain their GitHub colors with readable text in either theme. The issue browser
uses the available pane width, with Dashboard, Refresh and New issue in
one toolbar row and no extra heading or repository subtitle. Both browsers keep
the toolbar, underlined tabs and filters close together, with compact list rows.
Issue labels sit beside their title when space permits and wrap when needed.
Pull request branch details share the metadata row when space permits.
GitHub remains the authority; actions use the person's
connected account. Unsent comments survive navigation within the same browser
tab. Submitted comments appear immediately with a posting status. Failed comments
retain their text and an explicit Retry action in the conversation, including
after navigation in the same tab. Retrying leaves a newer draft intact.
A comment posted through Vibe64 gives other viewers of that project a short
notification and refreshes the issue conversation without clearing their draft.
This uses the existing realtime connection and shared snackbar; comments posted
directly on GitHub appear on the next refresh.
Agents run `vibe64-helper github refresh` after GitHub changes to refresh that project's
issues, comments, labels and PRs through the same realtime connection, without
clearing browser drafts or filters.
When assistants refer to this project's issues, they prefer links that open the
issue inside Vibe64 and may also provide the GitHub link.
Ordinary links to pages in the current Vibe64 app change the route without
reloading the app, including root-relative paths and full URLs on the same origin.
A link to a file in any chat opens it in Files, in the area it is really in
(Repo, Session Dropzone, the owner's Session, Project Dropzone or Project
Backups), whether written as an absolute path, a path in the session's source or
one below a folder the coding agent knows by name, and including a path through
a link into another area; a link anywhere else opens nothing and says why.
External links, downloads and deliberate new-tab clicks retain their browser
behavior.
Projects without a GitHub repository do not show Issues/PR,
PR session actions, or PR publishing controls.
Pull requests has the same project-wide, full-width Dashboard presentation.
People can filter and search PRs, read descriptions, and open an open PR with a
writable source branch as an isolated session. Its exact head commit and
server-resolved source repository and branch become that session's authority.
The description is available to the assistant. Save and Update use the PR head
branch, including writable forks, and the destination stays visible in chat.
Session actions also offer Create pull request: review the title, description,
and draft choice, publish work on a new branch, and create the PR. The session
then keeps saving to that branch. Interrupted publishing retains that destination
and an explicit retry checks for an existing PR before creating another.
Creating a PR and saving further work keep publishing to its source branch.
Once a PR exists, the session's PR action opens its existing Dashboard detail.
There people can mark a draft ready for review, merge the target branch into
the PR branch, and merge the PR into its target using a repository-enabled method.
Checks, review requirements and merge blockers are visible beside the actions;
GitHub remains available for reviews, conflicts and repository rules.
Actions recheck the reviewed PR destination and commits with the person's account.
An accepted asynchronous branch update is shown as pending, with Refresh to check
progress. Update session then loads changes from the session's own bound branch;
its label names that branch rather than calling this a feature-branch rebase.
Merging publishes the commits already on GitHub. Session work remains separate,
and people archive their sessions using the existing unsaved-work checks.
A session that saves to a branch of its own can bring in another branch, most
often main, as a merge commit; the next Save takes the merge to its branch. The
Branches tab beside Git log shows every branch with its last commit, author and
date and how far it is ahead of and behind the session's branch, and opens one
to its commits and files. A session saving to another branch says in its tab's
details how many commits it is behind main, with Bring in main.
Git log belongs to the project-level Dashboard navigation, above the active
session's tools. Current changes remains a session tool. Reviewing saved history
keeps the selected session context for any update or reconciliation action.
Current changes uses the full project pane, with the dashboard menu hidden and
a Dashboard button, so file differences have room to read.
People can drag the divider between changed files and their difference, or resize
it with the keyboard. This browser remembers the width; narrow panes stack the
files above their difference.
Resizing chat keeps its contents, divider and project pane aligned through the
smallest supported width.
Archiving immediately makes a session inactive and selects the previous available
session. Its gray tab remains while Preview, AI work, and other tools stop and
its workspace is archived in the background. A visible status beneath the tabs
names the closing session, current stage and elapsed time, including after reload.
Long waits explicitly state that completion is still unconfirmed. Success removes the tab; failure
restores its availability with a warning. All open tabs observe the transition.
Stopping a terminal or replacing Preview waits for confirmed process shutdown
and required cleanup. Queued or slow cleanup stays visibly closing instead of
becoming a failure solely because time elapsed. A replacement cannot start
until that cleanup finishes; realtime notification delivery does not delay it.
Stopping a Codex turn also stops the commands it started, including commands
whose startup finishes after the interruption. Older background work and other
conversations remain available when those commands stop successfully.
After a server restart, admitted archives resume from durable progress. Failed
recovery preserves the evidence and requires an explicit retry.
Hosts can register preparation before ordinary archival removes resources and
source, and before renewal archives its stopped predecessor. Failed preparation
uses the existing archive or renewal recovery path. Fully published archives
can be inspected through a guarded server operation. These extension points add
no automatic history deletion or context rotation to the standalone editor.
Explicit host operations can inventory and retire verified native histories,
replace idle native context using a supplied continuity briefing, and expire
archived attachment payloads while keeping text. Native-only forks and new chats
are discovered as candidates; hosts own preservation, exclusive ownership proof,
retention dates and user-facing policy.
Modern Codex retirement also requires a bounded export of native readable history
and goals, alongside available rollout artifacts. The provider verifies the same
content again before deletion. Hosts receive normalized chat text for durable
retention; these exports do not promise a resumable native database backup.
All three provider owners supply attachment-free readable text with available
branch and message provenance. OpenCode exports large histories in bounded
pages; an incomplete or oversized export prevents deletion. An archived host can
atomically publish text and recovery artifacts in the existing session archive
before native deletion, and later prune exact artifact paths through the same
archive owner.
Selecting a session shows incoming saved work as soon as its version check
confirms it, while the file-change details continue loading in the background.
The chat header gives three session tabs room to show their labels, hides the
new-session plus when all three slots are occupied, and groups Save beside the
session actions.
After the first accepted chat message, the Quick helper gives an unnamed
session a short, one-word display name in the background. People can rename it
from the session details or ask the chat to do so. Their chosen name takes
precedence over an automatic suggestion. Names never change session IDs,
directory names, branches, or URLs. Naming failures do not interrupt chat.
Hovering or keyboard-focusing a session tab for one second shows its basic
details. Every tab, on every device, shows its saved-work icon, and that icon is
the button that opens the same details by click, tap or keyboard without
switching sessions. The details always say where the session's Save goes, its
repository in short form and its branch, and mark a branch other than the
project's main branch, so a session saving elsewhere is obvious; the Save
review and the Save button's hint say it the same way.
Selecting a session keeps those details closed until the pointer leaves and
enters its tab again; the focus the editor moves to a new session's tab after
creating it keeps them closed until the pointer moves onto that tab or the person
moves the focus to a tab themselves. Deliberate keyboard focus and its saved-work icon still
make the details available on demand.
Files separates the repository, a per-session Session Dropzone, and the session's
read-only runtime tree with distinct area icons. The workspace owner can browse
Session files, including archived history; other project members see Repo and Session Dropzone. People and the AI can exchange files outside the repository through
the Drop Zone. People can upload, drop multiple files, download, create and edit
text files, rename, and delete its contents. Files and chat attachments accept individual uploads up
to 500 MiB. This temporary exchange is excluded from saved work
and archives and disappears after successful archival; a renewed session
starts with an empty Drop Zone.
The project Dashboard's **Project files** page holds two areas shared by every
session of the project, outside Git and session archives: **Project Dropzone**,
whose files stay until someone deletes them, and **Project Backups**, temporary
storage whose daily maintenance deletes files 14 days after their last write or
filesystem change; Files shows each backup's expiry date. Project Backups is not
an automatic project snapshot. Archiving or renewing a session backs up its turn
checkpoints there, as one Git bundle per repository holding only what the
session's base commit lacks, so it takes seconds whatever the history; archive
and renewal never wait or fail on it, and a backup that could not be made is
said with the archive's success and recorded with the session. Users and coding agents can add files to both
with the same Files controls.
The project Dashboard's **Pages** list holds pages the AI made: reports,
comparisons, dashboards, diagrams and status overviews that everyone with access
to the project can open. A page belongs to the project, never to the repository,
and records who made it, in which session and when it last changed. The list has
Current and Archived tabs; a page can be opened, archived and restored, and only
an archived page can be deleted. A page keeps its last ten layout versions and,
apart from them, its last five data refreshes, and any of them can be brought
back as the newest. Any page link in the chat, the AI's or
one a person pastes, shows as a card with the page's title, last update and Open,
which shows the page beside the chat, like Preview, with Open in new tab for the
whole screen. Each person can star the pages they come back to, on a page's
chat card, beside its open title or in the Pages list, where their starred pages
come first; stars are personal, shared by every session of the project, and the
chat's **Starred** menu lists starred pages above starred files so one click
opens a page beside the chat at once. A page can keep itself up to date: asked
for one, the AI builds its layout to read a `data.json` and sets a refresh every
15 minutes or more, or daily at a set time. Vibe64's server then writes the page
new data from the project as last saved, as the person who set it, usually with
a small script and no AI, or as a short AI task in that person's session when
gathering the data needs judgement. A failed refresh keeps the last good
version, three in a row pause it, and the Pages list shows each page's schedule
and state, with Refresh now, Pause, Resume, Cancel and the log of its last runs;
Refresh now runs as the person who presses it, and Resume makes the refresh
the resumer's. When someone else changes a page an AI refresh keeps up to date,
that refresh pauses, naming who changed it, so no one's AI and access act on
another person's change until someone resumes it;
archiving a page stops its refreshes. The AI offers a page in one line when a
result reads better as one, makes it without asking when the person says it is
for others or for later, and updates an existing page instead of making a
second one about the same thing. A page is untrusted: it shows only its own
files and cannot see Vibe64, the viewer's sign-in, other projects or other
pages, or send anything anywhere.
Uploads go straight into the open folder with no further step, in Repo too,
where the current folder is the open file's folder and uploaded files are
ordinary session changes; no partly uploaded file is ever visible to Git or Save
work. Each file shows
its own progress in bytes and percent beside a total for the batch; anything not
finished can be cancelled, which leaves no partial file, and a failed upload
shows its reason and can be retried. A name that already exists is asked about
once per batch: Replace, Keep both (the new item gets a number) or Skip. Items
can be moved or copied on the server, without downloading them, between any
writable areas: Repo, Session Dropzone, Project Dropzone and Project Backups.
Session files can only be copied out. From Project files, items can also go into
the Repo or Session Dropzone of the session open beside the Dashboard. Moving
into Repo is an ordinary session change to review and Save.
Files refreshes after the assistant finishes a turn without discarding the
person's place or unsaved edits. People can download individual files and keep
personal project-wide stars, reachable from chat and the file browser in any session.
Code explanations use the person's Explain & check model and show which AI
answered. A team member's explanations use the team setup, even when the main
conversation uses the owner's personal account. An explanation answers only the
person who started it: another person cannot follow it up, stop or delete it.
Changing the effective AI connection or user requires a new explanation before
follow-ups can continue. Stop and Close remain available without AI access.
Opening a binary or oversized file from chat or Files keeps its filename visible
and offers Download without placing it in the text editor.
Images (PNG, JPEG, GIF, WebP, AVIF, BMP, ICO and SVG) open in place in every
Files area, fitted to the pane with an Actual size switch, their dimensions and
size, and Download, Move or copy and Delete beside them. Arrow keys step through
the folder's images and Esc returns to the folder. SVG is always shown as an
image, never as live markup; in Repo it opens as its image with its source one
click away. An image that cannot load offers Try again.
Markdown files open formatted, with their source one switch away. Since an AI
writes them and a picture can name any web address, the formatted view loads
no picture: a picture of one of the project's files shows as a link that opens
it, and any other as its description.
The file browser keeps starred filenames on one line and starts larger lists
collapsed.
Open file and Find in files use indexes for each project working session,
including ignored files. Indexes live outside the source tree and survive server
restarts. Content indexing reads changed files instead of rebuilding unchanged
content; progress stays visible while results fill in. Editor-created filenames
are discoverable immediately; Refresh picks up outside changes, and subsequent
searches also refresh discovery after a short interval.
On phones and tablets, Files prioritizes the open file. Repository browsing and
search stay hidden until requested, and choosing a file returns to its contents.
A compact toolbar keeps the filename and Save visible, with other actions in a
menu. Drop Zone and Session previews also use a compact file toolbar.
Chat responds to confirmed message acceptance and interruption immediately;
background bookkeeping must not keep Send, Stop, or the saved-commit cleanup
prompt busy after that confirmation.
Send and Steer clear submitted text immediately so people can write their next
message while delivery is pending, with failed messages kept recoverable.
During active work, people can attach images and files to steering messages
and submit further steering before earlier delivery finishes. Each undelivered bubble is visibly Pending, and messages are delivered
in order. A failed bubble shows its error and Retry, which reuses that message's
identity and preserves the current draft.
An interruption failure stays visible without covering the composer or its retry controls.
Once an unsent request is fully cancelled, its old error notice disappears,
including after reload. Unfinished cleanup or uncertain delivery stays visible.
Repair conversations keep their input and action buttons visible on small screens.
Required workspace preparation is a neutral action notice with one Prepare
workspace control; actual setup or startup failures retain error diagnostics.
Main chat, temporary chats and AI tasks restore uploaded files visibly alongside saved drafts.
New uploads keep existing files, and removing one updates its numbered references.
Long drafts scroll inside the input; repair details start collapsed, and a shared
connection notice replaces repeated reconnection warnings. An open page notices a live
connection that died without the browser saying so (sleep, a frozen tab, a network
change) and reconnects once it is visible again, and every reconnect re-reads what
the page shows: the chat, the session, the plan line, GitHub and integration panels,
the Pages list and a page open beside the chat; the Pages list and an open page also
follow page changes live. Coming
back to a visible project that idle cleanup closed meanwhile reopens it; a project
closed on purpose stays closed, a hidden tab reopens nothing, and a failed reopen
keeps a visible Reopen. Preview names an idle close ("Closed after 30 minutes
idle") and offers Reopen for any closed project. Failed automatic repair
requests show a short description instead of internal agent instructions.
Generated repair instructions stay with the request, separate from the editable
draft. Recovery snapshot warnings explain that working files remain and chat can
continue, with technical details collapsed and scrollable. Dismiss hides the exact
failure across browser reloads; new failures appear again, and a successful
checkpoint after an assistant turn clears the notice automatically.
The main chat composer keeps Chat mode, Add, Goal, plan allowance, and icon-only
Send together, with Stop beside Send while needed. Goal and available allowance
stay visible when menus are closed. Add holds left-aligned attachment actions.
Session header actions keep their normal spacing when the chat pane has room,
then use smaller icons and tighter spacing before the compact actions menu is
needed. They stay aligned right to preserve space for session labels. Update's
vertical commit symbol is distinct from the branching pull-request action.
New replies retain their answering orchestrator, model and thinking level when
the selection changes, formatted as `Orchestrator (model thinking)`.
Temporary and AI task replies keep that identity across tool progress and the final answer,
independently of the AI selected in Main chat.
Hovering a reply's name shows its saved model, provider and thinking choice.
Reply labels put the role first, followed by the orchestrator, model and saved
thinking level alone. An explicitly empty choice says "default"; missing
thinking information stays unknown rather than using the current settings.
Older replies without a saved AI identity simply say "agent".
Main chat offers Custom, Senior, Junior and Auto; temporary chats offer Custom,
Senior, Junior and Fix it with AI; an AI task's Chat offers Fix it with AI and Choose
model (Custom). Custom appears first and opens three fields:
Orchestrator, Model, Thinking. Apply saves the exact choice; Cancel keeps the
previous mode. Custom does not require configured role assignments or a Router.
Main chat's Senior, Junior and Auto modes run in the tool of the owner's Senior;
only Custom, or the owner's change in Models, moves a chat to another tool. An
unavailable destination or failed handover keeps the previous choice; active work
and unfinished goals must finish before switching.
A switch into Codex prepares its conversation for model routing before it opens,
even when the session already has an OpenCode or Claude conversation.
While the assistant starts or reconnects, the chat-mode menu shows connection
progress; mode and model choices stay available, while the Chat settings
switches wait for the connection.
Switching tools uses the existing conversation handoff. Both use one compact icon in the composer's bottom toolbar. The icon reflects the selected
mode and comes first. Its menu shows
effective model and thinking assignments and the selected role, including Router
in Auto. It uses the conversation's saved assignments and current account access
without loading provider model catalogues. Configuration and Send still validate
the selected models against their catalogues. The chat mode only chooses who
works. Below the modes, Chat settings first shows Automatically save
changes, on for new chats, which runs Save once finished work ends, in every
main-chat mode. Turning it off asks first through a confirmation that names what
is lost; Cancel keeps it on. Under it, Work in parallel, also on for new chats,
ends every request the chat sends its agent (the person's messages, workflow and
plan steps, passes and the plan's Review and Deslop) with one line asking it,
without compromising quality, to split everything first into its smallest
independent pieces and give each its own helper or subagent at once, keeping in
turn the pieces that share state or need another's result; it applies from the next request, and
chats without Chat settings (temporary chats, AI tasks, Fix it with AI and
lessons) always carry it. Where the host has measured how many helpers its
machine can run at once, the line asks for up to that many at once, the rest
as earlier ones finish; until it has, no limit is shown and the line asks for
all at once. The line also tells the agent never to wait on a notification
from something it has not started, and to say for what and until when it waits.
When a Claude turn of Main chat has written its reply and waits only on
background work that has all gone quiet for ten minutes, with nothing else
happening in the chat, Vibe64 wakes the agent once with a note of its own asking whether each piece
still works, and the working line says how long it has been quiet ("quiet for
12 min"). A helper agent that keeps working reports progress, so it is
normally not woken; a helper busy in one long step sends no progress meanwhile,
so it can be, and so can a long background command, which reports none, once
per quiet stretch. Neither the note nor the agent's reply to it starts a new
quiet stretch; a message or progress that arrives while the agent answers the
note ends the wait, and the next wait starts afresh. A turn that runs the same command again and again is woken once for
that command, asked what it waits for or to change approach; nothing is
stopped or slowed. Under that, Run full test suite after plan, on for
new chats and for chats from before it existed, runs the project's full test
suite once after a plan's Review and Deslop completes it. A project whose suite
takes too long can turn it off for a chat, after a confirmation in the same
shape as automatic save's (Cancel keeps it on): a completed plan then runs
only the project's quick check where the host has one, and is Done once it
passes (at once where the host has none), archived and saved as automatic save
says, without the suite, the chat says so, and the AI is never told the suite
follows; each item's own tests still run
while it is built. No pass ever runs by itself: a finished plan's one
automatic step is its Review and Deslop (see Plans and Passes below).
Direct Senior, Junior and Custom conversations answer questions or implement
requested changes without a temporary plan; their work ends with their own
agent's last turn. These names describe the model roles, not limits on the kinds
of work they can do.
Unavailable modes explain why and are identified as disabled to screen readers.
Recommendations rank connected, permitted models for every job in the order
Claude, Codex/OpenAI, DeepSeek, GLM, then a custom endpoint. Within native providers, Senior favours
Opus/Astra, Junior Opus with Medium thinking/Sol, and Quick helper/Router Haiku/Luna. Model dropdowns group
indented models beneath orchestrator headings, with provider/access details and
recommended or unavailable markers. Their separate thinking control shows the
selected thinking.
Equally suitable models prefer the
tool the role already runs in.
They preserve saved choices rather than silently changing models when the
catalogue or recommendation policy changes.
Connecting a newly usable assistant fills missing routing roles with compatible
recommendations and opens them for review. Native Codex and Claude sign-in open
this review from their confirmed login result, including immediate completion.
The connection review shows optional current-to-suggested model changes and their
access scope. Keeping current routing leaves the new connection available;
A routing setup failure
keeps the AI connected and appears in the review so the owner can finish setup.
Repeating setup preserves saved choices, including roles the owner deliberately
left empty. New main chats start in Auto with the default Chat settings.
User-created temporary chats inherit Main chat's role and custom model
choice when created. Main's Auto mode starts them as Senior, and a team member's
starts on Fix it with AI. Each temporary chat then keeps its own selection and can
change role independently; later changes in Main do not retarget existing
temporary chats. There is no temporary-chat default setting. Colleague's tasks
inherit the same way. Repairs are AI tasks and start on Fix it with AI. After
stopping a repair, the user can choose another orchestrator, model and thinking
level for it while keeping its repair instructions and history. Automatic
implementation tasks retain explicit Junior assignments. Bounded background tasks
use Quick helper.
Temporary chats and AI tasks never run Auto, working plans, a plan's Review and Deslop or automatic save.
Models is one screen with two setups: the owner's (Senior, Junior and Router
for main chat, then the helpers Colleague, Fix it with AI, Explain & check and
Quick helper) and the team members' (helpers only, Workspace-use models only).
Main chat always runs on the owner's setup, in the Senior's tool. Each row
shows its model and thinking, such as "Opus 5.5 · High", and names the tool
only when it is not the model's usual one. A helper that follows another role
reads "Same as Senior · Opus 5.5 · High" with Change. A row's Advanced appears
only when there is something to see: a subscription's required tool, or a Runs
in choice among the tools a key is connected in. Only the owner sees the
Owner (you) | Team members switch, and only once the team setup has a model or
the screen was opened for the team; a solo owner never sees team wording.
Team members see their setup read-only and change their own Colleague from
Colleague's model menu. Review recommendations lists only the differing roles;
Apply to form fills the draft and Save saves it. AI Accounts opens Models from
its Models summary; chat opens it through the Models cog, and Auto's missing
roles bring the first one into view. Advanced keeps only connection plumbing.
Main session creation and renewal show the main AI: the owner's Senior, or its
recommendation while Senior has no saved choice. A saved choice appears without
live model discovery, and whoever manages AI may run one new session on another
model instead.
Creating the first chat explicitly fills missing defaults, so included OpenCode
works without a credential-setup step. Reading those defaults does not save them.
The new-session dialog cannot be dismissed while creation is running. It closes
on success and allows retry or dismissal after a failure.
Owners can open Models directly over the chat, without visiting account
settings. Missing assignments point to this setup; other users are directed to
the owner. In Auto, Router only picks the model for each new request, Senior or
Junior, by cost and how hard it is, and respects an explicit Senior or Junior
choice: Senior for making, changing or extending a plan, questions about one,
review and hard design questions, decided from the latest message; Junior for
implementing and everything else. The request is then that level's own, on one
model to its end. A level is only a choice of model, never of what the AI may
do (the owner, 22 Dec 2026): Senior and Junior make, change, reopen and archive
a plan alike, in any chat mode and in a turn that only answers a question, any
turn acts on what it is asked at once, and nothing hands a request or a plan
change on to another turn. Making a plan never authorises building it. A Custom
chat makes and changes plans too, but Vibe64 starts no building turn there:
Implement plan, and a Resume or a message that would carry a plan's
building on, are refused, naming Auto, Senior or Junior, while a Resume
to the plan's Review and Deslop or final check goes on, and a failed final check
is only run again, never fixed. A Genesis pass run there still makes and builds
its own plan on the Custom model, as a turn the person asks in chat to build one
does (`vibe64-helper plan start` refuses no chat mode); once such a plan waits,
it goes on in an Auto, Senior or Junior chat. A turn
that may only tick the plan (Deslop or the UI pass typed on its own, Fix it
with AI, a turn with no running request) says so when it tries a change, and
how the person gets it.
Routing progress appears with the message, without a duplicate banner above the
composer.
A plan's steps are Implementation, Review and Deslop, and Completed, and once
the person approves it, it is on until they pause it and runs to the end; where
it can't go on by itself it waits for the person, whose next message carries it
on from the plan as it now is. It stays in
Implementation until every item is built. Each item names the items it depends
on (an indented "Depends on: none" or "Depends on: 1, 3" line, which planning
writes for every item; an item without one depends on every earlier item, so
older plans keep their order). The implementing turn starts every ready item
(every item it depends on built, not blocked, not already working) together,
each with its own helper or subagent and split again into subagents inside, and
Vibe64 names those items in the turn's message; only items that share files, a
database or test database, or a Preview or browser target, or need another's
result, run one after another. Planning keeps items small so as many as
possible are ready together. The implementer records each item's
state under it ("State: working", or "State: blocked: <why>" for an item that
needs the person, which holds back only the items that depend on it), runs each
item's focused checks and never the whole-project checks, and the server refuses the implementing turn's report
that the plan is finished (handoff, or complete) while an item is not
built. A plan change saved
during Implementation, handed to Senior by the implementing turn or asked for
by the person while the implementation waits for them, lets the implementation
go on in a new turn without the person asking. Nothing runs by itself at the end
of a turn, and no pass ever does, with one exception: once that report is
accepted, Vibe64 starts the plan's Review and Deslop, one turn on Senior (not
configurable; a Custom chat runs it on its own Custom model). It reads the plan's
changes against Plan and Progress, verifies every item against the code as it
is now, fixes what it finds within the plan, each fix proven by a test that
failed first, then deslops the same changes without changing what they do, runs
the focused tests for what changed and ends Done, completing the plan, Needs
you, or with rework handed back to the implementation, whose next finished
report starts a fresh Review and Deslop. When it can't start by itself (a lesson, Fix it with AI or
a goal holding the chat, or a refused delivery) the plan waits for the person
there, and their next message starts it: Deslop never rewrites a learner's code
without the learner's go-ahead. Once it is Done, the plan is Checking (unless the chat's Run
full test suite after plan is off: then only the project's quick check runs where the host has one, and the plan is
Done once it passes, at once where the host has none): the project's
whole Verification runs once, every part of it, and reports every failing part
at once (E80, 8 Dec 2026); once the parts have failed 20 tests
between them, something systemic is likely, so no further part starts, every
part's test runner is told that limit so it can stop itself, and the plan says
the check stopped after 20 failures. While the plan is Checking, the session is
waiting on background commands, and it says so wherever a session's state
shows: the chat's working line ("Still working · waiting on background
commands", with the suite's part), the session tab's busy sign (still, not
pulsing, when animations are off) and its tooltip, the plan bar and plan view,
the session list, and what Colleague and outside agents read; an idle project
is not closed while it runs. The plan bar shows Pause and Stop for the running
check, with or without an AI turn, and Stop stops it without reporting a
failure. A turn the person starts meanwhile is told the check keeps running,
that only Stop stops it, and that changing the code makes its result not count.
A Checking plan never outlives its check: after a restart in which nothing runs
or resumes it, the plan waits for the person, and their next message runs it
again. No
other step of a plan runs the whole-project checks (such as one whole run of
the test suite). Where the host runs checks (its check runner, a capability a
host provides; see docs/host-check-runner-contract.md) the host runs it;
elsewhere one AI turn on Senior runs it and reports pass or fail. A pass is
Done: the plan and its Progress move together to History and the work is
saved. A failure gets one automatic fix, shown as Vibe64's in the chat: the AI
is told what failed and to look at the environment the checks ran in before
the code, and its finished report goes through the Review and Deslop and the
final check again (the owner, 9 Dec 2026: "AI fixes it, re-checks once, AND if
it STILL fails, Stop, but always explained clearly why something isn't quite
right and what the user should do -- written in the ai message, not in a ...
banner"). Nothing else reruns by itself (the owner, 7 Dec 2026: "A failure in
the tests should stop things, with the correct message").
When it fails again, or couldn't run, the plan waits for the person with one
message it keeps for the AI (the failing parts, their first error lines and
where each full log is); the card shows only a short plain line, such as
"Waiting for you: the final check still fails after one fix", never commands,
check ids, file lists or error lines, and the AI gets one turn ("What failed in
the final check?" or "Why couldn't the final check run?"): it checks the
environment first and writes in its reply what failed, why, what was tried and
what the person should do, and fixes nothing.

A plan is on until the person pauses it (the owner, 14 Dec 2026: "It's insane
that it asks me to retry"): there is no Stopped state and no Fix it.
Only the person turns it on (Implement plan, Resume) or off (Pause). While it
is on, the AI's job is to finish it, and every message the person sends is the
plan's next turn, which answers them first and then carries on. Where the plan
can't go on by itself (the AI asked something, a turn ended unfinished or was
interrupted, two turns made no progress, the person pressed Stop, the AI waits
for something outside the chat, the final check failed after its one fix or
couldn't run), the bar says "Waiting for you: <why>" (or "Waiting for: <what>",
in the AI's words, for something outside the chat), the plan is still on, and
the person's next message carries it on: after a failed check it is one more
fix and check, their words first, and a failure after it gets its one automatic
fix again. Every stop shows its reason and Retry (the owner, 21 Dec 2026), which
goes on with the plan's next step at once, as their message would. While a turn
still runs beside the wait (the AI explaining why the final check couldn't
run), that turn is the state: the card shows it with Stop, Retry waits for it
to end, and the session doesn't read as needing the person until it does. The
card is one compact row, so it never pushes the message box out of view, with
Pause beside it. Pause lets the
current turn, or the running check, finish and record its result, and starts
nothing after it; while paused the bar reads "Paused · 2 of 6 built", messages
are ordinary chat that can't tick the plan or report it finished, and Resume
carries the plan on (a plan that was waiting for the person shows why again,
and their next message carries it on). Stop ends the AI's turn at once and leaves the plan on,
waiting for the person. Only the person's own messages carry a plan on: a
message from another session (such as "please update") or from Colleague is
answered as a request of its own, and never carries on, pauses or resumes the
chat's plan.
While the plan works, a message sent while the AI's turn runs joins that turn
and the plan goes on (the owner, 8 Dec 2026: "A plan continues when a person
speaks"); one sent between the plan's turns joins its next turn, and where that
turn's delivery is unconfirmed it checks it; one no turn received is answered
as the person's own request ("Answer my message above.") when the plan ends,
waits, is paused or starts its host check. A request to change the plan
mid-build hands the running turn over to Senior, who changes the plan, and the
build resumes by itself. Between the plan's turns a message with attachments,
or a named pass, is refused unsent, saying when to send it. While the host runs
the final check, a message reaches the AI as a request of its own and the check
goes on to its end, its result the plan's (E81); if the answer changed the
code, a pass counts only for the code it checked, and the plan waits for the
person. Nothing asks the person about the check, and a
question an earlier release left in a chat ("Run the full test suite?") is no
longer shown or answered. The plan's Review and Deslop stays light and never counts as
Genesis's Review or Deslop pass: when the plan finishes, whatever its final check
found, Vibe64 records neither, and a pass's record moves only when a run of the pass
itself is finished: Vibe64 archives that run's completed plan, after its final check
or as the person closes it, and Genesis, given the plan's own request, records the
pass in a commit of its own, which Save and Update keep, with the pass's work, as a
commit of its own. Saving partway through a pass records nothing. Inside a Master
pass no pass plan is recorded on its own: however the Master pass ends, Genesis
records each pass it settled, at the commit that pass had seen through, from the
Master pass's own run log only. An item that
names the whole run, in a plan made before this rule, is never ticked on focused
tests: the plan's Review and Deslop rewrites it into what the review proves and
records in Progress that the plan's final check runs the whole suite after it. Chat links to that session's plan
history. While a plan is open, the next step above the message box says how far
it is, read from the plan itself ("Plan: working · 2 of 6 built", or, while it
waits on the person's answer, "2 of 6 built, 0 tested · working on: A and B ·
blocked: C", titles as plain words without Markdown; "tested" counts only items
a test run Vibe64 recorded passed), its final check with the part running
("Plan: waiting on background commands · the full test suite, part 2 of 4 (unit
tests)"), waiting for the person with why and Pause, paused with Resume, ready
with Implement plan (also when items are built and nothing runs it), or done. A
plan behind its work never looks current: the plan says when the AI last brought
it up to date and how many of the session's files changed since ("Updated 47 min
ago · 12 files changed since"), and the next step adds the count while files
changed. The AI ticks each item as it is built, across the whole checklist when
work on one item builds others, and keeps the marks, State lines and Progress
current itself: Vibe64 records each implementation turn's item states and what
each changed file of the session's source holds as the turn starts, and refuses
the turn's continue, handoff or wait on the active plan when a file's content
changed during the turn and no item's mark, State or Checked line moved
(Progress alone moves none). A person's Save during the turn, and HEAD moved by
Save or Update, change no file's content, so they are never the turn's change. In Auto, Junior's work goes on to the plan's Review and Deslop, which
verifies and ticks every item, once its turn reports the plan finished, and so
does the work of a Senior, Junior or Custom chat in Main chat; what can't be
proven in the session becomes the review's Needs you question, numbered with a
recommended answer. Vibe64 states only these facts and never
judges which item a change built. Unfinished, interrupted,
replaced and unrelated plans stay current; a new planning discussion does not
silently replace them. A lesson's plan is built at every level, as main chat's
is, not only in Auto. A plan file that can't be read refuses every main chat
request, at every level and in a lesson or a pass alike, saying which file and
how to fix it; Fix it with AI and temporary chats go on.
A plan the person asks for while another is building, checking or waiting
never replaces it: it joins the session's plan queue, and Vibe64 itself, not
the AI, says in the chat where the plan stands; the AI repeats only that line.
The person may also queue a plan in another session of the same project, from
their own request, when they may start work in that session's main chat; a
plan is never sent there as a message. Once the current plan is completed and
saved (or archived, with automatic save off), the next queued plan starts by
itself in the main chat, as the person who queued it; with nothing current, a
plan queued alone starts at once. It first compares the plan with the code as it is
now, then builds it. Events such as the person's Stop or Pause of a plan, or a
save that didn't run, pause the queue, saying why, until the person presses
Resume queue. The Plan and history
window's Queued tab lists the queued plans in order; only the person who may
start work in the main chat reorders, removes or resumes them.
Interrupted-review notices disappear; errors and recovery actions remain.
Routing is visible before delivery, and each routed exchange retains its mode
and answering model. Auto planning restricts Senior to plan management. Junior
implements the active plan and records unresolved decisions for the user. Direct Senior and Junior may both edit application files when asked.
Steering stays with the currently working assistant. Stop ends the turn: the
next message is a new request, routed afresh, and never joins the stopped turn.
A message the person (or an orchestrator for them) steers into a running turn is
answered where they can see it: Vibe64 passes it to the AI with one added line
asking it to answer with `vibe64-helper reply`, then carry on, for every engine.
The chat shows that reply as an ordinary message linked to the steered message,
while all other in-turn text stays folded as progress. The steered message shows
"Waiting for a reply" until the reply, or a final message after it, answers it,
so a missed answer is visible. Vibe64's own notes and slash commands ask for none.

The Renew dialog also offers Zap context: the session keeps its source, chat,
settings and attachments, and its AI's next message starts a fresh conversation
that sees one line ("Context was reset at <time>; the chat above is history you
can't see") and none of the earlier chat, whichever AI the session uses. It
needs no handover, no new session and no AI call, is refused while the session
is busy, and a retried request never zaps twice. It resets the AI the session
uses now; switching to an AI the session used before resumes that AI's own
earlier conversation, as switching always does. The chat keeps a highlighted notice
at the point of the zap, with its time on the viewer's clock ("Context zapped at
<time>; the AI starts a fresh conversation and can't see the chat above"), shown
live and after a reload.

Renewing a session keeps its current AI by default, while letting the person
choose any other connected assistant application, provider, model, and thinking
option for the fresh session. Vibe64 validates that choice when renewal starts
and records it with the handover, so recovery and retries create the successor
with the same choice. If the old model cannot prepare the draft, the person can
complete the canonical handover template instead. Once the approved handover is
accepted as the first turn in that fresh assistant conversation, renewal
completes even if the model cannot answer it.
The new session and its handover remain available for the person to repair an
expired login, quota, or provider problem and continue. Renewal stops only when
Vibe64 cannot establish the fresh conversation, its handover, or its saved
source safely.
When a completed renewal selects its confirmed fresh session, its link follows
that session even when background refresh selects it first. Reloading or
bookmarking the updated link keeps the new conversation. Other chat and project-view choices
stay in the link; ordinary session-tab selection keeps its existing behavior.
Failed renewals always offer an explicit Retry, including after reopening the
dialog. Save or Update prerequisites can be corrected in the old session;
Retry checks the current conditions before continuing the saved renewal.
Archiving cannot remove the original session while renewal still reserves a
private replacement; the original session and its Retry action remain available.
Renewal takes its source identity from the project's configured authority and
verified Git commit, or the server-resolved PR authority bound to that session.
Renewal preserves a PR session's destination. Arbitrary legacy session metadata
does not redefine authority.
Retries keep the saved handover without asking the AI to write it again. If the
source or conversation changed, the existing text returns for review with
current source details before the person confirms continuation.

A pin beside Save keeps one project session as the server-selected source while
people browse other tabs. It protects that session from archive/renewal and its
project from explicit or idle close, until explicitly unpinned. Pins survive
reloads and daemon restarts, do not publish source, and preserve source checks.
Saved-plan approval shows Implement plan and View plan (View plan behind More on
a phone or in a card too narrow for its row), and no Stop, which is only for what runs or a waiting Master pass; plan
revisions are ordinary
composer messages. Submitted workflow actions immediately show their
pending label and withhold other actions until submission settles.

## Connected repositories

People declare connected repositories, such as libraries and assembled source,
in the project's `vibe64.connections.json`, using Project settings or source editing, and can add
repositories later. Stack describes technology and generic source treatment;
it never contains repository identities or a starting connection list.
Connections may use different package types from the app: each entry can
choose an ecosystem type (npm, Composer, pip, Bundler, Go modules, Cargo, Maven,
Gradle or NuGet) or custom treatment, or inherit the one default declared by the
project's Stack. For every type but custom, Vibe64 itself makes a dependency
connection take effect in the session, with no project command; custom
treatment belongs to project scripts.
The connection file travels with project source. Configuration requires
the owner's connected account to have write access to the listed repositories.
Configuration changes alone do not publish or merge work.

Every session works in its own copy of each listed repository, kept beside its
source. Workspace preparation makes the missing copies, gives the project's
declared development commands a local map of them, runs ordinary setup
followed by connected preparation and verification, preserving authored files
and the copies' work on failure. For each typed dependency it puts the session's
copy in place of the published package (for npm, every installed copy becomes
exactly what npm would publish from it, kept in step on save while the session
runs) and proves it is in effect; a connection that is not in effect blocks
preparation with the reason, never falling back silently, and session status
shows each copy's state. A connection nothing in the session installs blocks
neither preparation nor Preview: preparation, session status and Connected
repositories say it is connected, but nothing here installs it, so remove it
or install it. Nothing Vibe64 generates for it is committed, so a
saved commit, and everything built from one, uses published packages. Update brings every copy onto
its repository's main with the session's own repository; a copy that conflicts
stays as it was and its conflict is reviewed and repaired like the session's own,
and an interrupted Update recovers the copy it was applying. Save pushes each copy that has work straight to its main first,
then the session's own repository, and refuses before pushing anything while any
of them is behind its main. Save pins each composition copy's saved commit in
the project's tracked connections lock, in the same commit as the session's own
work, so the project's main names exactly what it was saved with; dependencies
reach Staging and Production only as published versions, which Save adopts in the
project's manifest and lock. A Save stopped after a copy pushed says so and is
retried by saving again. The unsaved badge, the check for newer saved work,
turn checkpoints, archive recovery and renewal cover the copies too. A session
that cannot Save because its main has moved on is told so plainly, the same way
on the page, in Save's answer and to its AI: how many newer saved versions, when,
which session saved them (only as Save recorded it) and how many files, with
Update, then Save, as the fix and never a merge.

## Saving and source control

File Save writes the session file. The chat and Changes actions instead open a
compact Save changes review with the changed-file count, View diff and exact
destination. Local and Vibe64-only projects offer Save; GitHub offers Create
draft PR and Commit & push.
The Save control uses a floppy disk, combined with a translucent Git commit
symbol for GitHub destinations. Its hover hint includes the save operation and
repository/branch; ordinary sessions no longer repeat that line above the chat.
Update uses a branch-sync icon; Create/View PR uses a distinct pull-request icon.
The server rejects an outdated destination
review. Working files, recovery checkpoints, project versions, database rows,
conversation history and publishing to staging have separate effects.

Every project has exactly one source authority. For a GitHub-connected project,
the configured GitHub branch is authoritative. For a Vibe64-only catalogue
project, Vibe64's own repository is authoritative. For a standalone local
project, the folder the person opened is authoritative and Save records the
session's work there as an ordinary local commit. A PR session has an explicit
GitHub branch authority of its own; publishing its work does not change the
project authority or notify sessions that track a different branch. Catalogue
session creation offers a visible Work on choice: the project branch, Create a
new branch, or Use an existing branch. New branches have a name and a source
branch; an existing name is rejected before submission. The default remains
the project branch, and database scope still determines session limits.
Explicit branch destinations survive renewal and archive indexing. Choosing a
branch for a new session does not switch another session's files or database.
GitHub project owners can require PR publication in the Vibe64 workflow. This
does not retarget existing sessions or replace GitHub's own branch protection.
The Save dialog follows that choice: Commit & push is primary when direct
publication is allowed; Create draft PR is primary when a PR is required.
Sessions already attached to a PR keep Commit & push as their primary action.
If GitHub rejects a push because a PR is required, the failure preserves the
work, shows GitHub's reason and offers Create draft PR. Other push failures
keep their own explanation. Local and Vibe64 Git projects keep their Save flow.

Standalone projects expose Fetch, Pull, Push, Switch branch, New branch and
per-branch remote settings. Branch changes require a clean original folder and
no unfinished Git operation. Existing sessions retain their branch binding;
switch the folder back before accepting their work. Branch changes never push.
Their project header keeps the new-session + beside the project name and one
compact Git dropdown. A badge signals incoming/outgoing commits or a failed
check. The dropdown contains sync status, Fetch, Pull/Push with commit counts,
remote destinations, the last check time and settings. Small screens show an
accessible Git icon so the + stays visible. Session limits, creation permissions
and Git review/confirmation remain unchanged.
The original folder's checked-out branch and native Git configuration determine
separate pull and push destinations; Vibe64 never assumes origin or main.
Fetch reports incoming and outgoing commits without changing working files.
Pull updates a clean local baseline, with an explicit merge when histories
have diverged. Push separately publishes saved local commits without force.
Terminal Git remains available. If it rewrites the baseline, a person can
review and reconcile an existing session's changes onto the new history,
keeping its conversation and recoverable work. A catalogue project's source
authority and its Save and Update workflow remain unchanged.

The muted repository action remains clickable to request fresh status from
the server. It shows “Checking…” while waiting, then reflects the latest Save
or Update state without invoking either action. Repeated clicks cannot start
overlapping checks; archived sessions, suspended source access and repository
operations still block the control.

All catalogue editing happens in isolated session checkouts. A catalogue
project's container is never an application checkout and is never used as a source or
cache. Vibe64 may keep a disposable local mirror of GitHub history solely to
speed transfers, but sessions still clone from GitHub, every successful Save is
verified there before the mirror is refreshed, and a missing or stale mirror
can never change correctness. Vibe64-only projects use their Vibe64 repository
directly and do not retain another project-level checkout. A new catalogue project
is not ready until its authority contains its initial Genesis foundation and
can create a session.

The assistant's local Git commands run as ordinary Git inside the session, so
programs, tests and tools that run Git (including with their input left open)
behave as they would on the person's own computer, with exact output, input,
interruption and exit status. Their commits in the session's source and
connected repositories name the person who last spoke in the session, whatever
the repository's settings say, and a push to GitHub refuses commits naming
anyone who never spoke there, saying how to rewrite them. Commands that reach
GitHub run through Vibe64 with the session's sign-in, which never enters the
session; they read input only when they take it.
Commands that reach GitHub share a thirty-second execution budget with
their credential lookup. A slow command is not reported as a disconnected
assistant. Vibe64 waits for execution cleanup before returning its result,
distinguishes connection failures from timeouts, and never automatically repeats
a write whose result is unknown.
When such work fails, the assistant identifies the affected action, confirmed
completed work, what remains undone or unconfirmed, and the next safe step.
It distinguishes an action that was never attempted from one whose effects
need checking, and does not present an unproven cause as a diagnosis.
It manages project access, credentials, development environments, application processes, previews,
browser identities, and attachments without putting private machine state into
the project. Chat attachments have readable image or file references for every
supported assistant. People can open attached images, download files, and return
to sent attachments throughout the conversation and its archive. Selecting several
files shows the whole queue immediately and uploads them in order without manual
retries for ordinary contention. Brief assistant preparation keeps uploads pending;
typing and cancelling queued files remain available. Removing a
queued upload removes its unchanged reference; editing the message alone does
not remove a file. The running OpenCode terminal accepts files from a picker,
drag-and-drop or the clipboard. It inserts retained file references and leaves
sending the prompt to the person using the terminal.
It shows clear status and failures and lets people retry or ask the
agent for help. When a provider reports exhausted quota or another account
failure, completed project work remains available and the conversation gives a
direct route to the relevant account recovery. Non-urgent background checks
favor useful freshness over constant polling: hidden views stop checks that
serve only that view, returning
to a view refreshes it promptly, and repeated failures slow recovery checks.
Open sessions that choose the same coding-assistant application
share one running assistant service, and that service stops when its final
session is archived. Suggestions and focused helpers use their own Quick helper or
Explain & check destination in independent scopes; cleanup ends their native work without
rebinding or stopping the working chat. A helper may use another orchestrator.
Suggestions and tool-free helper conversations can run alongside preview and
foreground work. Only operations that change shared source or prepare its
environment require the source lock. A ready preview replaces any stale error
from an overlapping start request.
People can inspect and explicitly restart the application while the assistant
is working; automatic startup waits until that work is idle. Targets can declare
named text parameters with defaults. Preview options presents those fields,
validates required values, and applies them only on Run or Save and restart.
People can remember values for that project and target in the current browser.
Selecting an application identity returns the assistant's browser to managed
Preview if it has navigated elsewhere, without requiring a manual browser reset.
Identity selection within Preview preserves the current page.
Assistant browser tools consistently identify the managed Preview address for
navigation, keeping direct application addresses in diagnostics. A missing
Preview address is reported as unavailable.
Saved development Env values are available to coding agents, their managed
browser, and browser test commands. Newly started processes read current values;
each managed shell command reads current project Env even when the conversation
started before those values were added. Tool help remains available before browser
test dependencies or their matching runtime are prepared, without launching a browser.
Credentials need not be copied into chat or source to inspect an authorized site.
Agents read the exact contracts Vibe64 owns, such as its Stack sections and the
Preview identity protocol, with `vibe64-helper spec`, so they never reconstruct
them from Vibe64's own source.
Agents have a single known session-summary command for current resource readiness,
setup commands and managed tool entry points without secret values. Browser-suite
readiness distinguishes dependency preparation from exact runtime support before
any browser starts. An unprepared managed database reports preparation and its
recovery step instead of attempting a connection with unproven credentials.
Agents can run a browser suite against a project's declared test Preview target.
Vibe64 starts that target, waits for readiness, uses its application identity,
and restores the previous Preview when the test command finishes. The project
owns disposable test data and suppression of external effects. Competing target
changes are refused while the suite owns Preview, and cleanup failures remain
visible. The same commands and instructions apply to every assistant.
Related checks share one suite startup and one restoration for the whole command.
Cancellation waits for the command and its children to stop before restoring Preview.
Agents can inspect the current run and cancel its exact ID; repeated cancellation
joins the same cleanup. Failed cleanup or restoration retains ownership for an
explicit retry. These controls introduce no background polling or restart loop.
Shared guidance keeps ordinary browser preparation incremental and separates
fresh-database proofs from routine checks.
When the host records a process/thread denial during a failed browser command,
the caller sees the resource diagnostic and incident reference for investigation
before retrying.
If another assistant operation briefly blocks automatic preview startup, Preview
waits and retries without raising an error. Other startup failures appear once
with a retry action.
A prepared preview can start while another assistant operation holds the session
lock. Vibe64 checks the current setup recipe and environment first; preparation
that changes files or resources still requires the lock.
Project-understanding warnings do not replace the application preview. People
can read a persistent warning, recheck setup, and keep using the preview's URL,
reload, and navigation controls. Starting an application still requires valid
launch settings.
Setup help opens a Project setup AI task even while the main assistant
is working. This applies to setup warnings, inspection failures, starting through
conversation and adopting an existing project. The request includes the reported
problem or project purpose and preserves the main conversation and its draft.
Starter installation still waits for active source work to finish.
Importing an authenticated web application includes a conversation about Preview
identity. The agent asks which existing development accounts represent admin and
other needed roles, and which is the default, reusing prior answers. Account
identifiers suffice; it does not demand passwords or choose privileges for the
person. Configuration waits for their choices. Deferred access remains clearly
pending without blocking independent setup, and public or non-web applications
do not require it. Import never silently creates users or changes their roles.
Commands and background processes started for a session remain owned by that
session and stop with it, even while the assistant service itself is shared.
Assistant terminal commands retain readable shell text through the session
wrapper instead of displaying an encoded payload and an inline reconnect warning.

## Workspace setup and services

Declared development commands select explicit language toolchains supplied by
the host. Missing tooling remains a preparation error; a successful toolchain
check is separate from proving the application's connected-source resolution.

When declared environment resources are missing, the project shows a setup
explanation and a direct route to Env, with missing variable names available on
demand. This works even when the project declares no runnable outputs.
Rechecking setup clears the notice once the requirements are satisfied.
Vibe64 never invents resource values or provisions standalone infrastructure.
Projects with only terminal or downloadable outputs explain how to run them
without displaying unavailable browser controls. Projects with no runnable
output remain usable through the conversation.

Projects can declare foreground development services shared across sessions.
Starting an output starts those services once. Stopping one Preview leaves them
available; project Close and inactivity shutdown stop all project work, including
shared services. Failed cleanup is reported before a project can be considered
closed. Idle services continue to consume and be charged for their resources.

Declared supporting services can stay warm independently of Preview and individual
test runs. A project can choose one shared instance or one per session. Separate
session instances do not replace each other; ending a session cleans up only its
instances, while closing the project cleans up all of them.

## Preview

Applications in Preview can request the person's microphone and play audio
through the browser's ordinary permission controls, on HTTPS or localhost.
Local Preview preserves the editor's loopback hostname through application login
and live connections.
The coding agent’s managed browser retains its page and login between tool
commands; its login carries over to the next browser after a Preview restart or
the browser's close, until a browser reset or the session's end.
Managed browser navigation uses the current launch access without exposing its
token, and managed browser-test setup includes Git for repository fixtures.
Managed test suites restore Preview's prior running or stopped state.
Cross-project agent coordination appears in chat with visible sent receipts and
distinct incoming/outgoing bubbles with outside robot avatars, readable Markdown
and expandable long messages. Requested answers are sent back to the originating
project rather than only reported to the person. Agents coordinate within existing authorization
and bring new permission decisions to the person without circular requests.

Besides its managed browser, a session's AI can borrow the person's own Chrome,
signed in as them, while they watch. From the session's top bar the person
lends it to that one session for 15, 30 or 60 minutes or until they stop it,
through the Vibe64 browser extension: from the Chrome Web Store once it is listed
there, or downloaded from **Your browser** in their account settings and loaded
by hand. The editor's own page hands the loan to the extension, which first asks
whether to lend this browser to that editor; when it does not answer, the person
pastes the editor's address and a one-time code into the extension instead. The
AI works only in a coloured "Vibe64" tab group: dragging a tab in shares it, and
dragging it out takes it back. Before the AI's first action on each new site the
browser asks the person to allow it once, always allow that site, or decline,
unless they switched off **Ask me before the AI opens a new site**. Whatever
that switch says, a fresh question still comes before a download from the group,
typing into a password, one-time code or payment field, or acting on a page that
grants another application access to an account, and an unanswered question
declines itself. In **Your browser** the person also keeps a list of the only
sites the AI may use and a list it never may, which always apply. The AI cannot
read the browser's cookie store, other sites' stored data, the clipboard or the
browser's other tabs, though on a page it was allowed it sees what that page
itself can see. A banner in the session says whose browser it is and until when,
with Stop, and the AI may use the browser only while the session's latest
request came from the person who lent it. The loan ends at its time, at Stop
(closing the tab group is a Stop), when the browser disconnects, when the
session is archived or when the editor restarts. Colleague cannot lend or stop
it. A host that runs the editor for several people may decide who may lend and
for which lengths, and adds its own editor addresses to the ones the extension
pairs with.

Preview visibly identifies a declared test-data target and managed browser-test
handover. It shows restoration in progress and retains a red recovery notice
after failed cleanup or restoration, instead of presenting test data as normal.
During edits the embedded app stays interactive beneath a small **Work in
progress** bar. A failed or stale server awaiting automatic recovery shows
**Server will be restarted soon**. Recovery waits for edits to stop and uses
the app's existing output commands, with one attempt before manual recovery.
The diagram keeps the working space: routine search and Fit
stay visible, while occasional display and arrangement controls live in an
options menu. Overview concepts can be dragged continuously without waiting for
saves or jumping on drop, and retain their positions when reopened. It shows main actors with explicitly assigned supporting tables,
including tables several relationships away. Opening an actor fades the overview
behind the real ERD of just its contained tables, with its main table central and
supporting tables around it. A small loading indicator keeps progress clear
without covering the diagram area in flashing placeholders. Real tables start fully opaque; selecting a table
keeps it and its direct neighbours solid while dimming unrelated tables. Hovering
connections does not change which tables are dimmed. The shared table/field sidebar follows selection.
Scoped tables can be dragged by their headers, with their arrangement retained
while exploring. **Data overview** closes the detail layer and restores
the unchanged overview. **Review N ungrouped tables** asks the coding agent to
classify Other tables while preserving existing groups and manual choices.
Opening Data retains the originating diagram, and a labelled Back action restores
its selection, expanded fields, positions and camera through a short transition.
The data sidebar reveals the selected table. Database Copilot shows its current
table context and captures it with each question, so “this table” refers to the
selection at the time of sending. Project agents can inspect the main ERD’s
table rectangles and routed connections and submit revision-checked table moves
through the existing database command. Changes preserve unrelated layout state
and reach other viewers; returned prior positions allow reversing the batch. Every unassigned table remains available under Other tables. Balanced
generation targets 5–10 business concepts and their main business connections;
Very abstract targets 3–5 broader domains. All connections remain inspectable on
request, retaining actual table endpoints and schema cardinalities. People can edit the
grouping, promote a supporting table, or merge an actor into another. Their
configured assistant can generate an unabstracted, balanced, or very abstract
view and place important actors centrally with supporting actors spreading outward. Collapsed card area reflects table count, with a maximum 2× difference. Generation can replace the whole
grouping or process only previously unreviewed tables, preserving manual choices;
tables deliberately left in Other tables are recorded as reviewed. The definition
lives with project source so it is reviewable, versioned and maintained when the
schema changes; displaying it does not require an AI call. The same grouping,
main connections and actor positions work across session databases with the same
schema. MySQL database names are resolved from the selected session; PostgreSQL
schema distinctions remain explicit. Actual missing tables or connections still
need review.
In mixed-model Codex chats, switching after Astra compacts can recover the saved
readable conversation for DeepSeek or GLM without an extra AI call. Ordinary single-model chats require
no recovery. Unsupported histories, including Undo boundaries, non-text attachments
or excessive size, explain why the handoff cannot proceed rather than silently
dropping context. The saved conversation remains intact.
The first project message carries the relevant Genesis task prompt; later
messages and active-turn steering stay concise instead of rebuilding it. The
project's durable operating guide is composed by Genesis and supplied with
Vibe64's managed-session instructions to JSKIT's shared conversation runtime.
That runtime installs and maintains instructions for Codex, Claude and OpenCode
without copying them into ordinary messages or creating extra assistant turns.
Standalone CLI conversations retain Genesis's generated hooks and plugin. Both
kinds of conversation can share unchanged project hooks because delivery belongs
to each native conversation. Explicit instruction changes apply before new work;
compaction and reconnection preserve the current supplied instructions.
Senior/Junior selection, Auto planning and coding and a plan's Review and Deslop
remain Vibe64 turn orchestration; Genesis does not route those turns. For a new project, the opening conversation first establishes
what the person wants to make, who it is for, and the first useful outcome, then
asks before selecting any technology.
Before starting foreground assistant work in an idle session, Vibe64 refreshes
missing or outdated Genesis skills, the copies Git ignores included, and missing
or outdated agent integrations through Genesis's own synchronization. Generated
Claude settings preserve user-owned settings and unrelated hooks. Codex receives
the complete session guide without truncating its skills or managed-operation rules.
Genesis's own skill copies are always Genesis's; the project's own skills are
preserved, and changes to copies the project commits remain visible in the source diff.
Incomplete project setup declarations defer this automatic refresh so people can
continue chatting with the assistant to repair them.
Pending host-managed resources also leave starter selection, project inspection,
and chat available. Starting the application still requires its normal resource
and workspace preparation.
Starter selection waits briefly for session initialization. Once its source is
added, a later setup-check failure is shown as a setup problem with recheck,
without presenting the completed import as a failed action.
The official JSKIT choices are Basic app, App with no users, but a database and App with users, with
ready server, client and browser tests. Database adds persistence without login;
Accounts adds authentication and persisted profiles. Database-backed starters
declare separate integration and browser-test databases.
Background connection checks and active-turn steering do not perform this write.
Already-loaded guidance becomes current through the assistant's normal context
refresh lifecycle.
An unavailable project skill package leaves chat usable and identifies the
workspace preparation needed to restore the project's declared dependencies.
Update marks preparation as required before replacing session source, even
when its setup commands stay the same, and preparation then runs unless the
source, its connected repositories and the recipe are exactly what the last
successful preparation prepared. One preparation runs at a time in a session:
other tabs and turns watch it, and an Update started meanwhile waits for it,
saying so, instead of being refused. A refusal while the session is busy names
what holds it. People can also explicitly rerun a previously successful
preparation to repair missing installed dependencies.

Independent editors sharing a Preview domain can have separate route
namespaces, so cloned projects and sessions do not contend for one Preview address.

## Databases

People can explore a project's database through a readable relationship diagram,
including persistent SQLite databases as well as MySQL and PostgreSQL. SQLite
uses the project's declared filename, enforces read-only inspection, and supports
deliberate row edits through the same explicit unlock and confirmation controls.
Manual SQL that only reads runs read-only at once; a statement that can write runs
only after the person confirms that statement on the named database, and the
server refuses it otherwise.
Project members can browse and work with the database regardless of AI access.
Database Copilot uses the asking person's Explain & check model, from the team
setup unless they are the owner, and checks that destination for them. A team
member's Copilot remains usable when the main chat runs on an owner's personal
subscription. The Copilot names its effective
model; unavailable AI does not prevent database browsing or editing.
The diagram lets people explore their data,
starting with its keys and expanding detail when needed. Large diagrams load
without blocking typing or navigation while their connections are calculated.
Expanding fields keeps every table in place and preserves the current zoom.
Connections identify
the linked fields and their relationship, remain traceable while tables move,
and avoid covering tables where space permits. People can search fields, focus
on a table's neighbours, arrange or group tables, pin important positions, undo
layout changes, and keep named views. The session's diagram layout is shared
among its users: moving a table updates the other open diagrams automatically.
Data overview is the default database view, followed by the detailed ERD and
the query/data view. Opening the default view does not rewrite the URL or
interrupt a person's navigation away while the database loads.

People using a managed shared development database can explicitly allow multiple
open sessions up to the ordinary session limit. Settings warns that all sessions
share the same database. They can disable this permission while work remains
open: existing sessions and data stay intact, while additional creation is blocked.

## Chat and conversations

Main chat, temporary chat and AI task history load ten real messages at a time. A request and its answer count
separately; reasoning and progress stay visible without consuming that allowance.

When creating a temporary chat, people can explicitly include up to forty recent
visible Main messages as bounded text context. The copy is fixed at creation,
excludes hidden reasoning and internal instructions, and reports any size-based
omission. Main and the new conversation continue independently while sharing the
same session source; later messages do not flow between them.

Sending to Codex reuses the project's environment when current resources and
Env files are ready. Missing or changed preparation is completed before delivery;
current account, workspace and delivery checks remain required.
Codex, Claude and OpenCode share a lightweight project-format check before
refreshing their project guidance, avoiding a full application inventory merely
to determine compatibility.
Operators can investigate slow assistant delivery through content-free timings
shared across these engines, distinguishing preparation, native acknowledgement,
receipt storage and the first response.
Each session also keeps a private, bounded timeline of what happened to it, read
with `vibe64 timeline` on the machine that runs it: turns started, steered,
ended, cancelled or stopped with who asked and why, conversations opened and
closed, Claude Code processes started, stopped and exited, browser tabs
connecting, disconnecting with their reason and reconnecting, server-side
request failures and the server stopping. It holds ids, states, reasons and
codes only, never message text, and nothing sends it off the machine.

Prompt suggestions follow the person's current draft first, then the latest
conversation, grounded in the project's purpose. They help express the current
intent instead of repeating finished work or proposing unrelated generic tasks.
Changing the draft cancels superseded suggestion work without sending a chat
message or stopping the main assistant. Otherwise suggestion work runs once per
real change: a run whose AI turn has started still finishes when the page stops
waiting for it, the page's next request for the same conversation and draft
joins it or reads its result, and that result stays until the conversation,
draft or helper changes. Every helper turn keeps to its workload's time limit,
its process's start included.

Main conversation, temporary assistance, AI tasks and database copilot share the same
conversation presentation. User-facing temporary chats and AI tasks have main chat's tools,
capabilities and project access in Codex, Claude Code and OpenCode, without separate permission
modes.
Temporary model and thinking choices come from the connected service's current
catalogue, including new Codex models and OpenCode models. Each chat or task retains its own role and selected model without changing Main chat.
A Fix it with AI or Custom turn can use another assistant application; returning
to Senior or Junior retains the conversation already held by its effective assistant.
The server keeps their conversations, settings, drafts and sent attachments
until explicit Close. Reloading or navigating away does not stop their work;
returning restores the same chats and the open task. Reload opens Main chat; saved temporary chats
remain available through Temporary AI with their drafts and history intact.
Returning from another chat shows Main's latest messages. A server restart retains their history and
stops any work whose observation was lost until an explicit Send or Resume.
People can keep typing and use Steer during active temporary or task work, with Stop
still available. Guidance reaches the current native conversation; it does not
switch its model, re-prepare project source or add messages to main History.
A composing host may present a task of its own in the same AI task window,
including before a project session is open. The host owns that task's
permissions, persistence and actions.
Their messages stay out of main History. Close stops the conversation and any
active goal, confirms cleanup, and deletes its conversation data and attachments
while preserving project edits. Failed cleanup remains visible and retryable.
Closed Claude chats stay closed through assistant changeover and server shutdown.
Shutdown can also stop retained Claude processes after Main moves to another AI,
while preserving the new selection and conversation history.
Successful Close removes that chat or task from other connected browsers; reconnecting
reconciles missed closures. Draft saves wait for brief assistant-operation
contention and retry automatically when it remains busy.
Opening a new session keeps main chat visible while the assistant prepares.
Temporary-chat and AI task conversation restoration waits for confirmed assistant readiness on startup
and reconnect, then retries any remaining assistant-operation contention
automatically. This expected wait shows no error and needs no Try again.
Genuine load failures remain visible and retryable.
Main chat, temporary chats and AI tasks keep an ordinary send pending until delivery is confirmed.
An interrupted attempt shows compact red error text and Retry inside its message.
Retry keeps the original identity: Main resubmits through the existing coordinator
when no matching route is recorded; an attempted native dispatch checks its receipt
without sending another copy. Only confirmed failures offer Edit and Cancel.
Confirmed preparation refusals before
admission keep the original request available for Retry after preparation is ready;
unknown delivery checks do not authorize another send. A late receipt clears stale delivery warnings.

Sending a temporary or AI task message shows it immediately, including while its conversation
is being created. Sending and assistant work have distinct status labels. Failed
messages retain Resend, Edit and Cancel; retry preserves the original request
and leaves a newer draft and its attachments intact.
Temporary chats and AI tasks show who is typing in that same conversation, using the main
chat's indicator. Switching chats, sending, or leaving clears that presence.
New Temporary AI replies received while that conversation is hidden mark its
tab and the top mask icon, or the session-actions menu when collapsed.
The indicator clears for each conversation when it is viewed; opening the menu
alone does not clear it or any session-renewal reminder.
While the AI task window is hidden, its tray chip shows when the task needs the
person, and a Chat dot shows that the AI is waiting for an answer.
While a task's check runs long steps, the window names the step it is on, how
long that step has run and the newest line it printed, so a slow step reads as
working rather than hung; how the check ends is unchanged.
Internal helpers retain their deliberate execution restrictions.

If Codex or OpenCode loses its server-side observation of a conversation, Vibe64
stops native work and verifies the stop. When the individual conversation cannot
be stopped through its control connection, Vibe64 uses the existing process
owner; stopping a shared process can affect its other conversations. An
unverified stop retains active ownership and keeps Stop available. Verified
stops remain stopped until an explicit Resume or Send. Drafts remain editable
during recovery. Connection checks retry an unconfirmed stop through its retained
owner before reconnecting; a transient stop failure does not require restarting
the editor or replacing the conversation. Recovery never repeats a sent message.
The composer updates from external state without losing
focus or selection.

Main-chat delivery recovery offers immediate Cancel for failed local attempts
and reconciles successful Retry receipts so stale error controls do not remain.

Main chat, Temporary chat and AI tasks present timestamped messages in chronological order,
including replies streamed while follow-up questions are sent.

With the person’s authorization, an assistant can send another open project a
message. Its pinned/selected session receives it in Main chat by default; an
exact session ID addresses a particular colleague, including in the same project.
Replies target the original sender’s exact session. Self-messages are rejected. Closed projects and
missing selections produce errors. Assistants can reply with progress or a
published version; these messages preserve existing permissions.

Coding agents can send a request to another open project's selected Main session
without waiting for its assistant to start or reply. Sending reports acceptance;
the recipient can independently reply later. Closed projects, missing selections
and unavailable assistants remain immediate errors.

When switching ordinary Main chat between Claude and Codex, people keep the
visible discussion up to the destination's available normal context. Original
text and attribution carry across without reasoning or a generated summary.
Oversized transfers omit older complete messages while saved history stays intact;
the destination retains working space without enabling extended context settings.

## AI accounts, models and goals

Every Vibe64 editor uses the same AI Accounts screen and provider
configuration. Account settings offers Codex with OpenAI, DeepSeek and GLM, Claude
Code with Claude, DeepSeek and GLM, and OpenCode's provider catalogue. Under
Advanced, the owner can also point each of the three tools at a model server they
already run or reach (a custom endpoint: base URL, model name, context length and
an optional key), which Vibe64 checks with one request but never installs, starts
or polls. Vibe64
includes no AI of its own and never falls back to a free model; the free option
is GLM-4.7 Flash with a free Z.AI account. Connections are grouped by orchestrator, with each independently configured provider
listed under its owning orchestrator. Manage opens that exact pair with
no provider selector. After connecting, optional model suggestions stay with the tool selected for
setup, even when the same key also works with another tool. Add connection offers only orchestrators with missing
connection options, then only their unconfigured providers. Expired or failed
configured connections remain under Manage for reconnection. When every
available connection is configured, Add connection is disabled. Each saved DeepSeek or GLM connection belongs to one orchestrator/provider.
Different keys or deliberately equal keys can be saved independently. Setup,
checks, replacement and removal affect only that pair.
Provider credentials and shared model-routing assignments belong to the
editor's account storage, outside the project. Native Codex and Claude credentials keep
using the host's existing account context, including in a nested development
preview. Hosts supply account storage and management permissions; they do not
maintain a separate provider setup implementation.

AI onboarding makes connecting a frontier model the first thing a new person
does. It is one shared full-screen flow, used unchanged by every
editor: a short "why intelligence matters" screen, then Claude (crowned,
recommended), Codex, DeepSeek and GLM, stacked in one ranked column with honest bullets, each
plan's official name and price first and the suggested budget beneath, with
the GLM card marking the free option (GLM-4.7 Flash with a free Z.AI account), then
the existing AI Accounts setup for the chosen provider and, when an existing
main AI would change, one plain "build with it or keep the current one"
choice, then a success screen once Colleague has a Senior model, where
Colleague says hello as proof it answers (or says why it could not) before
Start building opens Colleague. Until AI is set up, a
gold Set up AI button in the top bar reopens it. Prices, plan names and sign-up links live in one small data module
so they are easy to correct. The flow opens by itself only for someone who can
connect AI (the local user, or the signed-in owner), only after AI status
has loaded without error, and only while no AI is connected; the free GLM
option counts as set up, while Redo still recommends Claude. **Set up later** snoozes it for a day in
that browser, with no server state. **Redo onboarding**, in the account
menu beside Account settings and in AI Accounts, reruns it at any time,
showing what is connected; it can add a provider or change the main AI through
the normal routing review, and never removes a connection.
The main AI is the provider behind the owner's Senior, named with its tool when
that is not the provider's own ("DeepSeek, via Claude Code"); the crown stays
on Claude's card as a recommendation, never a status. DeepSeek connects inside
Claude Code. In a workspace with a team, once Claude is the main AI and the
team setup is empty, a card offers to let the team use the workspace with one
DeepSeek key running inside Claude Code; it fills the team setup with
recommended DeepSeek models, then says Team AI is ready with a link to the
team's models. Not now hides it for a week in that browser.

The chat selector stays focused on choosing among AIs that are already
configured and connected. With no connected AI, the session picker directs
people to account setup. A host may contribute an always-available built-in
OpenCode connection and identify one connected provider as the preferred
new-session default. Workspace owners manage account credentials and add
further connections in the separate account-management area. A connected
Codex account shows its ChatGPT email when available; API-key access
does not invent an account identity. Connected accounts offer Disconnect.
Account setup keeps its title, connection status and Refresh action in one
wrapping header row.
Team members work on the owner's team setup, never on a personal plan, so a
team member opens no project (practice projects included) until that setup has
a Workspace-use model. They see "Team AI isn't set up yet" naming the owner,
with Check again; the owner, who is never blocked, sees "Team members can't
open projects yet" with Set up team AI in their project list. Local Vibe64 has
only its owner and never shows either.
Codex connections remain usable when a successful native login omits OpenAI's
account identifier. Vibe64 tracks each successful sign-in separately, preserves
that local identity across restarts and token refreshes, and retires earlier
helper work when the person signs in again. It never invents an OpenAI account
identifier or rewrites the native credentials.
Existing installations receive historical metadata repairs through numbered
state upgrades with read-only preflight, warnings, backups and a record of
completion. Errors block activation. Ordinary account reads do not repair old
formats, and the Codex identity upgrade does not rewrite project source.
An overdue AI-settings upgrade reports the administrator's stop, upgrade and
restart steps in the affected screen instead of a generic server error.
Routing upgrades preserve saved destinations, conversation identities and
delivery evidence, including archived, temporary and AI task conversations. An old helper
choice still awaiting owner review became Quick helper off, with a warning. Interrupted publication
resumes from the same prepared changes and retains the original backups.

Codex code sign-in presents preparation and authorization as two clear steps.
The full one-time code stays on one line beside Copy, with one primary action
to continue to ChatGPT. Reference screenshots open on request, and the flow
remains usable on narrow screens and in either theme. The settings and continue
actions share a row when space permits, Previous step and cancellation sit beside
sign-in status, and the login terminal uses a separate shaded surface. Once the
code is ready, authorization shows no repeated introduction or waiting message.
Each distinct
connected OpenCode provider route remains its own choice, including separate
plans from the same provider. The chat selector shows only models the host
currently permits, while a host model-access policy can expose one recommended
recovery model and give the owner a warned switch for broader access. Starting
a session presents the configured list promptly without waiting for an AI
provider to start or discover models. People can switch the assistant application,
provider or model between turns without replacing the session or its files.
An exhausted provider cannot trap an idle conversation behind a pending
automatic continuation or review. Choosing another permitted assistant cancels
that scheduling, confirms helper cleanup and retains uncertain delivery evidence
without resending. An existing turn checkpoint remains valid when later failure,
Stop or restart observations describe a different outcome for that same turn;
the first checkpoint retains its tree and original outcome.
Returning to an application reuses its previous native conversation. OpenCode
creates its own conversation IDs; Vibe64 saves them across restarts and application
switches. The next
ordinary message carries recent history for a new application, or missed and
corrected messages for a returning one, before the person's request. Choosing
an AI alone sends nothing. An unavailable old connection does not prevent
choosing a connected replacement. Conversation undo is unavailable; history and
source control remain available. Leaving a model's
thinking choice at its provider default leaves that choice to the provider
instead of silently selecting another listed option. Vibe64 also respects each
AI's declared response capacity rather than assuming every model can produce
the same size answer.
Codex offers OpenAI, DeepSeek and GLM as named provider choices. OpenAI retains
ChatGPT device sign-in and OpenAI API-key setup; DeepSeek uses its own API key,
and GLM offers separate Coding Plan and Pay-as-you-go API connections. Models
and connection messages name that Codex sign-in Codex (OpenAI); its models keep
their GPT names.
The pay-as-you-go option for Codex and Claude Code still needs live access and
billing verification with a Z.AI account without a Coding Plan. It checks the
selected orchestrator's protocol before saving a key and never copies a saved
Coding Plan key into the API connection. Regular API access through OpenCode
remains available. Provider URLs and supported models are
curated by Vibe64, with no custom URL field. Each connection has a private key
and uses its provider's name automatically. Connecting or removing one preserves the others.
Routed Codex conversations switch models and providers within the same native
conversation, preserving its history without restarting the shared assistant
service. Older conversations already stored in separate provider homes retain
their history; an unsupported adoption is explained before sending. Switching
between different assistant applications retains the existing changeover behavior.
Routing offers qualified model–orchestrator combinations. Connecting a key does
not prove history can pass safely between models; unverified choices show
Compatibility pending. The Codex runtime preserves native history and translates
recognized foreign reasoning into readable historical context when OpenAI needs
it. Handoffs to an image-capable model preserve screenshots from compacted
history as images alongside their original conversation context. Handoffs do
not add a summarization call. Long saved Codex transcripts remain eligible for
recovery when their effective summarized history fits the request size bound.
Translation enforces that bound after conversion. Readable messages from native
helper agents survive a switch after compaction, with their attribution intact.
Encrypted portions that another provider cannot read are explicitly marked as
unavailable; their saved originals remain intact. Native compaction must finish
before work continues; a provider context rejection remains an explicit failure,
with saved history and existing edits retained. Vibe64 does not automatically
replay a failed turn or promise that arbitrary history fits every model.
Undo cannot cross a Codex provider switch.
Helper work uses the actor's effective Quick helper or Explain & check model and
its connection.
The GPT models and thinking choices come from the connected Codex service,
so newly available GPT models appear without an editor update.
Custom model discovery and Apply use the same Codex catalogue revision, including
when switching to DeepSeek or GLM. A provider filter alone does not make a choice stale.
After Codex login or logout, an unfinished account transition automatically
retries on the next ordinary account status check, including after a service
restart. Recovery uses the saved credentials without asking the person to sign
in again. Confirmed recovery clears the earlier login error; unverified runtime
shutdown remains a visible failure.
Completed helper cleanup is acknowledged by its waiting task, so account
switching does not report a second cleanup failure for an already retired thread.
Once the old assistant process is confirmed stopped, unfinished helper-history
cleanup stays recorded for retry without preventing logout or a successful new
login from becoming available. Unverified process shutdown still blocks the
account transition.
Claude sign-in, sign-out and Remove AI never stop or wait on running chats,
goals or Colleague answers; the account's new state shows as soon as Claude
Code's own sign-in or sign-out finishes. Work in progress continues on the newly
connected account, and after a sign-out its next request ends at once with a
clear not-connected message instead of hanging. A chat turn the account stops
anyway, signed out while it runs or switched to an account its person can't use
yet, stops and says so, and goes on only with the person's next message: setting
an account does not continue it. Only a Main chat goal the account stopped (its
turn signed out, a restart finding its account unusable, or a Codex account
change it can't run on) waits and says so; once an account they can use is set,
it continues by itself, once, whatever it was doing. A chat that was idle at the
change, a turn the person stopped, or a goal they paused, stopped or cancelled,
is not continued.
AI choices load while the session is open and remain visible during refresh,
so opening the model menu does not restart its loading screen each time.
Codex helper tasks accept the installed stable Codex version when it meets the
minimum requirement, so upgrading Codex does not require an editor update merely
to recognise a newer version. Helper isolation checks still apply.

When Codex uses a ChatGPT plan or Claude uses a subscription, authorized account users can see the remaining
weekly allowance as a single percentage on the bottom chat row, with its
label, known reset times, and the five-hour allowance in the hover/tap details. Allowance is account-wide, distinct
from conversation context usage. DeepSeek and GLM pay-as-you-go connections show the remaining account
balance as a compact currency amount, such as $12.40, without a provider name or
country prefix. GLM Coding Plan connections show their remaining quota percentage.
Both work with Claude, Codex and OpenCode and follow the connection used by each
Auto handoff. Readings are attempted at the beginning and end of each turn;
they are informational, never block work, and do not poll between turns.
Tap the value for provider details and its last check time. Unavailable readings
hide the value and never imply zero or unused allowance. A provider may reject
the balance lookup even when an API connection is configured. Other API-key
connections, including OpenAI API keys, have no balance indicator.

For Codex, the bottom chat row exposes goal controls with a flashing red light for a running goal and a steady
muted warning light for a paused goal. Elapsed running time appears beside the light
when the chat pane has room and remains available in its details. Paused time
does not accumulate. Reduced-motion settings keep the running light steady.
Goal controls are optional; OpenCode does not expose them.
People can set an objective with an optional token budget, including before the
first chat message. They can open its details to pause or cancel an unfinished goal, and
continue a waiting one with Continue above the message box, without
losing its objective or usage history. Pause prevents further automatic turns;
the current turn continues until it finishes or the person presses Stop.
Cancel removes an unfinished goal, including a blocked or budget-limited one,
so another goal can be set. It preserves the conversation and project work;
an already running turn still uses Stop for interruption.
Goal controls are separate from plan allowance. Starting or resuming checks the
goal's effective model access. Reading and stopping remain available after
personal access is lost, using the saved goal's connection. An unavailable goal
read never marks it complete or permits Auto or a plan's Review and Deslop.
Automatic Codex goal turns retain managed command access after the assistant
process restarts.
Browser reconnects preserve healthy server-side work. When managed tool connections
become stale, Vibe64 repairs the same conversation and checks its tools before
continuing. Recovery preserves project edits, history and goal accounting, respects
an explicit Pause, and never repeats a submitted command. If recovery cannot be
verified, work stays stopped with a recoverable explanation.

Claude Code uses the same chat, model selector, Send, Steer, Stop and native
terminal surfaces. The owner signs in to their Claude subscription through a
guided browser-and-code flow in AI Accounts. The official CLI owns credentials,
and Vibe64 confirms the connected account automatically. Its setup also offers
DeepSeek API and GLM Coding Plan keys, using the same connection form as Codex.
A saved external key can be checked only for its owning orchestrator without
entering it again. Each orchestrator is enabled only after its own verification
succeeds. Connecting or disconnecting one pair never changes another pair.
Senior and Junior can use Claude and an external model within one native Claude
Code conversation. Provider switches retain native history, tool results and
compaction. Background calls stay with the selected provider, and returning to
Claude restores native model and context settings. The native terminal uses the
same selected provider as chat. Native Claude goals
appear in the chat toolbar: Pause stops the current turn and preserves the goal,
Continue above the message box continues it, and Cancel clears it. A human can ask Main Claude to pause
after a safe checkpoint; Claude uses the same application's structured Pause
control after draining its work. A prose acknowledgement alone does not change
the goal, and explicit pause intent survives server restarts.
Claude goals have no token-budget field. Tool-free helpers use the actor's Quick helper or Explain & check role. New tasks
capture that choice without changing main chat or tasks already running.

Changing or reconnecting an AI account must not strand an unfinished goal.
The next message or the goal's Continue uses the currently authorized account while
preserving the goal's model, role and conversation. Work already being delivered
retains its account checks.

People configure Router and Quick helper independently in Models. Hints,
commit naming and other bounded helpers capture the actor's effective Quick helper
choice, which may use another orchestrator, without retargeting the working chat.
Any connected model is eligible for Router, Explain & check and Quick helper as
well as ordinary chat; with no connected AI, background helpers do not run.
Explain & check and Quick helper serve background tasks, not chat modes. Their
models and thinking are chosen in Models; task limits and tool restrictions still
apply. Router keeps its own model and thinking. Existing Helper choices became
Quick helper through the numbered upgrades, while the retired third chat role
became Junior. The old per-account Helper model preference is retired; the state
upgrades backed up existing choices and incorporated them, and a choice still
awaiting review became Quick helper off.
OpenCode's native helper subagent is available only when the resolved Quick
helper uses the same OpenCode account; it inherits its parent's command controls.
Compact progress summaries use isolated, tool-free Helper tasks. Incomplete
fragments do not suppress later reasoning, and finishing the main answer never
waits for a summary model. Cancellation suppresses late results. Failed cleanup
retains its exact reference for retry, including after a service restart.
A project-guidance hook failure reports its timing, exit or signal and bounded
diagnostic output when available, with a retry instruction and preserved project
changes. Older hooks explicitly report when the cause is unknown.

## Auto, Senior and Junior

A chat has one status (10 Dec 2026, the owner: "a single source of a chat's
status"): its request is Working or Complete and never waits; only a plan waits,
in its own record (on until the person pauses it: working, checking, waiting
for the person, whose next message carries it on, or paused until Resume). A
request keeps a separate Implementation or Review stage. The working agent explicitly reports
Continue, Handoff, Wait or Complete. Continue keeps its stage and role. Handoff
(or complete) from an implementation turn on the active plan reports
the plan finished; the server refuses it, naming the first open item, while
an item is not built. Accepted, it starts the plan's
Review and Deslop, one Senior turn that verifies every requirement, fixes
in-scope gaps, deslops the plan's changes and completes the plan, leaves it
active with its questions in Progress, or returns substantial necessary rework
to the implementation after saving the technical plan and evidence within the
agreed outcome; the implementation finishes it, and its next finished report
starts a fresh Review and Deslop. Any other handoff after implementation ends the work, saved when
Automatically save changes is on, with no review, Deslop or UI pass turn. Senior,
Junior and Custom chats report the same outcomes; their work ends with their own
agent's last turn. Unfinished checks of a plan stay with Senior. A changed product requirement
needs the person's decision. Planning alone authorises neither implementation
nor a plan's completion. The plan's Review and Deslop that waits for the person
(a question, or a reported wait) takes their next message back to that review,
on Senior, without Router.
Only the plan's Review and Deslop completes an involved plan; Junior and Custom never do.
A native turn ending or a fully checked checklist does not complete the workflow.

Explanations appear as Status messages in chat. Real blockers and explicit pauses
leave Waiting at the retained stage; clarifications and status questions do not
abandon ongoing review. Automatic continuation of the same request stays: its
own continue and the plan and implementation handoffs. Nothing that stops a
turn or a step starts it again by itself (the owner, 7 Dec 2026: "A failure ...
should stop things, with the correct message, and then the retry is up to the
user"): a lost connection, an overloaded AI service, a usage limit, a sign-out
or an account the person can't use, a crash, the AI engine stopping or the AI's
error stops it with that reason and one plain message (a plan's waits for the
person), and only the person's next message goes on; setting an account or a limit resetting
starts nothing, except for a goal: a Main chat goal its account stopped continues once an
account it can use is set, and a goal waiting at its AI account's usage limit continues by
itself, once, about a minute after the limit resets, unless the person pauses, stops or cancels
it meanwhile (out of credit, or with no reset time known, it waits for the person;
`serviceGoalLimitReset.js`). The one automatic step is a restart's: an update or orderly
restart keeps the state, so the turn that was running resumes once, and a plan
whose final check was running runs it again; a resume that can't be sent stops,
saying why. A step any other turn or message came before ends instead, saying
why. Two turns without reported progress stop the work, saying why (a plan
waits for the person; either way their next message goes on); no limit
counts automatic steps. Stop suppresses late automatic
work. Recovery never replays a sent message: Retry checks its original
receipt; a next step whose scheduling a restart cut off, nothing of it sent, is
sent at the restarted server's recovery.
A failed unsent handoff can be replaced by a new request without claiming its work
completed. Continuation rechecks the original submitting user's access and
captured connection. Completed work remains available when access is removed.
Direct Senior, Junior and Custom chats keep their own agent without Router or a
separate review turn: their work continues by itself as Auto's does (its own
continue, or a restart's resume), and a plan they report finished goes to the plan's Review and Deslop
like Auto's. Goals require a concrete
mode and model, with Auto and a plan's Review and Deslop unavailable. In Auto, the goal
menu explains that a concrete
mode must be selected before starting or resuming a goal, and the next step
offers no Continue for a waiting goal until one is. Background helpers use
their own Quick helper or Explain & check role.
When the service shuts down, pending routing is cancelled and its helper cleanup
finishes before the assistant processes close. Restart does not send that request.
A host can give notice of a planned restart, naming its time, through a notice
file it names in the editor's settings. Every open editor then shows the
restart's time, a countdown and its reason, and from that time that the
workspace is restarting now and will be back in a moment. Meanwhile the work a
restart must not cut (Save, Update, Preview starts, Publish to staging, Deploy
to production, the AI's own commit, push and rebase) is refused with a message
naming that time, or once it has come saying the workspace is restarting now,
while work already running goes on.
Every running chat is told to keep working and write where it is in its plan, and a
turn that starts in the window is told first; for the chats the notice is
information only, holding back no step and starting none. Helper turns such as
prompt suggestions are not told and end with the restart. Once the editor is
back, the turns that were running continue on their own, once, with what the
restart stopped and the helpers they had running, by name, to resume rather
than start again, and each open editor shows one calm green message, **Restarted
for an update at HH:MM. Nothing was lost.**, with **Reload** only when the
editor's page itself changed. A chat whose turn had ended before the restart
stays as it was. A notice withdrawn before its time tells the chats the restart
didn't happen; nothing else starts.
Custom AI controls open from Chat mode. Failed saves remain visible in that
dialog and can be retried. Model changes wait for the active turn to
finish. An idle paused goal permits Custom, Senior or Junior changes within its
current orchestrator. Explicit selection updates its routing while retaining the
paused native goal, objective, budget and progress; messages and the goal's
Continue use the new selection. The native goal is the authority for its status in both the
model picker and toolbar. Goals created by the assistant follow the same rule;
explicit model selection refreshes missing or stale routing without recreating
the goal. The shared theme gives status and recovery panels contrasting text
on a tinted blue surface. Connection, test approval, renewal and future notices
inherit that foreground/background pair; disabled notice controls remain readable. Auto, a plan's Review and Deslop and orchestrator changes remain unavailable
for an unfinished goal. The Starred (pages and files), attachments and goal controls remain accessible
while the menu is closed. Icons sit close together in narrow chat panes, with
spacing increasing gently as the pane widens. Gaps close in narrow panes so
Send and Stop stay alongside the icons, goal and allowance in one row on mobile.
Compact panes reduce horizontal button padding and icon widths while preserving
the existing touch-target height.
The desktop chat pane can shrink to 320 pixels, keeping Send and the working
assistant's Stop button on the same row as the other controls. Narrow screens
use the full-width chat.
A host's own task opens in the AI task window only through the host's own
navigation; there is no host tab beside the temporary chat tabs, and ordinary
chat controls do not retain a permanent shortcut, including headers shown during
archiving or after the last session closes.
Main's voice launcher is available on its own chat. An already-open voice session
retains its explicit Main target when a temporary chat is selected or an AI task
window is open.
On narrow screens, swiping left shows the selected Preview or Dashboard and
swiping right returns to chat. The header supports either gesture, including
above an embedded preview; ordinary chat and dashboard areas support them too.
Drafts and the running preview remain intact. Scrolling, text entry, selection,
interactive content and browser edge gestures keep their normal behavior.
The existing pane-switch buttons remain available.
The empty input stays compact and grows with entered text. Recovery guidance
uses a Settings badge and popover instead of a permanent footer; when Vibe64
lost track of a turn's progress, the next step above the message box offers
Continue, which sends "Continue." as the person's message and preserves an
existing draft and attachments for review instead.
The goal popover keeps its status and Pause/Cancel controls beside a short
objective preview, and points a waiting goal to Continue above the message box.
People can open the full wording in a scrollable dialog
whose Close action stays visible.
Markdown tables keep words readable and columns sized to their content. Wide
tables scroll within the message on small screens, including with the keyboard.
Numbered chat questions and their suggested choices retain the same inline
Markdown formatting and file links as ordinary assistant messages.
Messages between coding sessions identify the other session by its current name
when available, with its exact session ID retained in parentheses.
Preview waits while workspace preparation is running, then checks the app again
automatically. Preparation failures remain visible with their recovery controls.
The next step above the message box keeps its summary and actions compact, its
actions taking their own row on narrow screens, while retaining expandable
details and usable touch targets.
An explanation after a question does not suppress its answer field.
The hints row always reserves its height immediately above the message input,
following the input as it grows without shifting the chat when hints change.
Provider failures reach the conversation even when no assistant answer is created.
Resending after a connection failure shows any new failure beside that attempt.
Confirmed Stop releases chat controls without requiring a final provider message.
Completed assistant replies appear immediately, including answers to steering
questions while a goal continues. Assistant text also appears as it arrives on
phones and desktops, and becomes one saved reply when complete. Reconnecting
restores live text while the observing server is running; Stop removes unfinished
text without recording it as a completed answer. Each reply remains in the conversation;
showing it does not finish the goal or disable further steering.
Reading saved Codex history after live delivery or a restart preserves each
reply once, including when two separate replies contain the same text.
History requests retain messages delivered live while the request was pending.
A delayed partial update cannot remove an already displayed answer or progress.
Consecutive reasoning summaries form one collapsible progress group, regardless
of storage rows or automatic goal turns. The latest group previews current
reasoning while the assistant is working; ordinary messages separate groups.
DeepSeek and GLM through Codex or Claude use their latest short commentary update
as that preview. Expanding the group shows only those updates, never raw reasoning;
commentary is not repeated as a separate reply. Final answers remain ordinary
chat messages. This presentation uses each message's recorded model and does not
ask another AI to summarize the reasoning.
Reconnecting preserves the selected model and reasoning effort and requests
short reasoning summaries for continuing goals as well as new messages.
Assistant status recovers automatically after a failed connection check, without
requiring a page reload or interrupting the assistant's work.
Rechecking a healthy assistant retains confirmed activity instead of showing
initial loading again. Selecting a different assistant initializes its connection;
actual disconnections and failed checks still show recovery or an error.
An access check still loading does not claim that the AI connection is
unavailable; sending remains disabled until access is confirmed.
Failed checks retain their reported reason beside Retry. A server configuration
error or failed assistant-control recovery stops automatic retries, keeps the
draft editable, and clears only after a successful check. Retry and Renew remain
visible above checkpoint warnings so a failed connection does not trap the person
in repeated status checks. Long workspace paths do not prevent
the assistant's local command controls from starting.
New saved Codex conversations use its current paginated history format. Obsolete
native histories are rejected with an explanation and a fresh-conversation action;
the runtime does not retain old-format readers or silently upgrade their state.
Native terminal turns own separate recovery checkpoints from earlier chat turns.
An idle assistant whose process has stopped reconnects through the ordinary
connection check, retaining completed replies without asking the person to
resume finished work. Startup and disconnect cleanup cannot block each other.
Connection recovery retains the assistant's exact process ownership even when
another connection has removed its runtime files. Retry verifies that process
has stopped before reconnecting and leaves any replacement assistant intact.
After a confirmed Codex or Claude process replacement, the assistant receives
its complete session instructions before continuing its saved conversation.
Reconnecting to the same running process does not refresh those instructions
or add an opening prompt to the conversation.
Sessions sharing a Codex assistant process wait for the same startup operation.
A busy startup lock keeps them reconnecting and retries automatically without
stopping other sessions' work or goals.
Startup and connection checks automatically release a stale assistant busy
record once the assistant confirms that its conversation is idle and has no
active goal. Save and Update then become available without manual repair;
unknown or active execution stays protected, and recovery does not resume work.
When an AI account is disconnected, the conversation explains that sign-in is
needed and opens AI Accounts directly. It keeps the draft and checks again when
the account changes, without repeatedly presenting sign-in as a connection check.
While the Vibe64 server is running, every executing assistant session must remain
observed by the server and visible in its conversation, including across goal
continuations and connection replacement. Observation belongs to the session's
server lifecycle and does not depend on the person keeping its chat open.
Routine checks of an established assistant connection leave attachment uploads
available. Starting or restoring an assistant still respects session renewal
and cleanup.
Save and Update wait for active assistant preparation to finish. Update and Save
can run while the AI works, except during a Master pass, which holds them until
it ends; Save asks first because it includes unfinished changes. Nothing written while either runs is lost: a file changed meanwhile
stays as unsaved work, or Update stops, keeps every change and says to try again.
Afterwards the main chat's AI is told which files Update changed so it re-reads
them, and a working turn learns its work so far was saved. While Automatically
save changes is on, the main chat's AI also runs that same Save itself at each
finished and checked stage of longer work, updating first when the session is
behind, and then tells the sessions it works with to update, so parallel
sessions of a project coordinate through its main before a long plan ends; in a
temporary chat, an AI task, Fix it with AI, a lesson or with the switch off, its
save command refuses and Save stays the person's. During either
operation, an existing temporary chat's or open AI task's saved history remains
readable and its plain text draft can be saved. Assistant sends, model or attachment changes and chat
lifecycle actions still use source coordination. A lost Update response remains
unconfirmed until the saved operation identity and status resolve it; reload
does not turn an uncertain result into a failure or start another Update.
Each Save's commit tells what the session's AI learned: the AI records a commit
message for the work since the last Save, saying what changed and, for a fix,
the symptom word for word, its cause and what else could fail the same way, and
every Save, whether the person's, the AI's or automatic, commits it word for
word in the session's repository and each connected one. A generic or malformed
message is refused before it is recorded. Without one, such as for a person's
own edits, Quick helper names the commit as before. Save can proceed
without assistant naming, using a checkpoint-based version name and a visible
notice when naming is unavailable. Members can Save and create pull requests
when the main chat uses a personal connection. Optional naming uses effective
Quick helper from the person's own setup; ordinary repository permissions still
apply. A request that
overlaps preparation waits briefly at the server and explains a timeout. Failed
requests remain readable and dismissible even before an operation starts;
their recovery controls fit the chat pane, including on small screens.
Operation cards share a subtle background that separates them from the chat in
light and dark themes. They keep their heading, status, progress text and colors when expanded;
opening details adds output and controls within the same shared presentation.
Copy and Collapse sit beside the progress description, beneath the heading.
People explore subsystem responsibilities, Program capabilities and their cited
source files through the Architecture canvas. Genesis's directory-bound map is
the canonical owner list: each Program capability belongs to exactly one owner,
while its Sources may include another owner's libraries.
Each capability has a visibly distinct main source file where people begin
reading its implementation. Other participating files link to the Program view instead
of repeating its explanation. Each subsystem lists its associated Programs; a
Program opens as a compact preview with a separate full-explanation dialog, the required main source and its
supporting files. All source navigation stays inside Architecture. Responsibilities and
Program contracts remain editable explanations, with source evidence for review.
They are not proof of API intent or current behavior. There is no separate
subsystem/Program list screen. The database overview continues to explain data.

Auto honors an explicit request for Senior or Junior for every task, including
plan execution. Otherwise Senior handles plan discussion and management,
requested review and Deslop; Junior handles plan implementation, confirmations
of open plan choices that allow implementation to proceed, and other requests,
including ordinary questions and implementation without a plan. Recording
accepted choices or checklist progress does not promote implementation to Senior.
Role selection and task intent are independent. The router sees the new request,
at most the last three visible messages, and a short current-plan summary.
A plan is an open canvas with only active or completed status. Executing it
requires an active current document; unrelated work needs no plan and never
resurrects an archived or completed task. Combined requests are handled within
the selected role's authority instead of imposing a separate planning workflow.

## Plans

Asking Senior to make a plan, directly or through Auto, creates a saved Vibe64
checklist unless the person explicitly requests a chat-only draft or another
format. Both Senior and Junior know the plan format and commands. Senior checks
for a current plan first. For one that isn't building, checking or waiting,
Senior asks whether to update it or archive and replace it when the person has not chosen. Creation
and update confirmations follow successful saves.

Each Main conversation has one current plan outside the repository, plus accessible
archived snapshots. Senior creates, changes, reopens and archives plans. Starting
a distinct plan archives the current one, after the person authorizes replacement
and is told which plan will be archived and that it remains accessible. Archiving does not imply
completion. Reopening an archived plan moves it back to current as active, with
its checklist and evidence intact, and removes that entry from History. Reopening
the current plan does not create a history duplicate. Session retention owns these runtime files.

A document icon in the existing chat composer toolbar, beside the usage percentage,
is highlighted in muted yellow while a plan still needs work or the person, and
its tooltip says so in words: "View active plan: it still needs work or you". It
adds no separate row.
It opens a consistently sized dialog with labelled Current plan and History tabs;
the selected tab is visibly highlighted. Both remain accessible after completion
or a change of chat mode. Archived plans show their saved date, completion state
and a persistent read-only label, with a direct way back to the history list.
With no current plan, the document icon opens History directly. An opened archive
then offers Make current, which moves it out of History and reopens it as active
without starting AI. The server refuses to replace an existing current plan.
Archive moves the exact current document to History without marking it completed;
both controls wait for active work and review to finish. The plan viewer does not execute work. People can ask in chat or select
Implement plan on the next step above the message box whenever a saved plan waits for approval, in an Auto, Senior or
Junior chat, where its role implements it. That explicit action starts
implementation of the exact active saved plan; continuing planning never grants
implementation permission. Waiting outcomes keep one explanation under Workflow details in chat history;
the composer shows only actions. Separate delivery and cleanup errors retain recovery details.
Main chat shows one next step above the message box, the only place that offers
to carry on what waits: a paused plan's Resume (a plan waiting for the person
goes on with their next message, with Pause beside it), a plan's Implement
plan, a goal's Continue, Check delivery for a message that may have reached the
AI, and Continue for a turn whose progress Vibe64 lost track of. A request never
waits there (10 Dec 2026): one that ended says why, holding its status and error
in Details, offers Report a problem, and the person's next message goes on. It
offers Stop only for what runs, and Pause beside it while a plan works or
checks; while a Master pass waits for the person, Stop takes Pause's place. A held action says when it becomes available
(its tooltip: "available when this answer ends"). The Passes list and the Goal
menu point to it instead of offering their own Continue or Resume, and prompt
hints wait while it offers an action. The card is one row: its icon, a headline cut with an
ellipsis whose tooltip shows the whole of it, More and its actions. More opens
the rest (what comes next, why an action waits, Details) and closes again when
the step changes; Stop and Pause stay on the row, while on a phone or in a
column too narrow for the row the other actions (View plan, Report a problem)
move behind More.
The visible plan contains readable checklists and evidence. Each
item is not done yet, built (half-ticked once it is implemented and its own checks
pass) or proven (ticked once its plan check passes or its Checked line by hand
names the fixer's red-then-green run or, where no automated check can cover it,
how it was proven), and the plan
shows how many are built and how many proven. Each item shows its status in words
beside an icon, under a short legend of the statuses shown: Not started,
Waiting (for an item it depends on), Working on, Needs you (with the reason),
Built, Built, tests pass (only from a test run Vibe64 records, never from an
agent's Checked line), Proven and Proven by hand (with how it was proven); its
State and Checked lines show as that status rather than as text. Each item names the test files that prove it
on an indented Tests line Senior writes at planning ("Tests: `file`, `file`", or
"Tests: refactor" for an item that changes no behaviour), so the person approves
them with the plan. Only Vibe64 runs them: `vibe64-helper plan check --item N`
runs exactly those files with the runner the Stack declares for them (its
Verification command, or its `## Test files` entry, the runner listing them
first), on the host's check runner. For an item that adds behaviour they run red
first, on a worktree of the commit the plan's changes start from (in the
session's folder beside its source, `check-copies/<name>`, never inside the
project, and removed after), with each connected repository as it was when the
plan began beside it, so tests that live in a connected repository prove their
change too, where they must
fail, then green on the session's tree; Vibe64 records the command, counts, exit
status, run id and the tree, and only that record shows the item as Built, tests
pass. A test that passes before the change proves nothing and the item says so;
a refactor item needs no red run; a runner Vibe64 doesn't know, or a host with no
check runner, leaves the item Built with the reason and the fix; a check that
passed on the same tree is never run again, its record returned. An agent's
write that adds or changes a Checked line is refused, unless the line is a proof
by hand in its required form ("Checked: by hand — <the fixer's red-then-green
check ids and counts, or why no automated check can cover it and how it was
proven>"). A host that records its checks' output can show a
session's running checks above Main chat's message box, with a read-only terminal that streams
their output; without such a host nothing is shown there. The host's own check asks Vibe64,
through the check policy Vibe64 provides it, keyed by session id, before running: it refuses the whole Verification while a plan is in
Implementation (it runs once, at the plan's end), and returns the record of a
named-files check that already passed on the same tree. A turn that runs the
whole suite straight in the shell during Implementation (the Stack's
Verification command, or a runner Vibe64 knows given no files), found in its
transcripts, has its report refused once, naming the command. Junior marks work as it proceeds, changing only the marks and each item's State
lines; Senior
can move unsupported claims back and add missing acceptance checks within the
agreed scope, and can complete the plan only once every item is proven.

A recorded pass stays an item's proof after the code changes, and a Checked
line by hand proves an item whatever its records say, so no item is checked
again before the plan is finished; an item checked again on changed code reuses
its earlier failing run while nothing it depended on has changed. An item's browser tests run the same way
where the host can run them, and are proven by hand elsewhere. Before
completing, the review records which test checks each part of every item, and
Vibe64 refuses to complete a plan without that record. Planning gives each item
one behaviour a test can check whole, and a test of code that reads stored
records includes records shaped as earlier releases stored them. Saved edits appear live
in open viewers without resetting their scroll position.

Only the plan's Review and Deslop explicitly marks a plan completed after
checking its requirements and evidence. Successful turns and checked boxes never complete it automatically.
A piece of work ends once: with a plan, when the plan is completed; without one,
when the working agent explicitly reports the work finished through the workflow
outcome, which every main-chat mode reports. A message that only gets an answer
costs no outcome report: an Auto conversation reports none, and in Senior, Junior
and Custom a message's first turn that changes no files or plan, with no decision
waiting, simply replies; Vibe64 records that reply as finished and shows no
Status message for it, and Senior's plan guidance mentions reporting through the
workflow outcome only in Auto's turns that report one. The person reads only the
agent's final response, so a turn that reports an outcome is told to put its
complete reply, including any question, there, with any automatic-save note after
it, never in its place. Work without a plan is not reviewed, deslopped or
UI-passed automatically; the person asks for those from Passes or by typing the
request, and each runs as an ordinary request of its own. It ends with the turn that finished it:
no review, Deslop or UI pass turn follows, and Save runs when Automatically save
changes is on. When an implementing turn reports an involved plan finished, the
plan's Review and Deslop runs in its own Senior turn, by a fixed rule and
without another Router call: it reads the whole plan and Progress, reads the
plan's changes against them, verifies every item, runs the focused tests for
what changed, runs no whole-project checks, fixes what it finds within the plan,
deslops the same changes and ends Done or Needs you, or saves substantial
necessary rework for the implementation and reviews again once it is reported
finished. Genesis's requests for Review and Deslop over the plan's changes end
its message, but it never takes their PASS RECORD step. No other turn completes
a plan, at any level. The plan's Review and Deslop completes it, then
the plan's final check (the full test suite, unless the chat turned it off)
runs once, then the plan is archived and Save runs last; nothing asks about the
whole-project checks. Waiting for the
person, Stop, a request that changed no files, or a direct turn that ends without
reporting saves nothing. The person's pause or cancellation takes precedence.
Ordinary discussion and Stop never reopen, archive or complete a plan.

The plan's Review and Deslop can reconcile checklist ticks and record evidence,
then complete and archive the same agreed plan without those progress updates
being mistaken for a change of scope.

## Passes

Deslop is a deliberate cleanup that preserves behavior. People can request it
in chat for the current task's changes, including unsaved work, or explicitly
select commits; it runs as an ordinary request of its own and never joins a
plan. Saving work does not show a cleanup offer.

The UI pass is Deslop's counterpart for screens: it brings them in line with the
project's UI guidance while preserving their behavior. People request it in
chat for the changes since their last plan, a named section of the app or the
whole app, and Genesis's ui-pass task receives that scope as its request; like
any pass it runs as a request of its own.

Passes improve the app one concern at a time, and only when the person starts
them: no pass ever runs by itself, after a plan, at a turn's end or on Save. A
finished plan's Review and Deslop (see Plans) is the plan's own step, not a run
from this list. Main chat's Passes list is compact: one line per pass Genesis
offers (Review, Deslop, the UI pass and others such as quality and data), in the
order passes run, with when it was last completed in the project, a tick and an info
button that opens the pass's description and why it can't run. People select
passes as they select emails, a line or its tick, with one tick that selects or
clears them all, and one Run for those selected. Run asks one thing: since each
pass last ran, chosen by default, where a pass that never ran covers the full
codebase and says so, or every file again, even for a pass done before. One pass sends Genesis's own request
for it as the person's message; several run one after another, in Genesis's
order, in one request. Either is a request of its own on Senior (a Custom chat's
on its Custom model, Fix it with AI's on its own); it does not change the
selected chat mode. A Genesis pass makes and builds its own plan, as its deep
run says, and commits its own work in small commits, never pushing or deploying;
Deslop and the UI pass typed on their own make no plan, run from the list they
make and build theirs, and neither commits. The list
offers no Deep run.

A Master pass runs Genesis's passes one after another in one request, each as
its own plan. The person starts it from Passes, with every pass selected and
Run, when Genesis's Master pass and every pass in its order can run here, or by
typing "Master pass" alone in main chat; Colleague can send it too. Vibe64 never
guesses one from other words. Its passes commit their work, so their commit ids
must stay as they are: while it runs, in main chat or a temporary chat, Save and
Update are held for everyone, buttons, actions and the AI's own commands alike,
and automatic save waits. It keeps running while it waits for the person, whose
reply carries it on; while it waits, Stop takes Pause's place, since stopping
is how the person ends it without replying. Each pass plan ends with one review
of its own changes and no Deslop, and the next pass starts by itself. When it
ends, however it ends (finished, stopped, cancelled or failed), Genesis records
its passes and then Vibe64 saves its work once, with Automatically save changes
on. A record refused because the Master pass left no run log of its own still
saves the work, unrecorded; a record that failed saves nothing until its Retry
records it, then saves.
Genesis records each pass's last completed run in the project, and only its own
runs count. A project whose own Genesis is too old to run a pass sees why and
the update that fixes it, instead of that pass's runs. A pass Genesis runs only
when a person names it, the Visual identity (which decides the app's look once)
and the UI masterclass pass, is never suggested and never runs with other
passes: it is listed apart, under One-off passes, with its own Run instead of a
tick, or runs from a message that names it.

A pass keeps the files it reads in a ledger beside its plan, one line a file,
so its plan holds only the work: the readers' batches, the findings and their
fixes. As it starts, the AI tells the person at once which files it will read
and which it leaves out and why (links, deleted, generated or vendored files,
lockfiles, binaries, empty files, and what the pass itself leaves out, such as
Review leaving tests to the Test pass), and starts without waiting; the person
can add a file at any time, and the AI does it for them. What a pass leaves
out by those rules needs nobody, so a pass never stalls on them.
A first run lists every file of the app; a next run lists only what changed
since the pass was last recorded, at the changed lines, and drops deleted
files. A file is ticked only when Vibe64 saw an agent of the session, the main
one or any helper, receive it whole since the pass started, in Claude Code and
Codex alike; searches, head and tail and output cut short never count, and the
AI's word never ticks one. A tick is never undone during the pass: its own
fixes never send a file back to be read. The pass's plan completes only when
nothing on its ledger is unread or waiting, and Genesis then records the pass.
Any other file left out, whether the AI leaves it out on its own or says the
person asked, is recorded as the AI's and waits for the person: the chat's
Passes shows it with the AI's reason (a dot on its button while any wait), and
only the person's own Leave out or Add there settles it. No AI, Colleague,
automation or other session can, and no question or answer of theirs is read
for it.

That proof is read coverage, which Vibe64 offers on its own: for any of a
session's files and globs, which its agents received in full, partly or not at
all, as each file is at a given commit or in the working tree, with every
read's evidence and whether it still matches. A read counts when the lines it
received are the file's lines there, whenever it was read; a window (since a
marker, a time or a turn) narrows when, and every agent of the session counts.
Agents ask with `vibe64-helper coverage` and the editor through a read-only API. It
sees only the session's recorded transcripts, never reads in other sessions or
transcripts an engine no longer keeps, and names an engine it cannot measure.

Now and then a gentle, dismissible suggestion heads the list, offering a pass
that is overdue: the interval Vibe64 picks from Genesis's advice for it has
passed, and the app has changed enough since (20 files for a pass Genesis
advises after change, 30 for a periodic one). A pass that never completed is
offered once the app has that many files in all, so a small new app is not
asked for passes it does not need yet. Its row offers
Run (since its last completed run when it has one, otherwise the full codebase),
Later, which hides it for a week, and Dismiss, until the pass completes again; a
suggestion never starts a pass by itself. The project's full test suite is
suggested the same way, though it is not a pass: "Full test suite is due" once
7 days and 20 commits have passed since it last passed on this app (or 20
commits in all when Vibe64 has no record of a pass), with Run, Later and
Dismiss; the Passes list otherwise shows when it last passed. Vibe64 records a
pass when a plan's final check passes, or when every part of the Verification
the person had run passed on the same code. Run asks the AI, as a request of
its own, to run the whole Verification once on the current code, every part
even after one fails, check the environment first, fix nothing and report each
part; the person's Run is their OK for that whole run. It is refused while a
plan's own suite runs, or while the session's plan still has items to
build or is being built.

Deslop defaults to the configured Senior model for behavior-preserving cleanup.
Auto honors an explicit request for Junior cleanup. The command and saved-commit
action go straight to Senior. A plan's Review and Deslop always uses Senior (a
Custom chat's its Custom model). Ordinary answers and planning do not start implementation themselves.

## AI tasks and Fix it with AI

Fix it with AI on Update opens one AI task window that holds the problem, the chat,
the progress in a separate view, and the result. Vibe64 proves Done by running Update
itself on the server, and only a person decides Not done, so the window closes only
once the fix is one or the other.

Every other Fix it with AI, project setup, the Data overview, and Colleague's own
tasks and reviews use the same window; a person's own request is a temporary chat. A request for a decision waits for the
person's reply before verification. Remaining conflicts return to the same repair
conversation instead of opening another task. Automatic repair is bounded to three
checks and then waits for the person. Check now retries without acknowledging
conflicts. People can review the affected files and explicitly apply a resolved
Update whether the repair was made manually, in Main chat, in a temporary chat or in an AI task. No new AI conversation or successful
AI turn is required. Changed conflicts require a fresh review, and a failed manual
acknowledgement does not start AI work. Update progress stays
visible above both Main and temporary chats, and in the AI task window. Conversation
tab buttons align above their scrollbar, and Main chat remains visible while the
other tabs scroll.
Only a successful Update is presented as finished; it does not publish work.
When updated source needs workspace preparation, a direct Prepare workspace
action runs the project's declared setup steps. The notice does not claim the
Update is still running or require an AI repair for routine preparation.

Short actions show one compact progress line that a person can dismiss or open
for full history. Their output shows human-readable messages and omits internal
bookkeeping entries that have no message. The browser remembers a dismissal for that exact attempt
across reloads. Save and Update retain each dismissal independently, so dismissing
another operation does not reveal an earlier one; a new attempt appears normally. Long-running application
output stays out of the way until opened and remains available after the run
ends. Project agents are instructed to keep full test logs in local artifacts
and return concise results, preserving failure evidence and Preview-restoration errors without
repeatedly loading passing output into the conversation.
Preparing an authenticated test suite obtains temporary cookies without
launching a second browser or rendering the application before the tests.
An interactive AI terminal is launched
explicitly, always matches the kind of assistant chosen when the session began,
and can be closed independently of the conversation. A project that declares
no application output remains idle: Preview says there is nothing to run and
keeps output-status refresh available without offering an empty launch menu.

## Communication and engineering preferences

People can choose the name Vibe64 uses in welcomes and collaboration cues.
Project owners can set a shared tone, answer length, assumed experience,
explanation style, and project-specific communication requirements in the
project's portable Genesis
source. Those choices apply when a conversation next establishes stable
context; they do not rewrite past conversation or get repeated with every
message. Personal names and prompt suggestions remain separate Vibe64 conveniences
and are not added to agent prompts.
Project settings keeps each form's controls, explanation and Save action together.
The layout adapts to the available pane width, with readable choices and a wide
project-requirements editor that starts at six lines and grows with its content.
Prompt suggestions have their own section, separate from collaboration guidance.
They wait for a five-second typing pause and at least thirty seconds between
new generations. Window focus alone does not refresh Colleague or goals. Typing
indicators use small, coalesced five-second updates without sharing draft text.
An unconfirmed message remains visible without trapping an otherwise ready chat:
people can send different words while checking the earlier delivery separately.
Team members use the team setup for Colleague, Fix it with AI, Explain & check
and Quick helper, including database and source explanations and prompt hints;
the owner's personal plans are never offered to them. Each operation resolves access for its requesting person before using credentials.
Model capability and connection failures remain specific to that operation.
Main chat always runs on the owner's setup, so a team member's Main chat
message waits in Messages for approval above the composer instead of being sent:
text only, at most five waiting per person per chat. The sender can edit or
withdraw it; the owner approves it, optionally edited, or declines it with an
optional note. An approved message is delivered exactly as the owner's own send:
a new request when idle, guidance for a running turn that accepts it, otherwise
back to waiting with the error. The delivered message names its sender and
approver. Owners see a waiting count on the chat header, the browser title and
project rows, and a snackbar with Review for each new message. Approving,
declining, editing and withdrawing are human-only.
A migrated AI request with no recorded submitter cannot borrow the current
viewer's identity on Retry; cancel it and send a new request.
Prompt hints use the actor's effective Quick helper independently of the connection
answering Main chat. Draft hints remain private to their author.

People can choose how cautiously the AI engineers a project. The choice follows
the project's source, always keeps ordinary work simple and targeted, and makes
the AI ask before a real requirement forces materially greater complexity.

## Colleague and voice

Colleague is a separate conversation for discussing ideas and operating Vibe64
across projects. It knows the selected project and session, can open their views
and ask coding agents for help through the same operations the UI uses. It has
no repository tools or engineering role. Its continuing conversation remains
available before a session exists or when a session cannot open. Each signed-in
person keeps their own Colleague history and model choice.
For a confirmed stopped native Claude conversation retained from before the
shared-runtime move, an operator correction preserves its original thread and
written discussion. Uncertain history or account ownership requires inspection;
the correction never resends an old request or grants a different account access.
The current text
conversation supports a host's global voice controls and configured display name.
Chat message timestamps include the calendar date and local time, so people can
distinguish messages from different days in Main and Colleague.
Colleague displays reply text incrementally and a voice host can speak readable
phrases before completion; only the completed answer enters saved history.
Before a tool-based answer, Colleague gives one brief, natural progress sentence
as the first check or action starts. A voice host can speak it before the final
answer, so the person hears useful feedback during the wait. It describes intent,
not completion, and further tool steps do not repeat it. This temporary update
is replaced by the answer and is not added to saved history.
The chat's Operations view projects recent durable application receipts as
executing, completed, failed or unknown and links a receipt to its exact saved
project/session/conversation target. Opening that target never repeats the
action. A verified failure can prepare a cautious retry request for the person to
review and send; an unknown outcome can only prepare an inspection request until
the real state is known. Internal catalogue lookup steps and private tool data
stay out of this presentation.
If its model addresses an application tool through the wrong native channel,
Colleague requests a correction before accepting the answer. Repeated mistakes
show a specific request error and keep the person's message for retry, rather than
reporting that project lookup or other application tools are unavailable.
If no usable Colleague model is available for the first request, no model request is
sent. Colleague keeps the draft, explains the missing AI connection/routing
prerequisite and offers **Set up your AI**, the guided AI setup. Setup and provider consent remain the
person's actions; they return and explicitly send the retained draft afterward.
Colleague can explain how to use the application from task guides shipped with
that release. It finds and reads only relevant topics, adapts instructions to
the person's actual view and permissions, and offers to perform supported tasks.
How-to questions and offers make no changes. An accepted offer or direct request
uses the normal operations and confirmations; provider consent, secret entry and
browser permission remain the person's actions. Guides give no repository access.
On request, Colleague can open the exact session's existing Plan and history
dialog, with Current plan or History selected, and waits for the browser to
confirm its display. Opening reads the plan and starts no coding work or plan
change. Missing plans, access failures and changed sessions are reported.
Until a send commits a model, each read rechecks whether a usable Colleague model
exists, without sending an AI request. Stopping or steering clears unfinished text.
Colleague can browse open and archived sessions beyond the first page, while
reporting unavailable records separately and keeping historical sessions inactive.
Changing that name keeps the conversation and model choice. People can ask it
to watch Main, temporary or AI task conversations for completed responses even while a
goal continues, finished work or
explicit problems. Code observes the conversations; only relevant changes wake
Colleague. It can also watch a host's workspace conversation without a project, using that
host's current permissions and the same code-driven notifications. Watching does
not prevent the person from continuing their conversation with Colleague.
A compact watch-count control opens watch and assignment details when needed;
these lists never consume space below the chat.
People can also delegate bounded implementation assignments: Colleague retains
the original request, follows up within a turn allowance, arranges review
in the same session and brings back evidence when the work is ready for their
testing. Explicitly linked assignments can exchange relevant questions and
answers across projects and sessions, while keeping their separate worktrees,
targets and allowances. Questions requiring a product decision return to the person.
Colleague also manages the named existing app accounts used by Preview through
Managed app access, preserving the selected source and its normal Save workflow.
Configuring a name does not create an account or sign the browser in. Colleague
can also explain development Env setup from variable names, presence and ownership
without receiving stored values, apply values supplied by the person, and remove
explicitly requested user overrides. It preserves other entries and opens Env
for secret entry or stored-value inspection. Host-owned values remain protected.
An Env change does not restart the app or prove it runs. Colleague can list a
session's configured integration slots and search the editor's available services.
It receives metadata, not saved settings or credentials, and distinguishes
configuration from working connections. It can save requested Development slot
and registration changes against the current revision, preserving other slots,
fields and application extensions. Credential values stay behind references;
provider validation still applies. Configuration removal is distinct from
disconnecting, registering a provider client, session Save and publication.
Through an application's declared
development setup command it can check connections, start requested connection
or verification work, cancel pending consent and disconnect an app connection.
The person completes browser consent in Integrations. Colleague can open the exact
development integration, or a Staging integration when the host supplies that
view without requiring a development session. It knows which slot and environment are actually shown,
including whether the displayed configuration has unsaved changes. Missing slots
or failed loads are reported instead of claiming the requested integration opened.
Reopening the same slot refreshes its connection status through the existing
application command. Its configuration and connection controls are brought into
view after loading, without moving keyboard focus. On compact screens, opening
a project view reveals it; opening a coding conversation reveals chat. Colleague distinguishes hidden
project views from the chat currently shown.
Existing owner-only payment
and advertising controls retain their account, environment, review and explicit
confirmation requirements; development source may still address a real provider
account. Colleague can report a session's database identity, schema counts and
current query activity, refresh its schema snapshot, and request cancellation of
one exact query. It can open Overview, ERD or Data, and distinguishes a loading or
unavailable database from a loaded view. It can open an exact, fully qualified
table in Data and report the actual selected table. First visits use the normal
read; returning to a table preserves its mounted draft and results. Missing tables
and running queries prevent selection. This does not prove a query succeeded.
View selection survives navigation and
reload through the URL. Switching between its three views preserves the mounted
SQL draft; leaving or reloading the workspace does not preserve an unsaved draft. It receives no SQL, rows or credentials. A cancellation receipt
is not proof that execution has stopped or changes were undone; engineering work
still goes to coding conversations.

Colleague can inspect Models without an open project, search role
choices, preview their effect for the owner and collaborators, and save explicitly
requested changes through the normal owner and revision checks. It distinguishes
these future workflow choices from running agents, session chat modes and its own
model. The owner can also ask for saved regular Z.AI setup facts without exposing
a key or changing settings. Saved facts do not prove current paid-model access.
Account connection and credential entry remain in AI Accounts. Complete
product-operation coverage remains in progress.
Regular Z.AI connection failures explain temporary overload or insufficient
balance when reported by the provider, while preserving any existing saved key.

Colleague opens one written conversation with optional speech controls from its
header avatar, without Talk/Text tabs. Opening starts neither recording nor sound.
Tap Talk for hands-free or hold for push-to-talk. Minimize retains audio and marks
the header avatar, including active listening; its adjacent Stop voice button ends
audio. X or Escape stops voice while preserving the typed draft and saved history.
Messages scroll while the header and composer remain available. Model selection,
Stop and Send/Steer share the composer toolbar. Colleague gives brief replies and
expands when asked. The face and voice tools start visible as a small
fixed overlay at the upper right. The larger face has both smaller voice buttons,
with transparent space around it so text scrolls behind the face itself.
The anonymous icon expands it and the small minus button hides it; there is no size menu.
Hiding the artwork never replaces the conversation or rearranges composer buttons.
Review/recovery and a stop control for hidden active recording remain reachable.
Mobile uses the same controls in a full-screen frame.
A project's Main agent retains its original coding chat, with voice controls
beneath its face rather than beside Send. The same optional host artwork and voice controls appear in its
existing coding chat; the retained target uses the original caption dialog when
that view is absent. Tab from a nonempty message focuses Send/Steer; Enter sends it.

Colleague and the project's Main agent share one voice window. Push-to-talk and
hands-free work for both, including listening while an answer speaks. Voice uses
the selected conversation's ordinary model, tools and permissions, with no extra
interpretation call. Both use their ordinary transcript when present; Main's
fallback shows recognized words and answers as captions. Microphone and
spoken-reply choices are independent. A recording keeps
its original destination and identity; the typed draft stays separate. Review keeps
words until Send or Discard. Holding the Colleague avatar starts a reviewed recording.

The voice window belongs to the application rather than the selected chat screen.
Minimizing and navigation preserve its target. An explicit target change releases
the previous audio and requires unfinished words to be completed or discarded.
Stop speaking stops audio; Stop agent work stops the target's work. Installed male
and female voices can be selected through the Voice settings cog for future spoken
replies without changing the
reasoning model. Access loss or leaving the application releases the microphone.

Another AI agent can drive Vibe64 with the person's access, through a sign-in
the person approves or a personal access token they create on Connected agents,
and each person lists and revokes only their own. A token ends once it goes 90
days unused, each use moving that date, unless it was created never to expire;
tokens made before this rule count their 90 days from the day the editor first
ran with it. A person who stops being a member of a workspace loses every agent
and token at once, and coming back restores none.

## Integrations

People can configure application integrations in the session's Integrations
page. Available services are grouped into collapsible categories with counts.
Search narrows the services within each category and hides empty groups. Small
vendor icons identify services in the catalog, saved configurations and detail.
The form reads and writes the same portable configuration a person or AI
can edit from the command line. Secrets stay in Env. n8n setup can discover the instance’s public OAuth settings
on request, then guide client registration and consent using the application’s
own callback and credentials. Discovery updates the draft without connecting
an account. An explicit n8n registration action can save the new client and
private credentials, then start the application’s consent flow. An uncertain
result asks people to inspect n8n and Env before trying registration again.
Conflicting source edits
preserve the form draft and require a reload before saving.
An explicit assistant setup request appears as a Configure card in the saved
conversation. Opening it selects that session's development integration; a
removed slot is explained instead of opening an unrelated account. The card
survives returning to the conversation and reload. Opening it does not grant
consent, connect an account or automatically resume the assistant. People with
project access can skip a saved request; its Skipped state survives reload.
Connecting or checking an application integration and skipping its request do
not require AI access. Existing owner-only integration operations remain restricted.
Skipping leaves the application account connected and does not automatically
resume the assistant. When the application's setup command confirms the requested
connection, the saved card shows Setup completed. That records the setup decision;
later reconnecting or disconnecting the account does not rewrite the old request.
After setup, continuation uses the owner's effective Junior model (a team
member's continuation waits for the owner's approval), without changing their selected chat mode or adding
a pass. Uncertain delivery can be checked without sending twice.
If configuration changes while an application connection command runs, its result
is rejected and people are asked to reload and check the account before retrying.
The command is not automatically repeated.
Saving configuration does not claim that an account has connected; the application verifies account
access through its own connection flow. For a shared development account,
people can check that flow, connect, resume pending provider consent, cancel an
attempt, or confirm disconnection from Integrations. Missing application setup
is identified explicitly. Individual users still connect inside the application.
Returning from pending provider consent checks the application's connection
status automatically. A failed check leaves the attempt available to retry.
Connected accounts offer Reconnect for OAuth or Verify again for credentials.
Cancelling replacement consent keeps the previous OAuth grant. Credential checks
use the current Env value; a failed check remains visible without erasing the
last successful verification record.
When the application supplies a verified account label, the connection screen
shows which account is connected. The label is informational and disappears
after disconnection.
Disconnect removes the application's saved connection and pending consent.
Its confirmation explains that provider permissions, configuration and Env
credentials remain, and that provider-side revocation may affect other apps.
Changing the selected account or session dismisses outstanding confirmations.
When a host supplies Staging integration management, people can switch
between Development and Staging. Staging shows the staging release's configuration
read-only and labels its release; changes are made in Development and published
to staging.
Development drafts survive the switch. The workspace owner can manage Staging
connections, and a changed release dismisses outstanding confirmations. The
selected environment and connection are restored when returning to the page.
A removed integration cannot trigger connection commands from a stale selection.
When a service needs a document identifier to verify access, people enter it
before connecting. That value survives navigation within the tab and is used
for the connection check without becoming source configuration or an Env value.
OAuth setup can suggest a callback from the host-supplied application address.
People can edit it and open Env with the key and value prefilled, then explicitly
save it. The callback can be copied, and Env explicitly labels replacement when
the key already has a value. The application must implement that route and the provider must register
it; showing a suggestion does not replace existing Env values.
Source-scanning integrations also keep their service credentials and policy
choices in that file. Saving a scanner configuration does not start a scan or
grant access to other projects in the workspace.
Application AI configuration preselects no model: people choose a provider
and model from a bundled, dated catalogue, then an administrator's Env key or
individual accounts owned by their app's users. Changing providers clears the previous key reference. The application's
chosen framework owns inference and personal account screens; this setup is
separate from the editor's coding-assistant accounts.
For integrations with assistant controls, people can disable assistant access,
set a default permission, or choose which actions require a decision. These
choices are saved with the same portable configuration and remain separate from
provider account permissions. The application owns enforcing them when the
assistant uses a connection.

Integration setup takes people directly to the matching development Env key for
credential entry, with secret values masked and an explicit save.

Returning to Integrations restores the selected service and search for that
project session and checks the application's connection state again.

Unsaved integration configuration stays available when people switch sessions or
visit another project page in the same tab. Returning checks for outside edits;
closing or reloading warns before losing an unsaved draft.
If saving is temporarily blocked by assistant work, people can retry with their
draft intact. Actual outside edits still require reloading before saving.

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

Confidence Flags and Confidence Exp reuse the project OAuth registration action.
The owner registers against the fixed Confidence MCP authority; the client ID
is saved in configuration and the secret/callback/recovery ID in development
Env. Existing values and uncertain-registration safeguards remain enforced.
Consent and callback execution belong to the application; this does not attach
Confidence tools to the Vibe64 coding assistant.

Sanity setup can register a project-owned OAuth client explicitly, save its
credentials in development Env, and start the application's consent flow.
Existing Env values remain protected. People may instead supply a Sanity API
token. Saving either connection does not attach tools to the coding assistant.

Google Ads shared-account owners can prepare an existing-account Search campaign
in Integrations, create it paused and separately review launch, pause and reports.
The application owns credentials, Google calls and advertiser authorization; the
editor saves a portable campaign plan and invokes its declared command. Google
bills the selected account directly. Tracking/billing readiness is confirmed by
the operator; account provisioning and other campaign types remain outside this
first Search path.

## Payments

Stripe and Paddle configuration includes recurring payment plans, feature names,
renewal credits and separate sandbox/live account and Env references. The editor
explains payment events and checkout setup and suggests application URLs from
the host-supplied address. Saving this declaration does not create provider
products, charge customers or certify that the application implements payments.

Paddle payment setup distinguishes its public checkout token from backend
secrets and opens the matching Env entry for each. A public-token entry starts
with its key filled and an empty, unmasked value for the user to supply.

Workspace owners can explicitly preview a development project's payment
catalogue for its configured sandbox or live merchant. The application command
returns proposed changes, provider drift and unfinished requests. Publication
requires reviewing the target account and environment in a confirmation;
configuration edits invalidate the review. Missing application implementation
is explained. Provider records and publication state remain with the app.

For configured Stripe/Paddle payments, the public editor can prepare a reviewable
chat draft covering app billing, signed webhooks, credits and the payment
catalogue command. The draft carries the public operation contract and native
framework guidance, so generated projects need no access to the editor's source
checkout. Preparing the draft does not send it or publish provider changes.
It also includes the portable payment schema, semantics and expected test outcomes
for the chosen framework, without requiring non-JavaScript apps to run JSKIT.

Payment readiness is a separate read-only app report. The editor shows credential,
merchant, charge/payout, catalogue, webhook, checkout, website and running-app
checks individually. Unknown/manual checks remain visible; no single badge
claims provider approval or launch readiness from a valid API key.

An interrupted payment catalogue write can be recovered from the editor by
reviewing the pending operation and confirming a matching provider object ID.
The application verifies the current review and provider object before updating
its own mapping. The editor never clears uncertainty solely on a claim that no
provider object was created.

Payment management also works against a host-selected staging release, while
its configuration stays read-only. The owner reviews its catalogue using that
release's environment; a release change discards previous reviews and results.

Payment management includes read-only billing history for an explicitly selected
application billing account. Subscription and invoice/transaction pages retain
provider status, distinguish unknown paid amounts, and offer bounded pagination.
The application authorizes access and resolves its own provider customer mapping.

## Genesis and Architecture

Genesis remains the portable authority for what a project is, how its Program
is explained, which technologies it uses, its environment/resource
declarations, and its explicit Verification evidence. It also composes and
transports other named Stack sections without interpreting them. Vibe64 owns
the strict mechanical contracts for workspace setup, launch, preview identity,
and application deployment, then executes them under its host policy without
inventing commands from a framework or project shape.
Projects can also declare initial memory estimates for preparation, application
startup and running work. These hints are separate from measured use and host
limits; missing or invalid estimates do not by themselves block a valid
application or require successful preparation to run again.
When a host refuses preparation or Preview for resource reasons, people can
inspect the host's recorded decision and use its recovery controls without
opening another AI chat. Reloading preserves access to that refusal; a healthy
running Preview supersedes it. Accepting recovery follows the original start
instead of launching a duplicate. Rechecking first reads current preview state;
it never force-restarts an app merely because its start response was lost.
Test-specific refusals remain test-specific: inspecting or rechecking one must
not turn it into an ordinary application start.
When the host holds a browser test because resources are unavailable, the normal
Preview remains usable during a five-minute decision window. Chat says it is
waiting for resources. The owner can resume the same test or cancel
it; expiry also ends the request without running tests. Reloading the page does
not discard the wait, but losing the owning assistant does. Retry still
checks current safety and never creates a duplicate test.

Project code indexing automatically prepares the language parsers it needs without
changing project dependencies. Hosts can provide a complete prepared parser set
for offline use. Indexing releases its native parser memory when it finishes,
while parser downloads remain cached for later work.

Architecture is one pannable, zoomable sheet: explicit UI pages, screens and
scenes above, Engine directory-rooted subsystem circles below a horizontal
divider. Registered web routes show host-relative paths; no filesystem routing
is assumed. Every indexed owner remains visible without imposed layers or an
import web. Declared entries say Start here; support resources are subdued.
Source-size growth is bounded. Explicit shared libraries form a right-hand
stack, followed by opaque external dependencies with public metadata only.

The spatial journey is subsystem circle → interface square with directory-grouped
file icons → that file's interface. A square and compact
skeleton appear immediately; a faint circle behind it preserves context.
Zoom in enlarges and centres the initial target together. That target owns the
gesture even as neighbours move under the pointer. Zoom out returns through
enclosing views without aggressive recentring. Breadcrumbs offer Engine,
subsystem and file returns. Hidden map and file-browser elements retain their
mounted state. Interrupted gestures and repeated entry/exit remain usable.
An explicit Back control retraces file-to-file links, including cross-subsystem
jumps, restoring the previous declaration. Close and Esc return one enclosing level.

The square distinguishes observed cross-subsystem imports, declared API members,
file-level review candidates and other available exports, preserving callables,
components, values and types. Import paths are secondary. Current source
identity/ranges resolve exact implementation links, including re-export aliases.
Exports in externally used files outside the declared surface are review
candidates; internal file exports are not automatically subsystem API. Missing
analysis stays explicit. Selecting a signature reaches its file and declaration
inside the square. File icons retain directory nesting/search and source-size
comparisons within their subsystem. Tight signature rows and compact headers
preserve reading space. The existing single-file viewer retains signatures,
recorded returns, authored Genesis Program descriptions, on-demand file overviews
in an Explanation field with Generate/Update controls, function purpose and
pseudocode in an inline Pseudocode field without an embedded chat. Function explanations
identify applicable caller inputs and practical outputs: what is supplied, what is returned,
and how to read the returned data or invoke its operations, separately from effects.
File overviews explain scope and behavior without function input/output sections.
Subsystems display their Genesis-authored responsibility and associated capability
explanations in dedicated Program views. No action links to the raw subsystem
or Program Markdown files. Source-citation failures remain visible;
text can be selected without activating a signature.
The viewer also retains exact symbol Code. Whole-file Code uses the same viewer,
editing, autosave, conflict and file controls as Files, with its browser hidden. Generated interpretations are
informational only, cached privately against actual saved source and guidance,
and regenerated on the next explicit explanation request after changes. Opening a file or
selecting a declaration makes no AI request. Files retains its full browser.

Purple protocol-neutral page/controller bridges remain evidenced and hidden
initially; page selection focuses its calls and the menu can show all.
Each receiving file has a separate port on its owner. Available operation facts
open the receiving file and an exact declaration when supplied; missing or
ambiguous destinations never create guessed arrows. Technology/language owners
discover facts; the viewer parses no source. Editable Blueprint, Program and
subsystem explanations allow an AI to propose responsibilities/API boundaries
with source evidence for review. Usage does not prove intended design.
Genesis's subsystem map supplies names, responsibilities and the complete
directory-owner list. Stack's Architecture layout supplies placement and explicit
library/support roles without changing that ownership. Existing Program
capabilities enrich subsystem and file views. Loading failures offer Retry loading;
Reload architecture reads existing snapshots. Re-scan project is a separate
Architecture toolbar option, absent from individual files. It rebuilds signatures
and links from source and existing Genesis documents, without rewriting Program
or generating explanations. The running stage and elapsed seconds
show progress, including after leaving and returning to the view. Other viewers
of the same session share that status through live updates, and reconnect reads
the current outcome. Duplicate scan requests reuse the running operation;
cancellation waits for cleanup. Inspector failures retain the
previous index and show bounded command output inline.
Unchanged source indexing retains valid UI observations; stale UI evidence shows
a short refresh notice while Engine browsing remains available.

## Learning

Learning does not belong to a project. A yellow learner plate with a black L,
present on every signed-in page, opens the Learning environment above the
current page: Courses (course cards and progress, course pages, the catalogue
and the owner's custom-course form) and the open lesson. Closing it
returns to exactly where the person was; reopening it returns to the same lesson,
step and scroll position, and resuming the lesson in another browser opens its
last-read step. Minimising it keeps that
place while the full application and Colleague stay usable. On a phone Learning
is a full-screen sheet.
A lesson is a short sequence of steps that a person can read without AI: text,
diagrams that play their animation on request, and optional lesson notes. A step
can show the real place in the application it talks about, ringing the control
with a caption. Each step is checked in one of six ways: an automatic check of
the learner's own work in their practice project, a multiple-choice question
compared on the server, a review check (on Check my work, the learner's own AI
judges their practice work against the author's rubric, and a Passed result is
final), a fact the installation reads for the learner on Check now (such as
their AI being set up for Colleague), the learner's own Done, or no check for
reading. A lesson
is complete when every required step has passed in the attempt in progress; a
restart or redo starts again with fresh results.
The learner's own result that completes it opens a Lesson finished screen; Finish
archives the attempt (its record, practice project and teacher conversation) and
offers the next lesson or the courses.
Colleague is the teacher. Teach me minimises Learning and opens Colleague,
whose header button opens the current step in a dialog, and Colleague explains the step in its own
words, by text or voice, opens and highlights real screens and replays diagrams.
Colleague never judges: only automatic checks, the answer comparison, review
checks, fact checks and the learner's own Done change a step's status, and Colleague never
runs a review or reveals the correct
choice. Colleague keeps short private notes about how each person learns, which
that person can read, edit and clear in Learning and nobody else can read; notes
never affect results.
Lessons started in the earlier teacher-conversation format stay readable in
history and can be ended, but cannot continue; their completions keep counting.
A lesson that needs an application gives the learner a practice project: a
project of theirs with its ordinary chat, Preview and Dashboard and full access
during and after the lesson. Practice projects live in the learner's own
learning space, completely apart from normal projects, by the same mechanism on
both hosts: they never appear among projects, and nobody else can open one, the
workspace owner included. A lesson is either in progress or not; while it is in
progress the learner is in the learning space only and opens no normal project.
Learning lists the learner's practice projects; each can be archived (the same
archive as normal projects, without rebuildable dependencies) or deleted with
one click, which ends its lesson attempt and keeps the learner's progress.
Continuing a lesson reuses its practice project while it exists.
Public Vibe64 owns this shared learning experience. Text lessons work without
a host or a speech service; optional speech uses the existing voice integration.
Lesson authors retain the original coding-agent and reviewed Git workflows,
and an isolated draft-lesson store a host can use.

Teaching authors validate local topic content and produce reproducible lesson
bundles through the Vibe64 command; draft lessons stay labelled as drafts.
Official catalogue courses are installed and updated from Courses, by the
workspace owner alone; everyone else browses the catalogue. Other content
is installed by the operator from an exact pinned local source. A started lesson
keeps the exact content it was started with. A learner who starts another
release keeps passes for an unchanged lesson, even when other lessons or their
order change; changed lesson content must be passed again. A learner can
explicitly end a saved attempt and ask Colleague to continue its original pin in
a fresh exercise, even after release disablement, without taking over a
different active lesson. Disabling a release blocks new starts while existing
attempts continue.

A pinned lesson without a declared practice exercise is taught without creating
a project or session. Its attempt names no practice project and keeps durable
progress; exercise tasks retain their preparation requirements.

## Developing and distributing Vibe64

Maintainers can develop Vibe64 inside another editor's preview. The development
preview runs a complete editor with its own runtime state and an independent
copy of a bundled, dependency-free Node example. The example has complete
Genesis guidance, needs no database or external services, and preserves edits
across preview restarts. Frontend changes update through the development server;
server changes take effect after restarting Preview.

People install a compact built editor through npm while retaining the frontend,
terminal, repository and project-understanding features. Maintainers can build
and test the exact distributable before publishing it; release preparation does
not remove their installed development tools. The installed editor includes the
database drivers required by its Database view.
The standalone editor can use coding tools installed on its launching shell
path when running as the same local user. Catalogue and cross-user commands retain
their prepared execution environment.
