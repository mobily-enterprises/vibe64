# Usage recording

People record which of their project's own functions run while they use
Preview or run one declared terminal Output target, counted per request or run,
so Architecture's Usage view can show what each one actually executed. A
recording indicator in the project header (on a phone, a strip below it)
follows it on every pane.

## Sources

- Main: `packages/vibe64-usage-recording/src/server/service.js`
- `packages/vibe64-usage-recording/src/server/recordingResults.js`
- `packages/vibe64-usage-recording/src/server/recordingRecords.js`
- `packages/vibe64-usage-recording/src/server/recordingTargets.js`
- `packages/vibe64-usage-recording/src/server/recordingError.js`
- `packages/vibe64-usage-recording/src/server/types.js`
- `packages/vibe64-usage-recording/src/server/Vibe64UsageRecordingFeature.js`
- `packages/vibe64-usage-recording/src/server/usageRecordingRuntime.js`
- `packages/vibe64-usage-recording/src/server/sourceIdentity.js`
- `packages/vibe64-usage-recording/src/server/usageRecordingActions.js`
- `packages/vibe64-usage-recording/src/server/registerRoutes.js`
- `packages/vibe64-usage-recording/src/server/traceStore.js`
- `packages/vibe64-usage-recording/src/server/activeRecordings.js`
- `packages/vibe64-usage-recording/src/server/admission.js`
- `packages/vibe64-usage-recording/src/server/recordingFiles.js`
- `packages/vibe64-usage-recording/src/server/tracers/index.js`
- `packages/vibe64-usage-recording/src/server/tracers/nodejs.js`
- `packages/vibe64-usage-recording/src/server/tracers/python.js`
- `packages/vibe64-usage-recording/src/server/tracers/php.js`
- `packages/vibe64-usage-recording/runtime/node/preload.mjs`
- `packages/vibe64-usage-recording/runtime/node/instrument.mjs`
- `packages/vibe64-usage-recording/runtime/python/vibe64_usage/tracer.py`
- `packages/vibe64-usage-recording/runtime/php/ext/vibe64_usage.c`
- `packages/vibe64-usage-recording/runtime/php/ext/vibe64_path.h`
- `packages/vibe64-usage-recording/runtime/node/scope.mjs`
- `packages/vibe64-usage-recording/runtime/php/build.mjs`
- `packages/vibe64-usage-recording/src/shared/contract.js`
- `packages/vibe64-usage-recording/src/client/useVibe64UsageRecording.js`
- `packages/vibe64-usage-recording/src/client/Vibe64UsageRecordingIndicator.vue`
- `packages/vibe64-usage-recording/src/client/Vibe64UsageRecordDialog.vue`
- `packages/vibe64-usage-recording/src/client/Vibe64UsageRecordingSummary.vue`
- `packages/vibe64-usage-recording/src/client/usageRecordingText.js`
- `packages/vibe64-terminals/src/server/outputTargetTerminal.js`
- `packages/vibe64-terminals/src/server/outputTargetLaunchStart.js`
- `packages/vibe64-terminals/src/server/outputTargetLaunchStatus.js`
- `packages/vibe64-terminals/src/server/outputTargetTerminalSessions.js`
- `packages/vibe64-terminals/src/server/launchPreviewStatus.js`
- `packages/vibe64-terminals/src/server/launchPreviewReadiness.js`
- `packages/vibe64-terminals/src/server/launchPreviewProxy.js`
- `packages/vibe64-terminals/src/server/launchPreviewForwarding.js`
- `packages/vibe64-terminals/src/server/launchPreviewHeaders.js`
- `packages/vibe64-execution/src/host/commandEnvironment.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue`
- `tests/server/vibe64UsageRecordingService.unit.test.js`
- `tests/server/vibe64UsageTraceStore.unit.test.js`
- `tests/server/vibe64UsageRecordingPreviewProxy.unit.test.js`
- `tests/server/vibe64UsageNodeTracer.unit.test.js`
- `tests/server/vibe64UsagePythonTracer.unit.test.js`
- `tests/server/vibe64UsagePhpTracer.unit.test.js`
- `tests/e2e/usage-recording.spec.ts`

## Public contract

The `vibe64.usage-recording.*` actions sit under one session's
`/usage-recordings` routes: list the recordable Output targets, start, read the
current recording, list recent ones, stop, dismiss, delete, page a recording's
requests (oldest or newest first, with the matching total, or one by its id,
and each listed interaction with how many requests it tagged), one request's
functions and one interaction's functions, and record a Preview interaction (a
click, Enter or submit, with an optional component file). Editor clients send
interactions from the Preview page bridge while the recording runs. Each
interaction number is accepted once: a repeat is refused with the next free
number, and a recording names its highest accepted number so a page opened
later continues after it. A recording accepts at most 500 interactions
(`USAGE_RECORDING_LIMITS.interactions`); a later one is refused with
`vibe64_usage_recording_interaction_limit`, and its requests are still
recorded, without it. The Preview proxy logs at most 20,000 requests per
recording (`proxyRequestLines`); later ones mark the request log full. Results
name project files, functions, positions and counts, never values.

## Recording lifecycle

