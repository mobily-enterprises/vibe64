# Working session interface

Presents the selected project's working session as one retained workspace for
conversation, application preview, files and engineering tools.

## Sources

- Main: `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotChat.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotDialogs.vue`
- `src/components/studio/vibe64-session/Vibe64SessionFiles.vue`
- `src/components/studio/files/Vibe64ProjectFiles.vue`
- `src/components/studio/vibe64-session/Vibe64SessionSourceEditor.vue`
- `src/components/studio/vibe64-session/Vibe64SourceInterface.vue`
- `src/components/studio/Vibe64SessionPanel.vue`
- `src/components/studio/Vibe64DestinationButton.vue`
- `src/composables/useVibe64AutopilotView.js`
- `src/composables/useVibe64SessionToolPane.js`
- `packages/vibe64-system-graph/src/client/components/Vibe64UiStoryboardView.vue`

## Public contract

Given the currently selected project/session, its admitted services and current
viewer access, the workspace presents the conversation and selected project tool.
Switching tools retains their mounted content while hiding inactive views and
suspending their automatic reads. A tool opened at its dashboard address asks for
the project side (on a phone, in place of the chat) when it becomes the pane; AI
access or the session's source settling later re-checks it, falling back to Env
when it is no longer available, without asking again, so a chat the person opened
stays open. Of the session hosts kept alive, only the selected one mounts the
routed Dashboard page, so its reads happen once; switching sessions moves it.
Session changes use the existing session owners
and do not adopt another conversation's native identity or source authority.

Architecture, Changes, Files, Database and the GitHub panels use one shared
destination button, labelled with the place it opens and showing that place's
icon: **Dashboard**, **Architecture** in Files or Database opened from
Architecture, and **All issues** or **All pull requests** inside an issue or
pull request. It owns the text-button presentation and that closed list of
places, so it can never read as Back or show a back arrow, as JSKIT's
`nav/back-control` requires; the calling view chooses the place and keeps its
destination or navigation handler (`openDashboard`, `openArchitecture`).

Files retains Repo, Session Dropzone and Session browsing; the project-wide
Project Dropzone and Project Backups live on the Dashboard's Project files page
(`src/pages/app/project/[slug]/dashboard/project-files/index.vue`). Repo and Architecture share
the same source viewer/editor, including language highlighting, autosave, base-hash
conflict checks, download and source references. Architecture hides the viewer's
file browser and conversation dock; its source links remain in the canvas and
**Previous view** restores the previous Program, source file or subsystem. A Program is a
capability explanation with an explicitly authored main source and supporting
files; opening it never opens its Genesis Markdown as a source file.
Files and the source viewer, with CodeMirror and the file browser (about 1.2 MB
of script), load when a session first opens Files or a source file, not with
every project page.

File interfaces use the native language facts, distinguishing recorded exports
from intended subsystem API and externally observed imports. Opening a file or
signature does not ask an AI to explain it. Explicit Generate/Update controls
request a file overview or function pseudocode from the asker's Explain & check model, through
the original source service. Saved text remains readable during updates.

The component does not own project, provider, execution, account or teaching
policy. Its composables and package services retain those operations and their
permissions; server rejection is surfaced instead of assuming a view change
performed the requested effect.
