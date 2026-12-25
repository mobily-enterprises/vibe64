// A screen that cannot show what was asked for says what to do: the unknown-address page links to Vibe64's home through
// JSKIT navigation, and a retired session tool leaves the way back to the shell's Up (Material 3: no back control in a page).
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as Vue from "vue";
import * as ProjectScope from "../../src/lib/vibe64ProjectScope.js";
import * as ToolDefinitions from "../../src/lib/vibe64SessionToolDefinitions.js";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

const uiWidget = { inheritAttrs: false, setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) };

// JSKIT navigation's paths, answering what each page was asked for so a test sees the path a link resolves.
const paths = { usePaths: () => ({ page: (relativePath, options) => `page:${relativePath}:${options?.surface ?? ""}` }) };

function mount(component) {
  const root = { children: [] };
  const app = createTreeRenderer({ camelizeProps: true }).createApp({ render: () => Vue.h(component) });
  for (const tag of ["v-container", "v-card", "v-card-title", "v-card-text", "v-card-actions", "v-btn"]) app.component(tag, uiWidget);
  app.mount(root);
  return { app, root };
}
const buttons = (root) => allNodes(root).filter((node) => node.props?.color === "primary" && node.props?.to);

describe("the Not Found page", () => {
  it("names the page and offers the way to Vibe64's home, resolved through JSKIT navigation", () => {
    const { app, root } = mount(compiledUi(path.resolve("src/views/NotFound.vue"), { "@jskit-ai/shell-web/client/navigation/usePaths": paths }));
    try {
      expect(textOf(root)).toContain("This page does not exist");
      const [home] = buttons(root);
      expect(home.props.to).toBe("page:/:app");
      expect(textOf(home)).toBe("Go to Vibe64");
    } finally { app.unmount(); }
  });
});

describe("the session tool route that matches no tool", () => {
  const page = (slug, segment) => compiledUi(path.resolve("src/pages/app/project/[slug]/dashboard/[sessionTool].vue"), {
    vue: Vue,
    "vue-router": { useRoute: () => ({ params: { slug, sessionTool: segment } }) },
    "@/lib/vibe64ProjectScope.js": ProjectScope,
    "@/lib/vibe64SessionToolDefinitions.js": ToolDefinitions
  });

  it("says what to do and draws no back control of its own: Up is the shell's", () => {
    const { app, root } = mount(page("my app", "retired-tool"));
    try {
      expect(textOf(root)).toContain("Session tool unavailable");
      expect(textOf(root)).toContain("Open the session's tools from the session menu.");
      expect(allNodes(root).filter((node) => node.props?.to)).toEqual([]);
      expect(textOf(root)).not.toContain("Back to Dashboard");
    } finally { app.unmount(); }
  });

  it("shows nothing for a segment that names a real tool", () => {
    const { app, root } = mount(page("shop", ToolDefinitions.VIBE64_SESSION_TOOL_DEFINITIONS[0].routeSegment || ToolDefinitions.VIBE64_SESSION_TOOL_DEFINITIONS[0].id));
    try { expect(textOf(root)).not.toContain("Session tool unavailable"); } finally { app.unmount(); }
  });
});
