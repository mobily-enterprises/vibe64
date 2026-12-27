# Publishing pages

A session's AI publishes a page with one shell command that Codex, Claude and
OpenCode all run, so a result meant for others becomes a page everyone on the
project can open, outside the repository.

## Sources

- Main: `packages/vibe64-pages/src/server/service.js`
- `packages/vibe64-pages/src/server/pageStore.js`
- `packages/vibe64-pages/src/server/pageFiles.js`
- `packages/vibe64-pages/src/shared/pageLinks.js`
- `packages/vibe64-pages/src/shared/pageLimits.js`
- `packages/vibe64-pages/src/shared/pagesChanged.js`
- `packages/vibe64-pages/src/server/pagesChangedPublisher.js`
- `packages/vibe64-pages/src/server/Vibe64PagesFeature.js`
- `packages/vibe64-terminals/src/server/agentPagesCommand.js`
- `packages/vibe64-terminals/src/server/agentHelperCommand.js`
- `packages/vibe64-terminals/src/server/sessionGuidanceInput.js`
- `packages/vibe64-genesis/src/server/promptContext.js`

## Public contract

- `vibe64-helper pages publish <file.html | folder> [--title "Title"] [--json]`
  publishes one HTML file (as `index.html`) or a folder with an `index.html` at
  its top. The wrapper reads the files with the agent's own access, skips hidden
  entries and refuses links. The title is `--title`, else the page's `<title>`,
  else the file or folder name.
- `data <page-id> <data.json>` adds a version with only `data.json` replaced, and
  `refresh <page-id> …` sets, replaces or (`--off`) stops the page's refresh
  (see `refreshes.md`); `list` adds each page's refresh, and `refresh` prints its
  schedule, how it runs, as whom and when it next runs.
- `update <page-id> <file.html | folder>` adds a version under the same link and
  keeps the title unless `--title` changes it; an archived page refuses updates.
  `revert <page-id> <version>` brings a kept version back as the newest one.
  `list` prints every page with its id, title, version, last update, archived
  state and link; `--json` prints the service's answer. `guide` prints the page
  design guide (`pageDesignGuide.md`, read by the pages service): rules (answer
  the reader's first question at the top, status as tinted pills, tables for
  comparisons, inline SVG charts, no walls of text, self-contained, phone width),
  a short HTML example of each `_vibe64/page.css` component, and how to build a
  page that keeps itself up to date: its layout reads `data.json`, a command
  refresh is the usual choice, and its script is tried first with
  `VIBE64_PAGE_DATA=/tmp/data.json`.
- Publish, update and revert print the page's link first: its app path,
  `/app/project/<slug>/dashboard/pages/<page id>`, then a Markdown link to give
  in the chat. Mistakes exit 2 with the usage; refusals exit 1 with their reason.
- A page holds at most 500 files and 20 MiB, with paths of at most 240
  characters; no part may be empty, `.`, `..` or hidden, and the top `_vibe64`
  folder belongs to Vibe64. A page id is the title's words and six random hex
  digits.
- Storage: `<project state>/pages/<page id>/page.json` (contract
  `vibe64.page.v1`: title, maker, session, created and updated times and makers,
  archived state, the current version and the kept versions, each with its title,
  a data-only one marked `dataOnly`) and `versions/<n>/`. The last ten layout
  versions are kept and, apart from them, the last five data-only ones (a
  refresh's, or the agent command's new data.json; `PAGE_LIMITS`), so frequent
  refreshes never push out a layout version. A data-only version hard-links the
  unchanged files of the version before it (a copy where the filesystem refuses a
  link) and writes only its data.json; no version's file is changed once
  written. A version is written beside the
  others and renamed into place before `page.json` is replaced, so a reader sees
  one whole version; a numbered folder left by a write that stopped before
  `page.json` named it is replaced by the next version. The maker is the person behind the session's latest
  message, else whoever runs Vibe64 here.
- The engine-neutral session guidance names the command for every engine, tells
  the AI to read `vibe64-helper pages guide` in full before writing a page and
  build it from `_vibe64/page.css` components, and tells it when to offer a
  page in one line, when to make one without
  asking, to say a changing page can be kept up to date and, when the person
  wants that, to build it with `index.html` reading `data.json` and
  `vibe64-helper pages refresh`, preferring `--command` unless gathering the data
  needs judgement, to update a relevant
  page instead of making another, not to offer pages for quick answers, code
  changes or repository documents, to offer once per topic, and never to put
  secrets in a page. Guidance registered before pages existed stays valid.
- Each successful publish, update, data refresh (a scheduled command's included),
  version restore, archive, restore and delete publishes Pages' own changed event
  (`vibe64.pages.changed`, `pagesChangedPublisher.js`; the project's other screens do not
  listen to it) with
  `pages: { pageId, version, action }` and never the page's contents; a failed
  change publishes nothing, and an announcement that fails is logged
  (`vibe64.pages.announce_failed`) without failing the change.
  `pagesChangedPayloadMatches` (shared) tells an open
  viewer or list whether the change is theirs.
