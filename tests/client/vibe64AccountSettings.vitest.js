import { readFile } from "node:fs/promises";
import { createRenderer, ref, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ themeChange: vi.fn(), accountRows: [] }));
vi.mock("vuetify", () => ({ useDisplay: () => ({ smAndDown: ref(false), xs: ref(false) }), useTheme: () => ({ change: mocks.themeChange }) }));
vi.mock("@local/vibe64-accounts/client", async () => ({
  ...(await import("../../packages/vibe64-accounts/src/client/onboarding/aiOnboardingEvents.js")),
  AiSetup: {},
  ProviderAccountsSetup: {},
  accountRowsForStatus: () => mocks.accountRows,
  useVibe64Accounts: () => ({ status: ref(null), savePersonalAiProfileCommand: {}, refresh: vi.fn(), reloadLocalStatus: vi.fn() })
}));

import Vibe64AuthSettingsButton from "../../src/components/studio/Vibe64AuthSettingsButton.vue";
import {
  aiOnboardingBlocked,
  onVibe64AiOnboardingRequested,
  requestVibe64AiOnboarding
} from "../../packages/vibe64-accounts/src/client/onboarding/aiOnboardingEvents.js";

import {
  onVibe64AccountConnectionsDialogRequested,
  requestVibe64AccountConnectionsDialog
} from "../../src/lib/vibe64AccountConnectionsDialog.js";
import {
  preferredNameDraftState
} from "../../src/lib/vibe64PersonalAiProfile.js";
import { readAppearance, writeAppearance } from "../../src/lib/appearance.js";

const componentSource = () => readFile(new URL("../../src/components/studio/Vibe64AuthSettingsButton.vue", import.meta.url), "utf8");

// Each test's mounted settings and stubbed globals end with it, whatever its assertions did.
const apps = [];
afterEach(() => {
  for (const app of apps.splice(0)) if (app._container?.__vue_app__) app.unmount();
  vi.unstubAllGlobals();
  mocks.themeChange.mockReset();
  mocks.accountRows = [];
});

// The account settings' own setup (its template is not drawn), with the page's props.
function mount(props) {
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ ...Vibe64AuthSettingsButton, render: () => null }, props);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  apps.push(app);
  return app._instance.setupState;
}

function stubEventWindow(fields = {}) {
  vi.stubGlobal("window", Object.assign(new EventTarget(), fields));
  vi.stubGlobal("CustomEvent", class extends Event {
    constructor(type, options = {}) {
      super(type);
      this.detail = options.detail;
    }
  });
}

