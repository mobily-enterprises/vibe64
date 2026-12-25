import { readFileSync } from "node:fs";
import path from "node:path";
import * as Vue from "vue";
import { parse as parseSfc } from "vue/compiler-sfc";
import { describe, expect, it, vi } from "vitest";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

vi.mock("../../src/composables/useLocalToolRows.js", () => ({
  useLocalToolRows: () => ({ tools: Vue.ref([]), checking: Vue.ref(false), check: vi.fn() })
}));

import { AI_ONBOARDING_PROVIDERS } from "../../packages/vibe64-accounts/src/client/onboarding/aiOnboardingProviders.js";
import { useAiSetupCards } from "../../packages/vibe64-accounts/src/client/onboarding/useAiSetupCards.js";

// The AI setup's overview: what it shows while it still reads the AI setup, and a card's badges on a phone.
const client = (file) => path.resolve("packages/vibe64-accounts/src/client", file);
const source = (file) => readFileSync(client(file), "utf8");
const claude = AI_ONBOARDING_PROVIDERS.find(({ id }) => id === "claude");

describe("overview while it reads", () => {
  // A setup as the overview reads it: its connections read or not, whether they set something up, and the AI setup
  // read that says which card is main.
  function overview({ loaded = true, loadError = "", isSetUp = true, roles = null, routingError = "", active = true } = {}) {
    const setup = {
      accounts: { status: Vue.ref({ accounts: [] }) },
      cards: Vue.ref([{ ...claude, through: ["claude"], connected: true }]),
      isSetUp: Vue.ref(isSetUp),
      loadError: Vue.ref(loadError),
      loaded: Vue.ref(loaded),
      mainAi: Vue.ref(null),
      routing: { loadError: Vue.ref(routingError), setups: Vue.ref(roles ? { owner: { roles } } : null) }
    };
    return Vue.effectScope().run(() => useAiSetupCards({
      setup, manager: { configuredAiRows: Vue.ref([]) }, wasSetUp: Vue.ref(true), xs: Vue.ref(false), active: Vue.ref(active)
    })).overviewSettling.value;
  }

  it("waits behind one placeholder until the connections and the main AI are both known", () => {
    expect(overview({ loaded: false }), "connections not read yet").toBe(true);
    expect(overview({ roles: null }), "main AI not read yet").toBe(true);
    expect(overview({ roles: { senior: { effective: null } } }), "main AI read").toBe(false);
    expect(overview({ routingError: "Offline." }), "the AI setup read failed").toBe(false);
    expect(overview({ loaded: false, loadError: "Offline." }), "the connections read failed").toBe(false);
    expect(overview({ isSetUp: false }), "nothing set up, so no AI setup to read").toBe(false);
    expect(overview({ loaded: false, active: false }), "closed, or not someone who may configure AI").toBe(false);
  });

  it("puts the summary, the team card and the cards behind it, so none of them arrives above another", () => {
    const NodeTypes = { ELEMENT: 1, DIRECTIVE: 7 };
    const children = (node) => node.children || [];
    const directive = (node, name) => node.props?.find((prop) => prop.type === NodeTypes.DIRECTIVE && prop.name === name);
    const all = (node) => [node, ...children(node).flatMap(all)];
    const template = parseSfc(source("onboarding/AiSetup.vue")).descriptor.template.ast;
    const choose = all(template).find((node) => node.tag === "section" && node.props?.some((prop) => prop.value?.content === "choose"));
    const branches = children(choose).filter((node) => node.type === NodeTypes.ELEMENT);
    const at = branches.findIndex((node) => directive(node, "if")?.exp?.content === "overviewSettling");
    expect(at).toBeGreaterThan(-1);
    const [placeholder, settled] = [branches[at], branches[at + 1]];
    expect(placeholder.props.find((prop) => prop.name === "role")?.value?.content).toBe("status");
    expect(all(placeholder).some((node) => node.tag === "v-skeleton-loader")).toBe(true);
    expect(directive(settled, "else")).toBeTruthy();
    const tags = all(settled).map((node) => node.tag);
    for (const part of ["AiTeamSetupCard", "AiSetupProviderCard", "AiSetupModelsSummary"]) expect(tags).toContain(part);
    expect(all(settled).some((node) => node.props?.some((prop) => prop.value?.content === "aio-current"))).toBe(true);
  });
});

describe("card badges", () => {
  const stub = { setup: () => () => null };
  const widget = { setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, Object.values(slots).flatMap((slot) => slot?.() ?? [])) };
  function card() {
    const cards = {
      cardAction: () => "keep", cardClass: () => ({}), cardNote: () => "", cardRows: () => [], cardTool: () => null,
      checkingTools: Vue.ref(false), checkTools: vi.fn(), collapsible: () => false, connectedLabel: () => "Connected · in use",
      expanded: () => false, installFirst: () => null, installOpen: Vue.ref(""), neededTool: () => null,
      toggleExpanded: vi.fn(), toggleInstall: vi.fn(), toolReady: () => false
    };
    const component = compiledUi(client("onboarding/AiSetupProviderCard.vue"), {
      vue: Vue, vuetify: { useDisplay: () => ({ xs: Vue.ref(true) }) }, "/src/components/studio/ToolInstallRow.vue": { default: stub },
      "./AiOnboardingMark.vue": { default: stub }, "./useAiSetupCards.js": { injectAiSetupCards: () => cards }
    });
    const root = { children: [] };
    const app = createTreeRenderer().createApp({ render: () => Vue.h(component, { card: { ...claude, connected: true }, index: 0 }) });
    for (const tag of ["v-icon", "v-btn"]) app.component(tag, widget);
    app.mount(root);
    return root;
  }

  it("keeps Connected and Recommended in one row that wraps on a phone, rather than one over the other", () => {
    const rows = allNodes(card()).filter((node) => node.props?.class === "aio-card__badges");
    expect(rows).toHaveLength(1);
    expect(rows[0].children.map((node) => textOf(node).trim())).toEqual(["Connected · in use", "Recommended"]);
    const phone = /@media \(max-width: 599\.98px\) \{([\s\S]*?)\n\}/u.exec(source("onboarding/AiSetupProviderCard.vue"))?.[1] || "";
    expect(phone).toMatch(/\.aio-card__badges \{[^}]*display: flex;[^}]*flex-wrap: wrap;/u);
    expect(phone).toMatch(/\.aio-card__badges \.aio-card__ribbon,\s*\.aio-card__badges \.aio-card__connected \{ position: relative; top: 0; \}/u);
  });
});
