import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { parse } from "@vue/compiler-sfc";
import { compile, NodeTypes } from "@vue/compiler-dom";
import { expect, it } from "vitest";
import { NO_SESSION_CHECKS, VIBE64_SESSION_CHECKS_KEY } from "../../src/lib/vibe64SessionChecks.js";

// A host shows a session's running checks in its chat, just above the next-step card, through a component it
// provides under VIBE64_SESSION_CHECKS_KEY; public Vibe64 provides none, and then the composer is as it was.

const CHAT = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue", import.meta.url), "utf8");
const { descriptor } = parse(CHAT);

function findElement(node, test) {
  if (node.type === NodeTypes.ELEMENT && test(node)) return node;
  for (const child of node.children || []) {
    const found = findElement(child, test);
    if (found) return found;
  }
  return null;
}
const composer = findElement(descriptor.template.ast, (node) =>
  node.tag === "div" && node.props.some((prop) => prop.name === "class" && prop.value?.content === "studio-autopilot__composer"));
const composerElements = composer.children.filter((child) => child.type === NodeTypes.ELEMENT);
const nextStepIndex = composerElements.findIndex((child) => child.tag === "Vibe64NextStep");
const checksIndex = composerElements.findIndex((child) => child.tag === "component"
  && child.props.some((prop) => prop.name === "bind" && prop.arg?.content === "is" && prop.exp?.content === "sessionChecks"));

// The composer's own template from the host's component through the next-step card, rendered as the chat renders it.
const slice = composerElements.slice(checksIndex, nextStepIndex + 1).map((child) => child.loc.source).join("\n");
const render = new Function("Vue", compile(`<div data-test="composer">${slice}</div>`, { mode: "function" }).code)(Vue);
const NextStep = defineComponent({ name: "Vibe64NextStep", inheritAttrs: false, render: () => h("section", { "data-test": "next-step" }) });
const HostChecks = defineComponent({
  props: { projectSlug: { type: String, required: true }, sessionId: { type: String, required: true } },
  setup: (props) => () => h("aside", { "data-test": "host-checks" }, `${props.projectSlug}/${props.sessionId}`)
});

function renderComposer({ sessionChecks, session = { sessionId: "s-7" }, sessionSelectionArchived = false }) {
  const app = createSSRApp(defineComponent({
    components: { Vibe64NextStep: NextStep },
    setup: () => ({ sessionChecks, projectSlug: "shop", sessionId: session?.sessionId || "", props: { session, sessionSelectionArchived },
      nextStep: null, routingRequest: null, conversationLogVisible: true, routingActionError: "", nextStepStopping: false,
      interrupting: false, routingActionSending: "", sendRoutingAction() {}, pressNextStepSecondary() {} }),
    render
  }));
  return renderToString(app);
}

it("injects the host's component under its key, with a default that means none", () => {
  const script = descriptor.scriptSetup.content;
  expect(script).toContain('import { NO_SESSION_CHECKS, VIBE64_SESSION_CHECKS_KEY } from "@/lib/vibe64SessionChecks.js";');
  expect(script).toMatch(/const providedSessionChecks = inject\(VIBE64_SESSION_CHECKS_KEY, NO_SESSION_CHECKS\);/u);
  expect(script).toMatch(/const sessionChecks = providedSessionChecks === NO_SESSION_CHECKS \? null : providedSessionChecks;/u);
  expect(typeof VIBE64_SESSION_CHECKS_KEY).toBe("symbol");
  expect(NO_SESSION_CHECKS.render()).toBeNull();
});

it("places the host's component immediately before the next-step card in the composer", () => {
  expect(nextStepIndex).toBeGreaterThan(-1);
  expect(checksIndex).toBe(nextStepIndex - 1);
});

it("renders a provided component with the session's project slug and id, before the next-step card", async () => {
  const html = await renderComposer({ sessionChecks: HostChecks });
  expect(html).toContain('<aside data-test="host-checks">shop/s-7</aside>');
  expect(html.indexOf("host-checks")).toBeLessThan(html.indexOf("next-step"));
});

it("renders nothing extra without a provided component, without a session, or for an archived selection", async () => {
  const bare = await renderComposer({ sessionChecks: null });
  expect(bare).toBe('<div data-test="composer"><!--v-if--><section data-test="next-step"></section></div>');
  expect(await renderComposer({ sessionChecks: HostChecks, session: null })).toBe(bare);
  expect(await renderComposer({ sessionChecks: HostChecks, sessionSelectionArchived: true })).toBe(bare);
});
