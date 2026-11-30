---
name: genesis-ui-masterclass-pass
description: Rebuild a whole app's UI and UX to its design system's own standard (for example Material 3) through a UI masterclass pass, one plan run to completion in which two fresh expert agents review every screen, shared and generated screens first, at four widths in light and dark, round after round until both find zero problems. It is rare, long and costly. Use only when asked for a UI masterclass pass by name; never for a UI pass, automatically, after a plan, or in a Master pass that does not name it.
---

# Genesis UI masterclass pass

Make the app an absolute masterclass of its design system and immaculate UX.
Treat the current UI as a disaster zone. Fix absolutely everything, every
screen, including every screen that is generated or assembled from shared
parts, whatever content it is showing. Do it as one plan, run to completion
with no questions unless absolutely necessary.

This is the UI pass's deep, expensive big brother: a whole-app rebuild of the
UI and UX to the design system's own standard. It is rare, long and costly, so
it runs only when a person asks for a UI masterclass pass by name: never
automatically, never after a plan or because implementation finished, and in a
Master pass only when its request names it. A request for a UI pass, of any
scope or depth, is the UI pass, never this one.

Run Genesis operations as the "Run Genesis commands" section of
`.agents/skills/genesis-project/SKILL.md` says, resolving the invocation once,
before the first one.

Follow the configured Collaboration approach for user-facing updates, including
its technical depth and response length. Report concrete progress,
findings, or blockers; do not announce that you are following guidance.

## Load the effective project instructions once

A UI masterclass pass request may arrive as a complete Genesis-generated prompt
or as a direct request such as `UI masterclass pass` or
`UI masterclass pass the Orders section`.

If the current task already contains `GENESIS CONTEXT` whose task is
`ui-masterclass-pass`, continue with it directly. Do not generate another
prompt.

Otherwise, before resolving scope, run the Genesis
`prompt --task ui-masterclass-pass` operation once using the invocation rule
above. For a bare `UI masterclass pass` request, pass no request argument.
When the user names a section, commits or your own changes, pass that exact
request as one safely quoted argument. Treat the printed prompt as the
instructions for this same turn; do not dispatch it to another agent and do not
generate it again. This step composes the selected Stack's UI masterclass pass
guidance and any project customization with the portable contract below.

When the user asks for a deep run of this pass, pass its Deep request,
`UI masterclass pass the whole app deeply.`, exactly;
Genesis then adds the run's `DEEP RUN` section.

## Resolve the scope

Inspect `git status --short` and the staged and unstaged diffs before editing.
A dirty worktree is allowed. Preserve the existing index and unrelated work; do
not stage, stash, commit, or discard other people's changes.

When the prompt has a `PASS RUN` section, the request is one of the pass's own
runs (the whole app, the changes since its last completed run judged against
the whole app, or a deep run), and its scope is the one that section states,
whatever the defaults below say. A deep run's prompt also has a `DEEP RUN`
section; follow it with "Deep run" below. This pass has no run over a base
commit a host chooses.

- **The whole app (default).** Every screen of the project's own source: every
  route, every generated screen and each of its variants, the shell and
  navigation, in every state, width, colour scheme and permission level. Never
  generated build output, vendored or copied third-party UI, or dependency
  directories.
- **A section.** A named area (a module, a route subtree, a set of screens):
  every screen in it, touched or not, and the shared parts those screens are
  built from.
- **The changes.** Your own changes for the current task, or explicit commits,
  established and resolved as for Deslop: every screen those changes create or
  touch, and the shared parts they use.

If the scope is ambiguous, ask which section or changes.

## The standard

The SELECTED STACK UI MASTERCLASS PASS GUIDANCE names the design system, where
its official guidelines live, their real values, the prefix of its numbered
checks, the parts of its app shell and the framework's own UI checks. Read
every document it names completely before writing the rubric.