Starting checks the session, that no recording runs in it, the target and its
parameters, then the host's admission decision, before anything is written.
The recording's directory sits in the session's `usage-recordings` folder,
outside the source. While a recording is registered in the server process,
every launch of its target carries the declared runtimes' tracers, and the
Preview proxy numbers each request, sends that id to the application and logs
the request without its query, with long ids and tokens in its path redacted;
script, style, image and font loads are only counted, and a full request log is
reported on the recording. The target restarts to load the recorder. The
recording keeps the Machine City's `architecture.sourceHash`, the scan it ran
against, read by streaming the City.

Node.js loads a preload that instruments project files as they load, Python
loads a `sitecustomize` recorder through `PYTHONPATH`, and PHP loads a small
observer module, built per PHP version, through `PHP_INI_SCAN_DIR`; each
tracer's variables are prepended to the target's own. With no
`PHP_INI_SCAN_DIR` of the target's, PHP's folder is followed by the one the
launch's PHP gives itself while the variable is unset: a Nix
`php.withExtensions` wrapper's, so its extensions keep loading. The launch
hands the execution gateway `usageRecordingEnvironment`, which the gateway
calls with the environment it resolved for the launch, and each PTY terminal's,
so the PHP tracer's `unsetEnvironment` finds `php` on the PATH the target runs
with (its runtime pack's first), never one the project's Env names. It runs
nothing: it reads the folder from the wrapper itself, a regular file of at most
1 MiB, in exactly the two forms Nix's wrapper makers write,
`setenv("PHP_INI_SCAN_DIR", "<folder>", 0)` and the whole line
`export PHP_INI_SCAN_DIR=${PHP_INI_SCAN_DIR-'<folder>'}`, and passes on only an
absolute folder that exists. Any other PHP gets nothing after the trailing
separator, so it keeps its compiled-in folder. Tracers count project
function entries per request, run or background scope and write them to files.
A request the application served directly is labelled with its method and path
by the proxy's rule: no query, and each long id or token segment written as
`[redacted]` before the path is cut, so no part of one reaches a file; reads
apply the rule again. The service reads those files incrementally and
announces changes to the session's viewers. Stop always succeeds and is safe to
repeat: it tells tracers to stop through `control.json`, waits for the log
lines queued before it (lines that queue while a write runs are appended
together, in order, one append per log), then writes an index of the results.
It never fails, whoever starts it (a person, a limit, an exiting target, a
closing session): a `control.json` or record it cannot replace, which the
recorded application can cause since it writes in the recording's folder, is
logged and the recording still ends.
A recording's state changes one at a time, in order, and `recording.json`
changes before the state anyone reads, so a recording reads as stopped only
once its files are final (`changeState` in `recordingRecords.js`). No reader
sees a partial file: JSON files are replaced by rename, a log's unfinished last
line is skipped or kept for the next read, and the writer's temporary files are
never read. Recordings also stop at their time, request and size limits,
when a terminal target exits, when the session closes, and after a read error.
A recording left running by an earlier server process ends as an error.
Deleting a recording that still runs stops it and waits until that stop has
written its last files before removing its folder, so no late write lands in a
folder that is gone or brings it back.

## Results

Each request, local request, terminal run and background scope that ran
project code becomes a row with its function and file counts. Background rows
hold a process's start-up and any requests a tracer cannot separate. The
launch readiness check of a recorded launch carries the reserved id `r_000000`
and becomes its own readiness row. Neither kind counts as a request or towards
plumbing. A row's
functions carry their source position, count, and whether they are plumbing:
code that ran in most recorded requests. An interaction's functions are those of
every row the proxy tagged with it, taken from the index or the live logs as
the request list takes them: each function once, its counts added up, plumbing
when it is plumbing in any of them, cut once at 1,500. The answer lists those
requests and names the interaction; an id the recording did not record is not
found. A file's top-level code is its
function named `""` at 1:1, counted each time the file is loaded; in PHP
that is each include. Malformed trace lines, files over their limits and
unknown positions are skipped and counted, never trusted.

## Indicator

The selected session's indicator is teleported into the project header, wide
or compact by the width the header gives it. On a phone the page teleports it
instead into a full-width strip below the header, which keeps the header's
room for the pane controls; the strip shows the wide text, and tapping it
opens the results (or a failure's reason) without a menu. It shows starting,
recording time and count, stopping, ready and failed, offers Stop, Open
results and dismiss, and announces only state changes. Open results selects
the Architecture tool and asks its Usage view to show the recording.

The Usage view puts the recording summary under its Recording selector: how
the recording ended in plain words (the same words as the indicator's menu)
and Delete, which asks for confirmation before the delete action. The Record
dialog explains an empty target list and offers Preview instead of Start.

## Security and retention

Only people with control of the session start, stop, dismiss or delete
recordings; readers can view them. Assistant tools cannot use these actions.
Recordings never contain headers, cookies, bodies, query strings, arguments or
values. Tracers open no port or socket. The Node.js preload is accepted only
from this package's runtime directory, by real path. A session keeps its 10
newest recordings within 64 MiB and 7 days; archives exclude them. A start
applies that limit before its recording is registered, so a start that fails
leaves nothing running, and an old recording that cannot be removed is logged
and left for the next try, failing neither a start nor a read. One server
process records for every project: a session sees and changes only the
recordings in its own usage recordings folder, even when another project has a
session of the same id.
