import { describe, expect, it } from "vitest";
import { createSSRApp, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import Vibe64PreviewStatus from "../../src/components/studio/Vibe64PreviewStatus.vue";
import { useVibe64PreviewPresentation } from "../../src/composables/useVibe64PreviewPresentation.js";

// Each part's refs, created on first read: false, or an empty list for the
// output targets.
function refParts(values = {}) {
  const refs = {};
  return new Proxy(refs, {
    get(target, name) {
      if (!(name in target)) target[name] = ref(name in values ? values[name] : name === "outputTargets" ? [] : false);
      return target[name];
    }
  });
}

function presentation(outputValues = {}) {
  const outputs = refParts(outputValues);
  const parts = {
    address: refParts(),
    frame: refParts(),
    identity: refParts(),
    outputs,
    props: { embeddedPreview: true, session: null },
    recovery: refParts(),
    targets: refParts()
  };
  return { outputs, state: useVibe64PreviewPresentation(parts) };
}

describe("empty Preview pulse", () => {
  it("pulses while a start, launch wait or load is in progress", () => {
    for (const key of ["launchStarting", "launchWaiting", "loading"]) {
      const { outputs, state } = presentation();
      expect(state.previewPulseActive.value).toBe(false);
      outputs[key].value = true;
      expect(state.previewPulseActive.value, key).toBe(true);
    }
    const { outputs, state } = presentation();
    outputs.previewState.value = "starting";
    expect(state.previewPulseActive.value).toBe(true);
  });

  it("stays still when only a running program keeps the Preview busy", () => {
    const { state } = presentation({ terminalIsRunning: true });
    expect(state.previewActivityVisible.value).toBe(true);
    expect(state.previewPulseActive.value).toBe(false);
  });

  it("is what the empty Preview's pulse follows", async () => {
    // The empty Preview as the output surface gives it: the presentation's state over the outputs' own refs (the surface
    // passing it on is vibe64OutputControlsSurface.vitest.js's).
    async function renderEmptyPreview(outputValues) {
      const { outputs, state } = presentation(outputValues);
      const surface = { ...state };
      for (const name of ["acceptResourceRetry", "embeddedManualStartButtonDisabled", "embeddedManualStartButtonVisible",
        "forceStartEmbeddedPreview", "loading", "operationBusy", "previewCanShowLog", "previewState", "previewSuspended",
        "previewUrl", "recheckResourceAdmission", "recoverEmbeddedPreview", "resourceAdmissionId", "resumePreview",
        "retryLaunchStatus", "retryPreviewWorkspaceSetup", "showLaunchLog"]) {
        if (!(name in surface)) surface[name] = outputs[name];
      }
      const app = createSSRApp({ render: () => h(Vibe64PreviewStatus, { surface }) });
      app.use(createVuetify({ ssr: true }));
      return renderToString(app);
    }
    const pulse = /class="(?:[^"]*\s)?vibe64-launch-controls__preview-pulse[\s"]/u;
    const starting = await renderEmptyPreview({ launchStarting: true });
    expect(starting).toMatch(pulse);
    expect(starting).toContain("vibe64-launch-controls__preview-pulse--active");
    const still = await renderEmptyPreview({ terminalIsRunning: true });
    expect(still).toMatch(pulse);
    expect(still).not.toContain("vibe64-launch-controls__preview-pulse--active");
  });
});