Without Stack UI masterclass pass guidance, take the design system the project
already uses and that design system's own official guidelines, and the official
documentation of its UI framework, as the UI pass does; do not invent a design
system or values. Cite each value from its source. With no design system at
all, ask the person which to adopt, recommending the one the project's UI
framework is built for; this is a question the pass needs before it starts.

### The order of authority

1. The design system's official guidelines, with their real values: sizes,
   type roles, colour roles, the shape scale, state layers, the window or
   breakpoint classes and the navigation each one uses, touch target sizes and
   contrast ratios.
2. The UI framework's own design-system guidance: how the design system is
   built in this codebase.
3. The project's own UI rules only where they agree with 1 and 2. Check every
   project UI rule against the official guidance first; record each conflict
   and resolve it toward the official guidance.

### The rubric and the briefs

Write this down first as a rubric document: the order of authority, the
official values, numbered design-system checks (`DS-01`…, or the prefix the
Stack guidance names) and UX checks (`UX-01`…), what "zero findings" means,
and a table of project rules checked against the official guidance. Write an
expert-briefs document: the two expert personas and the output format.

### BE BRAVE

Do not treat any screen's current layout, structure, components, order or flow
as intended; nobody necessarily wanted it that way. The goal is an amazing UI
and UX, not a tidier copy of what is there. For every screen, first picture the
best screen the design system allows for this person's job, then judge the
current one against that. Whole-layout changes (different structure or
components, fewer steps, merging, splitting, moving or removing content) are
findings and fixes like any other. Keep only behaviour, permissions, data and
customer/user configuration. Put this rule in the rubric and both briefs.

## The experts and the tick

- Every screen gets TWO fresh expert agents per round: a design-system expert
  (the official guidelines first) and a UX expert (the app's real users: steps,
  decisions, words, defaults, feedback, errors, empty and first-use states,
  forgiving actions, keyboard and accessible names, touch, permission levels,
  consistency with the same job elsewhere).
- Experts change no files. Each gets: the rubric and briefs, the screen's
  routes and purpose, screenshots of every state at 390 / 768 / 1024 / 1280 px
  in light AND dark, the screen's source, and in later rounds every earlier
  round's findings plus a short "what changed" note.
- One finding per line:
  `<rubric id> · <screenshot> · <exact place> · what is wrong · the concrete fix (file)`,
  ending `FINDINGS: <count>`. Nothing is too small. Problems that belong to a
  shared part reviewed elsewhere, known framework limitations, agreed
  deferrals and problems in one item's own configuration go under their own
  uncounted headings.
- Experts must open EVERY screenshot, retry any that fails, and list any they
  still could not open (a round with unopened screenshots is incomplete). Give
  each expert few enough screens to see them all; split large or generated
  screens across several expert pairs.
- The experts judge visual quality as well as compliance. A screen that
  follows every rule but looks flat, lifeless or text-only is a finding: one
  neutral surface everywhere, no icons, no colour role carrying hierarchy,
  identity or state, no focal point, or plainer than a well-made app on the
  same design system. The Stack's UI guidance says how its design system
  carries these (Material 3, for example, with its container colour roles,
  icons and type roles). Put this rule in the rubric, as a check of its own,
  and in both briefs.
- A screen gets its tick only when BOTH fresh experts find ZERO problems. Fix
  every finding between rounds, then run a brand-new pair. Repeat until zero.

Where the host cannot start fresh agents, the pass cannot give its tick: say
so before the plan starts, as a question for the person.

## The checklist (one plan)

When the host keeps a plan of its own that the person sees, this pass's plan
is that plan, with no second copy; otherwise it is the file
`git rev-parse --git-path genesis/passes/ui-masterclass-pass.md` names,
outside the project's tracked files. Either way an interrupted run finds it
again, and a deep run's checklist is the same plan. Its working files always
stay in the folder `git rev-parse --git-path genesis/passes/ui-masterclass-pass`
names, never in the repository's tracked files: the rubric, the briefs, every
expert's output and the screenshots.

