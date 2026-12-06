import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ref } from "vue";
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

  it("is what the empty Preview's pulse follows, through the output surface", () => {
    const surface = readFileSync(new URL("../../src/composables/useVibe64OutputControlsSurface.js", import.meta.url), "utf8");
    expect(surface).toContain("previewPulseActive: presentation.previewPulseActive,");
    const status = readFileSync(new URL("../../src/components/studio/Vibe64PreviewStatus.vue", import.meta.url), "utf8");
    expect(status).toContain("'vibe64-launch-controls__preview-pulse--active': previewPulseActive");
  });
});