describe("the account button's name", () => {
  const loaded = (rows) => {
    mocks.accountRows = rows;
    return mount({ accounts: { status: ref({ accounts: rows }), savePersonalAiProfileCommand: {}, refresh: vi.fn(), reloadLocalStatus: vi.fn() } });
  };

  it("says a connection needs attention, and the dot on the tab is an image with that name", async () => {
    expect(loaded([{ id: "github", connected: false }]).accountButtonLabel).toBe("Account menu, a connection needs attention");
    expect(await componentSource()).toMatch(/<span[^>]*vibe64-auth-settings__provider-attention"\s+role="img"\s+aria-label="Needs attention"/u);
  });

  it("stays plain while every connection is made", () => {
    expect(loaded([{ id: "github", connected: true }]).accountButtonLabel).toBe("Account menu");
  });
});

describe("standalone personal AI profile settings", () => {
  it("opens the account settings dialog directly on the personal profile section", () => {
    stubEventWindow();
    const handler = vi.fn();
    const dispose = onVibe64AccountConnectionsDialogRequested(handler);

    expect(requestVibe64AccountConnectionsDialog({
      refresh: false,
      section: "profile"
    })).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].detail).toEqual({
      codexReconnectRequired: false,
      providerId: "",
      providerLabel: "",
      providerRevision: "",
      refresh: false,
      section: "profile"
    });
    dispose();
  });

  it("opens on the profile it reloads, and saves a name of up to 80 characters as typed", async () => {
    stubEventWindow();
    const savePersonalAiProfile = vi.fn(async () => ({ ok: true }));
    const accounts = { status: ref({ personalProfile: { available: true, preferredName: "Ada" } }),
      savePersonalAiProfileCommand: { isRunning: false }, savePersonalAiProfile, refresh: vi.fn(), reloadLocalStatus: vi.fn(async () => {}) };
    const state = mount({ accounts });
    await state.openDialog({ section: "profile" });
    expect(accounts.reloadLocalStatus).toHaveBeenCalledOnce();
    expect(accounts.refresh).not.toHaveBeenCalled();
    expect([state.dialogOpen, state.selectedProviderId]).toEqual([true, "profile"]);
    expect(state.providerOptions[0]).toMatchObject({ id: "profile", label: "You" });
    expect(state.preferredNameDraft).toBe("Ada");

    // 80 emoji are 160 UTF-16 units: the form counts characters, so all 80 are saved as typed.
    const eightyEmoji = "😀".repeat(80);
    state.preferredNameDraft = eightyEmoji;
    await state.savePreferredName();
    expect(savePersonalAiProfile).toHaveBeenCalledExactlyOnceWith({ preferredName: eightyEmoji });
    state.preferredNameDraft = `${eightyEmoji}😀`;
    await state.savePreferredName();
    expect(savePersonalAiProfile).toHaveBeenCalledOnce();
    expect(state.preferredNameValidation.error).toBe("Name cannot exceed 80 characters.");
  });

  it("words the profile form for everyone's projects, and draws its Save and name field without a spinner or a UTF-16 cut", async () => {
    const component = await componentSource();
    expect(component).toContain("What should Vibe64 call you?");
    expect(component).toContain("You — all projects");
    // The dialog's template is drawn only in a browser: Save says "Saving…" in place of a spinner, and the name field
    // takes the 80 characters the form counts rather than a maxlength's 80 UTF-16 units.
    expect(component).not.toContain(":loading=\"preferredNameSaving\"");
    expect(component).not.toContain("maxlength=\"80\"");
  });

  it("counts preferred-name limits by Unicode characters rather than UTF-16 units", () => {
    const eightyEmoji = "😀".repeat(80);

    expect(preferredNameDraftState(eightyEmoji)).toMatchObject({
      error: "",
      length: 80,
      preferredName: eightyEmoji,
      valid: true
    });
    expect(preferredNameDraftState(`${eightyEmoji}😀`)).toMatchObject({
      error: "Name cannot exceed 80 characters.",
      length: 81,
      valid: false
    });
  });

  it("remembers the chosen appearance per browser and defaults to System", () => {
    const store = new Map();
    vi.stubGlobal("window", { localStorage: {
      getItem: key => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value))
    } });
    expect(readAppearance()).toBe("system");
    writeAppearance("dark");
    expect(readAppearance()).toBe("dark");
    writeAppearance("light");
    expect(readAppearance()).toBe("light");
    writeAppearance("neon");
    expect(readAppearance()).toBe("light");
    store.set("vibe64.appearance", "\"neon\"");
    expect(readAppearance()).toBe("system");
    vi.unstubAllGlobals();
    expect(readAppearance()).toBe("system");
  });

  it("offers Light, Dark and System on the You tab and applies the choice through the theme and this browser", async () => {
    const store = new Map();
    stubEventWindow({ localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) } });
    const state = mount();
    expect(state.appearance).toBe("system");
    expect(state.appearanceChoices.map(({ label, value }) => [label, value]))
      .toEqual([["Light", "light"], ["Dark", "dark"], ["System", "system"]]);
    state.chooseAppearance("dark");
    expect(mocks.themeChange).toHaveBeenCalledExactlyOnceWith("dark");
    expect(state.appearance).toBe("dark");
    expect(readAppearance()).toBe("dark");
    // The toggle's own deselection (no value) changes nothing.
    state.chooseAppearance(undefined);
    expect(mocks.themeChange).toHaveBeenCalledOnce();
    expect(readAppearance()).toBe("dark");
    // The app starts on the saved choice.
    const main = await readFile(new URL("../../src/main.js", import.meta.url), "utf8");
    expect(main).toContain("defaultTheme: readAppearance()");
    expect(await componentSource()).toContain(">Appearance</h3>");
  });

  it("gives way to the AI onboarding flow, returning focus to the menu, unless AI Accounts is busy", async () => {
    stubEventWindow();
    const state = mount();
    const activator = { focus: vi.fn() };
    state.root = { querySelector: () => activator };
    const requests = [];
    const stop = onVibe64AiOnboardingRequested((event) => requests.push(event.detail));

    await state.openDialog({ refresh: false });
    expect(requestVibe64AiOnboarding({ start: "choose" })).toBe(true);
    expect(state.dialogOpen).toBe(false);
    expect(requests.at(-1)).toEqual({ start: "choose", redo: false, returnFocus: activator });

    state.redoOnboarding();
    expect(requests.at(-1)).toEqual({ start: "choose", redo: true, returnFocus: activator });

    await state.openDialog({ refresh: false });
    state.aiConnectionsBusy = true;
    await Promise.resolve();
    expect(aiOnboardingBlocked.value).toBe(true);
    expect(requestVibe64AiOnboarding({ start: "choose" })).toBe(false);
    expect(state.dialogOpen).toBe(true);
    expect(requests).toHaveLength(2);

    state.aiConnectionsBusy = false;
    await Promise.resolve();
    expect(aiOnboardingBlocked.value).toBe(false);
    stop();
  });

  it("shows the account status its page holds rather than reading its own", () => {
    vi.stubGlobal("window", new EventTarget());
    const pageAccounts = { status: ref({ personalProfile: { available: true, preferredName: "Ada" } }),
      savePersonalAiProfileCommand: {}, refresh: vi.fn(), reloadLocalStatus: vi.fn() };
    const onProjectPage = mount({ accounts: pageAccounts });
    expect(onProjectPage.accounts).toBe(pageAccounts);
    expect(onProjectPage.personalProfile.preferredName).toBe("Ada");

    // A page that holds none (the projects list) leaves the account settings their own read.
    const onList = mount();
    expect(onList.accounts).not.toBe(pageAccounts);
    expect(onList.accounts.status.value).toBeNull();
  });

  it("opens AI Accounts on the requested provider through the setup screen", async () => {
    vi.stubGlobal("window", new EventTarget());
    const state = mount();
    const openProvider = vi.fn();
    state.aiSetup = { openProvider };
    await state.openDialog({ refresh: false, providerId: "deepseek", providerLabel: "DeepSeek" });
    expect([state.dialogOpen, state.selectedProviderId]).toEqual([true, "ai"]);
    expect(openProvider).toHaveBeenCalledExactlyOnceWith("deepseek", { refresh: false, providerId: "deepseek", providerLabel: "DeepSeek" });
    await state.openDialog({ refresh: false, providerId: "ai" });
    expect(openProvider).toHaveBeenCalledTimes(1);
    expect(await componentSource()).toMatch(/<AiSetup\s+v-if="selectedProviderId === 'ai'"\s+ref="aiSetup"\s+inline\s+can-configure\s+:focus="aiFocus"\s+@busy="aiConnectionsBusy = \$event"/u);
  });

  // Placement rules of the menu and the dialog's phone layout, drawn only in a browser.
  it("puts Account settings and Redo onboarding in one account menu", async () => {
    const component = await componentSource();
    expect(component).toContain(':aria-label="accountButtonLabel"');
    expect(component).toContain('"Account menu, a connection needs attention" : "Account menu"');
    expect(component).toMatch(/title="Account settings"[\s\S]*v-if="aiOnboardingAvailable"[\s\S]*title="Redo onboarding"/u);
  });

  it("fills a phone screen, wraps its subtitle and fits its tabs without sideways scrolling", async () => {
    const component = await componentSource();
    expect(component).toContain(':fullscreen="smAndDown"');
    expect(component).toMatch(/:grow="xs"\s+:show-arrows="!xs"\s+:stacked="xs"/u);
    expect(component).toMatch(/\.vibe64-auth-settings__dialog-title \{[^}]*white-space: normal;/u);
    expect(component).toMatch(/@media \(max-width: 599\.98px\) \{[\s\S]*\.vibe64-auth-settings__provider-tab \{\s+min-width: 0;/u);
  });
});