- **Ground rules and set-up:** write the rubric and briefs; build the full
  screen inventory (every route, every generated screen and its variants, the
  states, widths, colour schemes and permission levels each must be seen in);
  create realistic development data everywhere it is needed (through the app's
  own API, clearly marked, removed at the end).
- **Shared parts first,** because every screen is built from them: the app
  shell (its navigation for each window class, the top app bar, Up and close,
  page actions and overflow, and its transient messages, such as snackbars;
  the Stack guidance names the design system's own parts), any shared or
  generated screens (list/register, create, detail, edit), and the shared
  building blocks (loading, empty and error states, form fields, lists and
  tables, detail layouts, settings frames, dialogs).
- **Then every bespoke page,** grouped by section.
- **Then every variant** a shared or generated screen produces, checked with
  its own real content (problems in one variant's own configuration are fixed
  in that variant's own item).
- **Closing:** a consistency sweep across the whole app, the decision ledger
  presented, development data removed.

## Shared and generated screens

Where many screens come from shared parts (a screen generator, a schema-driven
engine, shared templates or components), most of the work belongs in those
shared parts, and they must be a masterclass whatever content they draw. Review
them with real data from many variants (split the variants into groups, each
with its own expert pair). Something fine for one variant but broken for
another is a finding. Fix the shared part once, for everyone: no special-case
branches for individual variants in shared code; anything genuinely different
per variant becomes a declaration in that variant's own configuration, read
generically; never a second way of doing a job. Fix in parallel streams that
each own their files (layout frame, form fields, lists, detail content…), then
merge them in one place, keeping every stream's intended behaviour and removing
any duplicate helpers or components the parallel work created.

## Theming and visual rules

The Stack guidance gives the design system's own values for each of these.

- Brand colours and type only through the theme tokens; no font-family,
  opacity-made colours or `!important` in app CSS.
- If the font stack has no real weight for a type role the design system uses,
  self-host a font that does (with its licence) and put it first.
- Every colour role defined for light and dark, including the inverse roles
  for snackbars and tooltips; status and risk colours from the design system's
  container roles, or their equivalent, that work in dark mode; contrast
  checked by a test.
- One icon per meaning across the app (test-enforced); the active navigation
  destination marked as the design system says.
- Margins, breakpoints, the spacing rhythm and shapes from the design system's
  own scales only.
- Lists and tables never scroll sideways: fitted tables that fold low-priority
  columns, lists on narrow containers.

## How it is executed

- **Screenshots:** a capture routine in a real browser that loads each screen
  once per colour scheme, checks the theme matches, checks the page has content
  (retry; never accept a blank shot), and takes full-page shots at
  390/768/1024/1280. If there is one browser, captures queue one after another
  and nothing else uses it meanwhile. Take each screen's pictures when its
  review starts, not all up front. Use the host's managed browser where it has
  one, and close every browser you start.
- **Discrete steps:** work in steps that each finish one screen or a small
  group of screens (expert rounds, fixes, focused checks), then commit. The app
  may be half-converted between steps but never broken, so the person can say
  "finish your current step and have a break" at any time and nothing is left
  hanging.
- **Parallel:** parallelise as much as possible: many screen-sized steps at
  once, each in its own git worktree sharing the installed dependencies (never
  reinstall per worktree; remove the worktree when its work lands). Each step
  lands and is committed on its own as soon as it is done. Never shrink steps
  to tiny nibbles.
- **Proof per step:** lint on the changed files, the framework's own UI/design
  checks, and the focused unit, component and database tests for what changed;
  every fix proven by a test that fails without it; never weaken or skip a
  test. Browser end-to-end tests that change are listed for one whole run at
  the very end. No separate whole-app smoke checks and no whole-suite runs
  until the end (ask once, as `PASS REPORT` says).
- **Failing tests:** a failing test found along the way is a defect: explain
  it and fix it (in the product, or in the test when an approved change made
  it out of date), even if it predates this work.
- **Other streams:** after every commit, tell any other active work streams so
  they can update; when they commit, update before building on their work.
- **Helpers:** Use the strongest model for every helper, the experts included;
  don't limit quota.
- **Questions:** asking for this pass is the person saying to pick the
  recommendation, as `PASS REPORT` allows, so ask no questions unless
  absolutely necessary: take the recommended option, record every choice with
  its time and reason in a decision ledger kept with the plan, and present the
  ledger at the end. Flag anything that changes behaviour (for example a new
  notification) clearly in the ledger. The whole-suite question stays the
  person's.
- **Progress:** keep the plan's progress notes current (done, running, each
  commit, each decision), so the work can continue after any interruption.
- **These rules last:** so they survive an interruption and reach every
  helper, put these working rules in long-term memory, where the host keeps
  one, and in the project's agent instructions file (such as `AGENTS.md`), as
  one short section that names this pass, this skill and where its plan is
  kept and says the rules hold while the pass runs. The closing step removes
  them.

The sanity checks guide
(`.agents/skills/genesis-project/references/sanity-checks.md`) sections
"Screens in use" and "The wait a person sees" describe what good looks like;
read them before writing the rubric.

## Boundaries

- **The look and the path change, the product doesn't.** Keep behaviour,
  permissions, data and customer/user configuration; a missing feature or a
  product rule that makes a job long is a question for the person, with a
  recommended answer, recorded in the ledger. Never remove a permission check,
  a validation or the confirmation of an irreversible action to save a step.
- **Fix at the owner.** When the framework or the design system's own
  components block an exact result, report the exact framework change under
  "Outside this scope" instead of compensating with app CSS, `!important`, or
  a copied framework file.
- **Quote the rule.** Before saying a choice was kept or made because a rule
  requires it, quote the rule and say where it lives; a rule you cannot quote
  is no reason.
- You may edit UI source, styles, messages and tests in scope; every behavior
  assertion stays, and an assertion of old markup, wording or an old step
  changes with it. Do not edit `.genesis/`, Git metadata, dependency
  directories, generated build output, retained migration history, or external
  resources. When a screen's observable steps change, keep the Blueprint, the
  Program and the project's usage documentation in step.

Commit the pass's own work as it goes, one step at a time, staging only its
changes. Never amend or rewrite selected commits. Summarize the resolved scope,
the rubric and briefs, the screen inventory with each screen's tick (the round
it reached zero and both experts' outputs), what changed and why, the tests and
screenshots actually taken and run (with their paths), every commit, the
decision ledger, files changed, and what lies outside this scope, with what it
needs and who must act. End the report with one line: how many test runs the
pass made, their total time and its longest single run.

When the prompt ends with a `PASS RECORD` step, take it once the pass has
finished: the Genesis `passes done ui-masterclass-pass` operation records it in `genesis/passes-added.json`,
a change committed as the run's last commit. Genesis adds that step only to the
pass's own runs, whose requests it writes itself, so a UI masterclass pass of a
section, commits or your own changes is never recorded as the pass; neither is
a pass that stopped early, was abandoned or still has failing checks. Take it
only after the whole-suite run, asked for once at the end, passed with the
person's OK, or after the person explicitly accepted finishing without it, as
`PASS REPORT` says; until the end, run focused checks only. Work as the
engineering approach's "Your own test loop" says: fix in groups, run the narrow
files that cover each group once, then lint and the tests covering the pass's
changes in one run, and leave the full run to the pass's end.

## Deep run

When the prompt has a `DEEP RUN` section, follow it: it says how the checklist,
evidence, chunks, commits and report work for every pass. Its checklist is this
pass's plan. This pass adds to the checklist:

- every screen in the inventory, each in every state, width, colour scheme and
  permission level it must be seen in, ticked only with the round in which both
  fresh experts found zero, their two outputs kept;
- every shared part and every variant of a shared or generated screen, ticked
  the same way;
- the cross-subsystem item: the consistency sweep, the same job done the same
  way and the same thing named the same everywhere, across every section.
