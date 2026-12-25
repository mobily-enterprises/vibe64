# Problem reports

When something goes wrong, a person gathers what the editor saw around it into
one report, reads it whole, and downloads, copies or (with a host that delivers
reports) sends it, because a bug report should carry what happened without
carrying anyone's secrets. A session's AI raises a problem it can't fix itself
the same way, instead of waiting or guessing, and the host may ask the person a
question about a problem on a card in the session's chat.

## Sources

- Main: `packages/vibe64-terminals/src/server/problemReport/problemReportService.js`
- `packages/vibe64-core/src/shared/problemReport.js`
- `packages/vibe64-terminals/src/server/problemReport/problemReportSession.js`
- `packages/vibe64-terminals/src/server/problemReport/problemReportHost.js`
- `packages/vibe64-terminals/src/server/problemReport/problemReportActions.js`
- `packages/vibe64-terminals/src/server/problemReport/registerProblemReportRoutes.js`
- `packages/vibe64-terminals/src/server/problemReport/ProblemReportFeature.js`
- `packages/vibe64-terminals/src/server/problemReport/agentRaiseProblemCommand.js`
- `packages/vibe64-terminals/src/server/agentHelperCommand.js`
- `packages/vibe64-terminals/src/server/problemReport/problemConsentsService.js`
- `packages/vibe64-terminals/src/shared/problemConsents.js`
- `packages/vibe64-terminals/src/server/assistantRoutingTimeline.js`
- `src/composables/useProblemReport.js`
- `src/lib/problemReportClientErrors.js`
- `src/lib/problemReportRequests.js`
- `src/lib/problemReportPresentation.js`
- `src/components/studio/Vibe64ProblemReportHost.vue`
- `src/components/studio/vibe64-session/Vibe64ProblemConsents.vue`
- `src/components/StudioAppShellLayout.vue`
- `tests/server/problemReportCollect.unit.test.js`
- `tests/server/problemReportMasking.unit.test.js`
- `tests/server/assistantRoutingTimeline.unit.test.js`
- `tests/server/problemRaise.unit.test.js`
- `tests/server/problemConsents.unit.test.js`
- `tests/server/agentHelperCommand.unit.test.js`
- `tests/client/problemReport.vitest.js`
- `tests/client/problemConsents.vitest.js`
- `tests/e2e/problem-consents.spec.ts`
- `docs/colleague-usage/report-a-problem.md`
- `docs/colleague-usage/raised-problems.md`

## Public contract

The app's shell (`StudioAppShellLayout`) makes the page's Report a problem once
(`provideProblemReport`) and holds its dialog; it records the errors the page
sees from its mount (window errors, unhandled rejections, and the shell error
runtime's reported errors and warnings), the newest 50. Inside the shell the
Account menu opens it on every page, and a failed routed request and a red turn
interruption open it with the chat ticked in (a planned stop's green line, which
the work carried on through, offers none); a view that shows a session names
it while shown (`useProblemReportPlace`), the newest such view being the place
a report describes. Outside the shell nothing opens it.

`POST /api/app/:slug/vibe64/problem-report` (a project's page) and
`POST /api/studio/problem-report` (elsewhere) collect a report for the signed-in
person: `vibe64.problem-report.v1` with the place, the six hours before, the
session's turns described but never quoted, its timeline, plan, routed request
state and Preview, the editor's crashes without their messages, versions and
the AI engine, the page's errors, the host's sections, and the main chat's
newest messages only when included. Every string is masked (the project's
Development Env secrets, the host's exact secrets, and key, token, password and
cookie shapes become `[hidden]`; an assignment is hidden by the same rule the
server's log uses, a name ending in `_PWD` included, `SECRET_ASSIGNMENT_PATTERN`
in `vibe64-core/src/shared/secretFieldNames.js`) and the bundle is bounded. It is kept as that
person's draft for 30 minutes; `POST /api/studio/problem-report/send` with
`{ draftId, note, consents }` masks the note and hands exactly that draft, with
only the consents the host declared, to the host's `deliver` as `raisedBy:
"person"`, titled by the note's first line; it answers `{ reference, message,
link }`, the link only when it is https, and the dialog's Sent shows it. None is
an assistant tool.

The session's AI runs `vibe64-helper raise-problem "<title>" "<details>"`
(details `-` reads up to 64 KiB of stdin) over the session control socket
(`/agent-session-command/raise-problem`, `{ title, details }`, refusing a field
it doesn't read). It acts for the person whose request the AI works on, in the
session's bound project, and refuses with 409 without one. The title holds at
most 300 characters and the details 3,600; both are masked. The report is
gathered as for the session's page, without its chat, with a note saying the
session's AI raised it for whom, and goes to `deliver` as `raisedBy: "agent"`
with no consents. The AI is told the reference, link and message, to tell the
person, and never of replies. Without a host that delivers, nothing is sent and
the AI is told to tell the person what is wrong and what it needs. A shared
server's restart or stop (`vibe64-helper services … --reason`) raises one the
same way first (`genesis/program/sessions/workspaces.md`).

A host's answer may carry `consent: { id, question }`, a question about the
problem. For a problem delivered from a session (the AI's, or a person's report
sent from the session's page) it becomes a card on that session: its metadata
`problem_consents`, one JSON document `vibe64.problem-consents.v1` of
`{ id, question, reference, link, askedAt }` (an id of at most 64 characters,
one line of at most 300, the answer's reference and its https `link` or "", the
newest five kept), changed one at a time per session and published as
`problem-consents-changed` with a list refresh. The host writes the whole
question, naming who reads; public names no host. The chat shows each above the
message box, its reference linked to the host's page where there is one, until
the signed-in person answers:
`POST /api/app/:slug/vibe64/sessions/:sessionId/problem-consents/:consentId/allow`
calls the host's `answerConsent({ consentId, allow: true, actor })` and shows
its `message`, a refusal keeping the card, and `…/dismiss` puts it away without
telling the host. Neither is an assistant tool. A host without `answerConsent`
asks nothing; a report sent outside a session shows no card.

A host provides `vibe64.problem-reports.host` (`contribute`, `delivery`,
`deliver`, and optional `answerConsent`); without one, Send is absent, a send is
refused 409 `vibe64_problem_report_no_delivery`, and a raise sends nothing.
Public names no host.

Sessions written before Need help was retired may still hold its `need_help`
metadata key. Nothing reads or writes it; a later release's numbered state
upgrade removes it. Their wrapper folders may also hold the old
`vibe64-need-help`, which posts to a session command route that is gone, and
their AI may still run `vibe64-helper need-help`: each preparation of the
session's commands writes a stub over that wrapper (`agentHelperCommand.js`'s
`RETIRED_NEED_HELP`), which `vibe64-helper need-help` reaches although no help
lists it, saying "Need help was replaced: run `vibe64-helper raise-problem
"<title>" "<details>"`" and exiting 1. The same later release removes the stub.

A session's timeline records each routed request delivery that failed and each
automatic next step refused (`routing` events with the error's code), observed
around the routing's delivery without changing what it decides.
