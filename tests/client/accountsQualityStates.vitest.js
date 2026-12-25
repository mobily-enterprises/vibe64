import { readFileSync } from "node:fs";
import path from "node:path";
import * as Vue from "vue";
import { describe, expect, it, vi } from "vitest";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";
import { useAiSetupSuccess } from "../../packages/vibe64-accounts/src/client/onboarding/useAiSetupSuccess.js";

const client = (file) => path.resolve("packages/vibe64-accounts/src/client", file);
const source = (file) => readFileSync(client(file), "utf8");
// Vuetify's elements as plain elements that keep their props, listeners and every slot.
const widget = { setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, Object.values(slots).flatMap((slot) => slot?.() ?? [])) };
const stub = { setup: () => () => null };
const words = (node) => textOf(node).replace(/\s+/gu, " ").trim();

function mountUi(component, props, tags) {
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(component, props) });
  for (const tag of tags) app.component(tag, widget);
  app.mount(root);
  return { app, root, find: (text) => allNodes(root).filter((node) => node.props?.onClick && words(node) === text) };
}

describe("Colleague switch on the setup's success screen", () => {
  it("shows the failure of a switch that threw, and stops waiting", async () => {
    const outcome = Vue.ref({ routed: true, colleague: null, error: "" });
    const verifying = Vue.ref(false);
    const success = useAiSetupSuccess({
      setup: { colleagueAvailable: Vue.ref(true), selectForColleague: vi.fn().mockRejectedValue(new Error("The connection dropped.")) },
      learning: {}, screen: Vue.ref("success"), chosen: Vue.ref({ name: "Claude" }), outcome, verifying, announcement: Vue.ref("")
    });
    await success.switchColleague();
    expect(outcome.value.error).toBe("The connection dropped.");
    expect(verifying.value).toBe(false);

    const unnamed = useAiSetupSuccess({
      setup: { colleagueAvailable: Vue.ref(true), selectForColleague: vi.fn().mockRejectedValue(undefined) },
      learning: {}, screen: Vue.ref("success"), chosen: Vue.ref({ name: "Claude" }), outcome, verifying, announcement: Vue.ref("")
    });
    await unnamed.switchColleague();
    expect(outcome.value.error).toBe("Colleague couldn't switch models.");
  });
});

