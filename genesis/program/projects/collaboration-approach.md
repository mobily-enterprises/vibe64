# Choose a collaboration approach

People can keep project-wide communication preferences in portable project
source while retaining personal naming and Vibe64 prompt suggestions as UI
conveniences outside agent prompts.

## Sources

- `packages/vibe64-genesis/src/server/index.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-project/src/server/settingsAssistantContracts.js`
- `tests/server/vibe64SettingsActionTools.unit.test.js`
- `packages/vibe64-project/src/server/registerRoutes.js`
- Main: `packages/vibe64-project/src/server/projectSettings.js`
- `packages/vibe64-project/src/server/service.js`
- `packages/vibe64-core/src/server/projectPromptHints.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261224-prompt-hints-private.js`
- `src/components/studio/ProjectSettingsPanel.vue`
- `src/composables/useVibe64CollaborationSettings.js`
- `src/composables/useVibe64SessionPanel.js`
- `src/lib/vibe64ProjectSettingsRealtime.js`
- `src/lib/studioGateApi.js`
- `src/lib/studioUrls.js`

## Public contract

Project settings presents the tone, response-length, assumed-experience, and
explanation-style choices supplied by the exact pinned Genesis contract, plus
optional project requirements. Vibe64 does not duplicate those choices or
their instruction text. Saving changes `genesis/collaboration.md` in the
standalone source or selected catalogue session source, so the result follows the
same source authority and history as the project.
The controls and their Save action stay together beside the section description,
stacking below it in narrow panes. Project requirements spans the form width,
starts at six rows and grows up to eighteen before scrolling. Prompt suggestions
has a separate section and Save action. Material typography and theme colors
provide the same hierarchy in light and dark themes.
An unsaved choice survives refreshes of that same source. Switching project,
source kind or source session loads the new source's choices; the previous
source's draft is never submitted as the new source's settings. A temporary
query-loading interval does not by itself discard a same-source draft.
Settings reads retain their original project and source through transport
retries; switching projects does not redirect an earlier read to the new one.
Save keeps the choices disabled through the follow-up canonical settings read, so
the previous save's refresh cannot overwrite a newly enabled choice. A failed
save releases the controls and preserves the draft for retry; a failed read
uses the existing settings error and Retry view. Save failures use the shared
action feedback, without also opening an unexpected-UI-error dialog.

Only the project owner can change collaboration through Project
settings. The action boundary enforces this for HTTP and direct callers, using
the authenticated actor rather than an input field. Prompt-suggestion changes
use the same owner check. Anyone independently authorized to edit the source can still change
the Genesis file directly. Genesis validates the complete declaration and
expands it only in stable session context. The change affects conversations
when they next establish or refresh that context; it does not alter past
history or live Codex developer instructions.

The prompt-suggestion switch is a separate Vibe64 project-runtime setting. It
controls whether Vibe64 offers optional next-message ideas and never changes
agent instructions or `genesis/collaboration.md`. It is kept in the project's
private folder in the editor's private state
(`editor-private/projects/<key>/settings/prompt-hints.json`), which no session,
agent or Preview can read or change; until 24 Dec 2026 it was in
`projects/<key>/settings/prompt-hints.json` below the state root, and
`20261224-prompt-hints-private` moved it. The preferred name is a
personal account or local profile choice used in Vibe64 welcomes and
collaboration cues. It is never written into project source or sent as agent
context. A local profile is kept in the editor's private state
(`editor-private/profile/personal.json`, Core's `personalAiProfile.js`), which
no session, agent or Preview can read or change; until 24 Dec 2026 it was in
`profile/personal.json` below the state root, and
`20261224-personal-profile-private` moved it.

Colleague reads and changes collaboration and prompt suggestions through these
same actions, with fresh actor/project authorization and the same owner checks.
Its bounded settings result identifies the source session and returns the current
Genesis choice IDs. It marks incomplete requirements and choice descriptions;
an excerpt must never replace complete requirements. A requested preference
change preserves the other fields from a fresh, complete read. Large requirements
edits can use Project settings or a delegated coding conversation. Colleague does
not receive source paths or environment credentials from this settings view.

## Implementation map

- The persistent session panel owns project-settings refresh events for its
  project: a change to its settings (a save, which names no reason, or the
  repository workflow), never another project's, a runtime opening or closing,
  an approval or a GitHub change. Active selected-source and explicit-session
  readers refresh through that one owner; inactive source entries become stale
  without starting reads. Engineering settings keep their separate query and
  refresh subscription, narrowed the same way.
- Project settings reads its source session's files again only when a change can
  have changed them (`src/lib/vibe64ProjectSettingsRealtime.js`): a turn
  checkpoint or source editor change naming `genesis/engineering.md` (the
  engineering read) or `genesis/collaboration.md`, `genesis/stack.md` or
  `vibe64.connections.json` (the settings read); any changed file while it shows
  connections, whose use comes from the session's manifests; a checkpoint that
  names no paths; the source session's update, starter or preparation; and a
  session of the project opening, renewing or archiving, which changes the
  shared database choice. A turn's status never reloads it.
- `collaborationSettingsState()` reads the selected source through Genesis and
  returns Genesis's current choice catalog.
- `saveCollaborationSettingsState()` serializes source mutation with other
  project work and delegates validation and writing to Genesis.
- `savePromptHintsState()` changes only the independent Vibe64 prompt-hints
  record.
- Every project settings save (collaboration, prompt hints, engineering,
  template, development database scope) reports `projectSlug` from the service's
  one `currentProjectSlug()`: the request's slug, else the selected project's
  normalized slug, never a raw directory name, so the project-changed refresh
  reaches the page of that address (`tests/server/vibe64ProjectService.unit.test.js`).
