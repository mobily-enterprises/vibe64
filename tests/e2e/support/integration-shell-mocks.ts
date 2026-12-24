import type { Page } from "@playwright/test";
import { directChatSessionId } from "./base-shell-data";
import { fulfillJson, routeApiEndpoint } from "./base-shell/http";
import { SHELL_READS } from "./shell-reads";

const owner = "integration-test-owner";

/**
 * The reads every open session's page makes, answered as a ready direct-chat session with nothing running, for the one
 * `viewer`: its settings, current session, assistant access, work, updates, renewal, stars, passes, AI tasks, approvals,
 * usage recording and AI accounts. The one list that the integration mocks and the session specs (plan-waiting,
 * session-idle-quiet) answer from, so a read the page adds is answered once. The work plan is not in it: a spec that
 * has one answers it itself. Paths are under /api, as `routeApiEndpoint` takes them.
 */
function sessionReads(viewer: string) {
  const session = `/vibe64/sessions/${directChatSessionId}`;
  return [
    ["/vibe64/settings", { ok: true, promptHints: { enabled: false } }],
    ["/vibe64/sessions/current", { ok: true, sessionId: directChatSessionId }],
    [`${session}/agent-session`, { ok: true }],
    [`${session}/assistant-access`, { ok: true, available: true, canUse: true, ownerOnly: false }],
    [`${session}/work`, { ok: true, unsaved: false, operation: null, updateOperation: null }],
    [`${session}/updates/check`, { ok: true, updateAvailable: false, status: "up-to-date" }],
    [`${session}/renewal`, { ok: true, renewal: null, viewerScope: viewer }],
    [`${session}/source-editor/stars`, { ok: true, files: [] }],
    ["/vibe64/pages/stars", { ok: true, pages: [] }],
    [`${session}/passes`, { ok: true, sessionId: directChatSessionId, unavailable: null, passes: [], recommendation: "" }],
    [`${session}/ai-tasks`, { ok: true, tasks: [], viewerId: viewer }],
    [`${session}/main-chat-approvals`, { ok: true, sessionId: directChatSessionId, owner: true, practice: false,
      viewer: { id: viewer, username: viewer, displayName: viewer }, ownerName: viewer, entries: [] }],
    [`/vibe64/usage-recordings/sessions/${directChatSessionId}/current`, { recording: null, serverTime: new Date().toISOString() }],
    ["/vibe64/accounts/codex-providers", { ok: true, providers: [] }],
    ["/vibe64/accounts/ai-connections", { ok: true, connections: [] }]
  ] as const;
}

/**
 * `sessionReads` and the two more a session page makes when it is the page under test and not a panel inside it: its
 * onboarding (ready) and its outputs (no target, nothing running). Unanswered, they reached the test server, which serves
 * another project and answered 404, so the page retried and showed error snackbars.
 */
function readySessionReads(viewer: string) {
  const session = `/vibe64/sessions/${directChatSessionId}`;
  const idlePreview = { available: false, disabledReason: "Run an output target first.", href: "", kind: "url" };
  return [
    ...sessionReads(viewer),
    ["/vibe64/onboarding", { ok: true, available: true, inspection: { state: "ready", diagnostics: [] }, templates: [],
      environmentSetup: { missingKeys: [], warning: "" } }],
    [`${session}/outputs`, { ok: true, activeTerminal: null, outputRuns: [], outputTargets: [],
      preview: { state: "idle", canStart: false, canRestart: false, canShowLog: false },
      openTarget: { ...idlePreview, label: "Open browser", previewHref: "" },
      previewTarget: { ...idlePreview, label: "Preview", targetHref: "" } }]
  ] as const;
}

/**
 * Answers every read the studio shell makes around a strict integration-panel page, as a ready direct-chat session
 * with nothing else configured: no Learning, Colleague, AI accounts, AI tasks, approvals, work plan, passes or usage
 * recording, and the every-page shell reads (SHELL_READS). A spec's catch-all route still reports any other request as
 * unexpected.
 */
async function mockIntegrationShellReads(page: Page) {
  const session = `/vibe64/sessions/${directChatSessionId}`;
  for (const [endpoint, payload] of [
    ...sessionReads(owner),
    [`${session}/presence`, { ok: true }],
    [`${session}/message-suggestions`, { ok: true, suggestions: [], canManage: true }],
    [`${session}/work-plan`, { ok: true, sessionId: directChatSessionId, available: false, current: null, history: [] }],
    ["/vibe64/training/learning-mode", { ok: true, available: true, learningMode: null }],
    ["/vibe64/training/courses", { ok: true, courses: [] }],
    ["/vibe64/training/learning", { ok: true, available: false }],
    ["/vibe64/colleague", { ok: false, error: "Colleague is not part of this scenario." }],
    ...SHELL_READS
  ] as const) {
    await routeApiEndpoint(page, endpoint, (route) => fulfillJson(route, payload));
  }
}

export { mockIntegrationShellReads, readySessionReads, sessionReads };
