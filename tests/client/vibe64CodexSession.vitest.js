import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Resolved from this file, not the working directory.
const sourceFile = (relative) => fileURLToPath(new URL(`../../${relative}`, import.meta.url));
const componentPath = sourceFile("src/components/studio/Vibe64CodexSession.vue");
const sessionStatePath = sourceFile("src/composables/useCodexTerminalSession.js");
const nativeComponentPath = sourceFile("src/components/studio/Vibe64NativeAgentSession.vue");
const nativeSessionStatePath = sourceFile("src/composables/useNativeAgentTerminalSession.js");
const presentationPath = sourceFile("src/composables/useCodexTerminalPresentation.js");

describe("Vibe64CodexSession", () => {
  it("composes Codex behavior around the canonical terminal element", () => {
    const source = readFileSync(componentPath, "utf8") + readFileSync(sessionStatePath, "utf8");

    expect(source).toContain("<Vibe64InteractiveTerminal");
    expect(source).toContain("useVibe64Terminal");
    expect(source).toContain("createWebSocketTerminalDriver");
    expect(source).toContain('@clean-exit="closeTerminal"');
    expect(source).not.toContain(":collapsible");
    expect(source).not.toContain("codex-terminal__host");
    expect(source).not.toContain("loadXtermModules");
  });

  // Detaching on unmount, without closing the terminal's process, is proven on the mounted component in
  // vibe64PtyConsumerBehavior.vitest.js.

  it("shares the agent terminal panels and shows one start icon for panel and button", () => {
    const source = readFileSync(componentPath, "utf8") + readFileSync(sessionStatePath, "utf8");
    const native = readFileSync(nativeComponentPath, "utf8") + readFileSync(nativeSessionStatePath, "utf8");
    for (const file of [source, native]) {
      expect(file).toContain("<Vibe64AgentTerminalStartPanel");
      expect(file).toContain("<Vibe64AgentTerminalDropOverlay");
      expect(file).toContain("useVibe64AgentTerminalDisplay(props,");
    }
    expect(source).not.toContain("terminalStartButtonIcon");
    expect(readFileSync(presentationPath, "utf8")).toMatch(/terminalStartIcon = computed\(\(\) => \(\s*terminalReconnectRequired\.value \|\|/u);
    expect(source).not.toContain("handleTerminalAttachmentDrag");
    expect(source).toContain('@dragenter.prevent="terminalAttachmentsEnabled && handleAttachmentDragEnter($event)"');
  });

  it("announces the copy confirmation and clears it after a few seconds, also when unmounted first", () => {
    const source = readFileSync(componentPath, "utf8");
    expect(source).toMatch(/<span\s+v-if="copyStatus \|\| attachmentStatus"\s+class="[^"]*"\s+role="status"\s*>/u);
    expect(source).toMatch(/copyStatus\.value = "Terminal text copied\.";\s+clearTimeout\(copyStatusTimer\);\s+copyStatusTimer = setTimeout\(\(\) => \{\s+copyStatus\.value = "";/u);
    expect(source).toMatch(/onBeforeUnmount\(\(\) => \{\s+clearTimeout\(copyStatusTimer\);/u);
  });
});
