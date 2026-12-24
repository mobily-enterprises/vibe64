import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sourceRoot = path.resolve("src");
const packageRoot = path.resolve("packages");
const terminalDisplayPath = path.resolve("src/composables/useVibe64TerminalDisplay.js");
const xtermLoaderPath = path.resolve("src/lib/xtermModuleLoader.js");
const terminalElementPath = path.resolve("src/components/studio/Vibe64Terminal.vue");
const terminalElementStatePath = path.resolve("src/composables/useVibe64TerminalElement.js");
const terminalSurfacePath = path.resolve("src/components/studio/Vibe64TerminalSurface.vue");

function clientSourceFiles(root) {
  if (!existsSync(root)) {
    return [];
  }
  const files = [];
  for (const entry of readdirSync(root, {
    withFileTypes: true
  })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...clientSourceFiles(entryPath));
    } else if (/\.(?:js|vue)$/u.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

describe("Vibe64 terminal architecture", () => {
  // Any way of reaching xterm counts: importing it or its loader, or constructing a Terminal under any name.
  const XTERM_REACH = /["']@xterm\/|xtermModuleLoader|loadXtermModules|new\s+(?:[\w$]+\.)*Terminal\s*\(/u;

  it("keeps xterm inside the canonical runtime's display and the one loader it uses", () => {
    const owners = [
      ...clientSourceFiles(sourceRoot),
      ...clientSourceFiles(packageRoot)
    ].filter((filePath) => XTERM_REACH.test(readFileSync(filePath, "utf8")));

    // The loader imports xterm once for every terminal on the page; the display alone loads and constructs it.
    expect(owners.sort()).toEqual([xtermLoaderPath, terminalDisplayPath].sort());
    expect(readFileSync(terminalDisplayPath, "utf8")).toMatch(/new\s+terminalLibrary\.Terminal\s*\(/u);
  });

  it("counts every way of reaching xterm, whatever the names", () => {
    for (const shape of [
      'import { Terminal } from "@xterm/xterm";',
      "const { Terminal } = await import('@xterm/xterm');",
      'import { loadXtermModules as load } from "@/lib/xtermModuleLoader.js";',
      "const view = new Terminal({ cursorBlink: true });",
      "const view = new xterm.Terminal();"
    ]) {
      expect(XTERM_REACH.test(shape), shape).toBe(true);
    }
    expect(XTERM_REACH.test("const terminal = useVibe64Terminal({ driver });")).toBe(false);
  });

  it("has one public terminal element and no superseded terminal shells", () => {
    expect(existsSync(terminalElementPath)).toBe(true);
    for (const legacyPath of [
      "src/components/studio/CodexSessionTerminal.vue",
      "src/components/studio/Vibe64CommandTerminal.vue",
      "src/components/studio/Vibe64FixCodexTerminal.vue",
      "src/components/studio/Vibe64FloatingTerminalWindow.vue",
      "src/components/studio/Vibe64TerminalFrame.vue",
      "src/components/studio/doctor/DoctorTerminalDialog.vue",
      "src/components/studio/vibe64-session/Vibe64HeadlessCommandOutput.vue",
      "src/composables/useCodexTerminalElement.js",
      "src/composables/useStudioTerminal.js"
    ]) {
      expect(existsSync(path.resolve(legacyPath)), legacyPath).toBe(false);
    }
  });

  // The surface's disclosure, summary, log and terminal bodies are rendered in vibe64TerminalSurface.vitest.js. What
  // stays here: shapes that must not come back, and the element's handover of its options to the surface.
  it("keeps the surface free of its own touch sizes and loaders, and hands the element's options to it", () => {
    const element = readFileSync(terminalElementPath, "utf8") + readFileSync(terminalElementStatePath, "utf8");
    const surface = readFileSync(terminalSurfacePath, "utf8");

    // JSKIT draws the buttons' 48dp touch target, so the surface keeps no coarse-pointer button sizes of its own.
    expect(surface).not.toContain('@media (pointer: coarse)');
    expect(surface).not.toContain(':loading="starting"');

    expect(element).toContain('mobileTakeover: props.mobileTakeover');
    expect(element).toContain('openErrorDetails: props.openErrorDetails');
    expect(element).toContain('stage: props.stage');
    expect(element).toContain("fill: expanded.value && (props.fill || floatingPresentation.value || dialogPresentation.value)");
    expect(element).not.toContain("terminalSummaryLine");
    expect(element).toContain('starting ? "Opening…" : launcherLabel');
    expect(element).not.toContain(':loading="starting"');
  });

});
