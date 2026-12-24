import { ref } from "vue";
import { vi } from "vitest";

// The output controls' own read state, as the preview surface takes it from the output owner (an existing owner's
// refs, not an alternate bridge): every flag false, one web target "app" running and ready, the actions a surface
// calls as spies. A test gives the launch actions its preview address is read from.
export function outputsFixture({ launchActions }) {
  const outputs = Object.fromEntries([
    "launchButtonsDisabled", "loading", "loadError", "operationBusy", "launchError", "launchStarting", "launchWaiting",
    "outputTargetsLoaded", "terminalDisplayed", "terminalDockVisible", "terminalExpanded", "terminalCanRestart",
    "terminalCanRetry", "terminalCanStart", "terminalError", "terminalStatus", "terminalTitle", "terminalSubtitle",
    "terminalCommandPreview", "terminalIndicatorLabel", "terminalIndicatorState", "terminalVisible", "terminalIsRunning",
    "terminalPreviewRequiresProxy", "terminalWindowVisible", "terminalWindowStorageKey", "previewCanRestart", "previewCanShowLog",
    "previewCanStart", "previewStoppedIntent", "previewMessage", "previewIdentity", "outputExecution", "outputResults", "outputRuns",
    "visible", "launchStatusAttempt"
  ].map(name => [name, ref(false)]));
  const target = { id: "app", presentation: { kind: "web" } };
  Object.assign(outputs, { activeOutputTarget: ref(target), activeOutputTargetId: ref("app"), outputTargets: ref([target]),
    previewState: ref("ready"), previewTestNotice: ref(null), resourceAdmissionId: ref(""), testApproval: ref(null),
    run: vi.fn(async () => ({ ok: true })), terminal: { metadata: ref({ outputTargetId: "app" }) }, terminalSessionId: ref("terminal-a"),
    launchActions: ref(launchActions), requestPreviewIdentityGrant: vi.fn(), publishPreviewState: vi.fn(),
    publishPreviewDiagnostic: vi.fn(async () => true), refresh: vi.fn(async () => {}), restartTerminal: vi.fn(async () => ({ ok: true })) });
  return outputs;
}

// What the empty Preview's status takes from the output owner's refs where the presentation gives it nothing.
const PREVIEW_STATUS_OUTPUT_NAMES = ["acceptResourceRetry", "embeddedManualStartButtonDisabled", "embeddedManualStartButtonVisible",
  "forceStartEmbeddedPreview", "loading", "operationBusy", "previewCanShowLog", "previewState", "previewSuspended",
  "previewUrl", "recheckResourceAdmission", "recoverEmbeddedPreview", "resourceAdmissionId", "resumePreview",
  "retryLaunchStatus", "retryPreviewWorkspaceSetup", "showLaunchLog"];

// The surface the Preview status renders from: the presentation's state, then each name it lacks from the outputs.
export function previewStatusSurface(presentation, outputs) {
  const surface = { ...presentation };
  for (const name of PREVIEW_STATUS_OUTPUT_NAMES) {
    if (!(name in surface)) surface[name] = outputs[name];
  }
  return surface;
}

// A Storage that keeps its values in memory, with each method a spy.
export function fakeStorage() {
  const values = new Map();
  return {
    getItem: vi.fn((key) => values.has(key) ? values.get(key) : null),
    removeItem: vi.fn((key) => {
      values.delete(key);
    }),
    setItem: vi.fn((key, value) => {
      values.set(key, String(value));
    })
  };
}
