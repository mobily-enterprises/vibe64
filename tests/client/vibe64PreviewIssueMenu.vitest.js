// The Preview problem menu: it appears only when the Preview has a problem, says which, and offers the recovery the
// Preview allows: the log, a restart for an embedded preview, or the retry icon when there is no restart.
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
// Vuetify's components are imported by name from their own modules: each is replaced with a plain stand-in.
vi.mock("vuetify/components/VBtn", async () => ({ VBtn: (await import("./helpers/plainVuetifyStubs.js")).stubs.VBtn }));
vi.mock("vuetify/components/VCard", async () => {
  const { stubs } = await import("./helpers/plainVuetifyStubs.js");
  return { VCard: stubs.VCard, VCardActions: stubs.VCardActions, VCardText: stubs.VCardText };
});
vi.mock("vuetify/components/VIcon", async () => ({ VIcon: (await import("./helpers/plainVuetifyStubs.js")).stubs.VIcon }));
vi.mock("vuetify/components/VMenu", async () => ({ VMenu: (await import("./helpers/plainVuetifyStubs.js")).stubs.VMenu }));

import PreviewIssueMenu from "../../src/components/studio/Vibe64PreviewIssueMenu.vue";
import { renderToHtml } from "./helpers/plainVuetifyStubs.js";

function render({
  visible = true,
  canShowLog = false,
  canRestart = false,
  embedded = null,
  canRetry = false,
  busy = false
} = {}) {
  const surface = {
    embeddedStartTarget: ref(embedded),
    operationBusy: ref(busy),
    previewCanRestart: ref(canRestart),
    previewCanShowLog: ref(canShowLog),
    previewIssue: ref({ title: "Preview stopped", message: "The server exited with code 1." }),
    previewIssueVisible: ref(visible),
    recoverEmbeddedPreview: vi.fn(),
    retryTerminal: vi.fn(),
    showLaunchLog: vi.fn(),
    terminalCanRetry: ref(canRetry)
  };
  return renderToHtml(PreviewIssueMenu, { surface });
}

const EMBEDDED = { id: "app" };

describe("the Preview problem menu", () => {
  it("is not there while the Preview has no problem", async () => {
    const html = await render({ visible: false, canShowLog: true, canRestart: true, embedded: EMBEDDED, canRetry: true });
    expect(html).not.toContain("Preview stopped");
    expect(html).not.toContain("<button");
  });

  it("says what the problem is", async () => {
    const html = await render();
    expect(html).toMatch(/<strong[^>]*>Preview stopped<\/strong>/u);
    expect(html).toContain("The server exited with code 1.");
  });

  it("offers Show log only when the log can be shown", async () => {
    expect(await render({ canShowLog: true })).toContain("Show log");
    expect(await render({ canShowLog: false })).not.toContain("Show log");
  });

  it("offers Restart preview for an embedded preview that can restart, and no retry icon beside it", async () => {
    const html = await render({ canRestart: true, embedded: EMBEDDED, canRetry: true });
    expect(html).toContain("Restart preview");
    expect(html).not.toContain("Retry preview");
  });

  it("offers the retry icon when the run can be retried and Restart is not offered", async () => {
    for (const options of [{ canRestart: false, embedded: EMBEDDED }, { canRestart: true, embedded: null }, {}]) {
      const html = await render({ ...options, canRetry: true });
      expect(html, JSON.stringify(options)).toContain('title="Retry preview"');
      expect(html).not.toContain("Restart preview");
    }
  });

  it("offers no retry when the run cannot be retried", async () => {
    expect(await render({ canRetry: false })).not.toContain("Retry preview");
  });

  it("disables Restart and Retry while an operation runs", async () => {
    const restart = await render({ canRestart: true, embedded: EMBEDDED, busy: true });
    expect(restart).toMatch(/<button[^>]*disabled[^>]*>\s*Restart preview/u);
    const retry = await render({ canRetry: true, busy: true });
    expect(retry).toMatch(/<button[^>]*disabled[^>]*title="Retry preview"|<button[^>]*title="Retry preview"[^>]*disabled/u);
    expect(await render({ canRestart: true, embedded: EMBEDDED })).not.toMatch(/<button[^>]*disabled[^>]*>\s*Restart preview/u);
  });
});