describe("setup overview", () => {
  it("says why the connections could not be read, beside the generic line", () => {
    expect(source("onboarding/AiSetup.vue")).toMatch(/We couldn't check your current AI connections\.\s*<span class="aio-load-error">\{\{ loadError \}\}<\/span>/u);
  });
});

describe("hello proof", () => {
  const proof = () => compiledUi(client("onboarding/AiSetupHelloProof.vue"), { vue: Vue });

  it("prints Colleague's whole failure, and clamps nothing", () => {
    const error = `Quota exceeded for ${"a long provider message ".repeat(20)}so add credit.`;
    const { root } = mountUi(proof(), { hello: { state: "failed", reply: "", error }, name: "Claude" }, ["v-icon", "v-btn"]);
    expect(words(root)).toContain(error.trim());
    expect(source("onboarding/AiSetupHelloProof.vue")).not.toMatch(/line-clamp|overflow:\s*hidden/u);
  });
});

describe("Advanced connections", () => {
  function manager(overrides = {}) {
    return { accountsInitialLoading: Vue.ref(false), addAiOpen: Vue.ref(false), busy: Vue.ref(false), canAddConnection: Vue.ref(true),
      configuredAiGroups: Vue.ref([]), configuredAiRows: Vue.ref([]), loadError: Vue.ref(""), nativeLoadError: Vue.ref(""),
      refreshAllAccounts: vi.fn(), refreshingAll: Vue.ref(false), ...overrides };
  }
  function advanced(overrides) {
    const component = compiledUi(client("studio/AiSetupAdvanced.vue"), { vue: Vue, "./AiConnectionRow.vue": { default: stub },
      "../composables/useAiConnectionManager.js": { injectAiConnectionManager: () => manager(overrides) } });
    return mountUi(component, {}, ["v-icon", "v-btn", "v-expand-transition", "v-skeleton-loader", "v-alert"]).root;
  }
  const NOTE = "All available connections are configured. Use Manage to update them.";

  it("says why Add a connection is disabled when everything is connected, and only then", () => {
    expect(words(advanced({ canAddConnection: Vue.ref(false) }))).toContain(NOTE);
    expect(words(advanced({ canAddConnection: Vue.ref(true) }))).not.toContain(NOTE);
    expect(words(advanced({ canAddConnection: Vue.ref(false), accountsInitialLoading: Vue.ref(true) })), "while loading").not.toContain(NOTE);
    expect(words(advanced({ canAddConnection: Vue.ref(false), loadError: Vue.ref("Offline.") })), "after a failed read").not.toContain(NOTE);
    expect(words(advanced({ canAddConnection: Vue.ref(false), nativeLoadError: Vue.ref("Offline.") })), "after a failed status").not.toContain(NOTE);
  });
});

describe("touch targets", () => {
  it("gives the Set up AI pill and the personal-use link a 48px target on coarse pointers, keeping their look", () => {
    const pill = source("onboarding/AiOnboardingSetUpPill.vue");
    expect(pill).toMatch(/\.aio-setup-pill \{[^}]*position: relative;/u);
    expect(pill).toMatch(/@media \(pointer: coarse\) \{\s*\.aio-setup-pill::after \{ content: ""; inset: -6px 0; position: absolute; \}/u);
    expect(pill).toMatch(/@media \(pointer: coarse\) and \(max-width: 599\.98px\) \{\s*\.aio-setup-pill::after \{ inset: -8px 0; \}/u);
    expect(pill).toMatch(/height: 36px;/u);
    const link = source("studio/AiPersonalUse.vue");
    expect(link).toMatch(/\.ai-personal-use__link \{[^}]*position: relative;/u);
    expect(link).toMatch(/@media \(pointer: coarse\) \{\s*\.ai-personal-use__link::after \{ content: ""; inset: -12px -4px; position: absolute; \}/u);
  });
});

describe("account sign-in screen", () => {
  function mountAccounts({ statusLoaded = true, loading = false } = {}) {
    const logoutAccount = vi.fn().mockResolvedValue(undefined);
    const refreshStatus = vi.fn();
    const none = () => false;
    const setup = {
      CHATGPT_SECURITY_SETTINGS_URL: "https://chatgpt.test/settings", accountActiveSession: () => null, accountLoginDisabled: none,
      accountRows: Vue.ref([{ id: "codex", label: "Codex", connected: true }]), accountStatusMessage: () => "Codex is connected.",
      accountSupportsApiKeyAuth: none, accountsLoading: Vue.ref(loading), accountsReadyForActions: Vue.ref(true), apiKeyFormVisible: none,
      apiKeyInput: () => ({ value: "" }), apiKeyLoginDisabled: none, authSessionUserCode: () => "", authBusy: Vue.ref(false),
      authStartBusy: Vue.ref(false), authCopyStatus: {}, authTerminal: {}, authTerminalExpanded: Vue.ref(false), authTerminalError: Vue.ref(""),
      authTerminalStage: Vue.ref(""), authTerminalTitle: Vue.ref(""), authTerminalVisible: Vue.ref(false), cancelSession: none,
      claudeCode: Vue.ref(""), claudeCodeChecking: Vue.ref(false), codexAuthorizeStepVisible: none, codexSettingsStepVisible: none,
      copyAuthCode: none, errorMessage: Vue.ref(statusLoaded ? "" : "Vibe64 could not read the accounts."), gitIdentityInput: () => ({ name: "", email: "" }),
      logoutAccount, logoutAccountId: Vue.ref(""), openAuthUrl: none, primaryAuthLabel: () => "Login", primaryAuthPending: none,
      primaryAuthWaitLabel: () => "", requiresGitIdentity: none, refreshStatus, retryAccountAuth: none, sessionStatusMessage: () => "",
      sessionWaiting: none, setCodexAuthStep: none, startAccountApiKeyAuth: none, startAccountAuth: none, submitClaudeCode: none,
      statusReady: Vue.ref(true), toggleApiKeyForm: none, updateAuthTerminalExpanded: none
    };
    const component = compiledUi(client("studio/ProviderAccountsSetup.vue"), { vue: Vue,
      "/src/assets/codex-device-code-authorize.png": { default: "authorize.png" }, "/src/assets/codex-device-code-settings.png": { default: "settings.png" },
      "/src/components/studio/Vibe64Terminal.vue": { default: stub }, "./AiWaitStatus.vue": { default: stub },
      "./CliInstallNotice.vue": { default: stub, cliProblem: none }, "./CodexSignInSteps.vue": { default: stub },
      "./SignInReferenceImage.vue": { default: stub }, "../composables/useProviderAccountsSetup.js": { useProviderAccountsSetup: () => setup } });
    const ui = mountUi(component, { accounts: {}, statusLoaded }, ["v-defaults-provider", "v-chip", "v-btn", "v-alert", "v-skeleton-loader",
      "v-sheet", "v-icon", "v-text-field"]);
    return { ...ui, logoutAccount, refreshStatus };
  }

  it("asks before Disconnect signs an account out, and Keep connected leaves it", async () => {
    const page = mountAccounts();
    const [disconnect] = page.find("Disconnect");
    disconnect.props.onClick();
    await Vue.nextTick();
    expect(page.logoutAccount, "one click signs nothing out").not.toHaveBeenCalled();
    expect(words(page.root)).toContain("Disconnect Codex? Work using this account will stop. Your conversations and files remain.");

    page.find("Keep connected")[0].props.onClick();
    await Vue.nextTick();
    expect(words(page.root)).not.toContain("Work using this account will stop");
    expect(page.logoutAccount).not.toHaveBeenCalled();

    page.find("Disconnect")[0].props.onClick();
    await Vue.nextTick();
    page.find("Disconnect").at(-1).props.onClick();
    await vi.waitFor(() => expect(page.logoutAccount).toHaveBeenCalledExactlyOnceWith("codex"));
    await vi.waitFor(() => expect(words(page.root)).not.toContain("Work using this account will stop"));
  });

  it("offers Try again beside a failed status read, and not while it is reading", () => {
    const failed = mountAccounts({ statusLoaded: false });
    expect(words(failed.root)).toContain("Vibe64 could not read the accounts.");
    failed.find("Try again")[0].props.onClick();
    expect(failed.refreshStatus).toHaveBeenCalledOnce();
    expect(mountAccounts({ statusLoaded: false, loading: true }).find("Try again")).toHaveLength(0);
    expect(mountAccounts({ statusLoaded: true }).find("Try again"), "a loaded status has nothing to retry").toHaveLength(0);
  });
});
