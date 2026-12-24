import { effectScope, nextTick, reactive, ref } from "vue";
import { beforeEach, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({ route: null }));
beforeEach(() => { navigation.route = reactive({ query: { integrationSession: "session-1", integration: "calendar" } }); });

// This exercises form state only; rendered Vuetify controls are covered by browser fixtures.
vi.mock("vuetify/components/VAlert", () => ({ VAlert: {} }));
vi.mock("vuetify/components/VBtn", () => ({ VBtn: {} }));
vi.mock("vuetify/components/VBtnToggle", () => ({ VBtnToggle: {} }));
vi.mock("vuetify/components/VCard", () => ({ VCard: {}, VCardText: {}, VCardActions: {} }));
vi.mock("vuetify/components/VDialog", () => ({ VDialog: {} }));
vi.mock("vuetify/components/VExpansionPanel", () => ({ VExpansionPanel: {}, VExpansionPanelText: {}, VExpansionPanels: {} }));
vi.mock("vuetify/components/VList", () => ({ VList: {}, VListItem: {} }));
vi.mock("vuetify/components/VSkeletonLoader", () => ({ VSkeletonLoader: {} }));
vi.mock("vuetify/components/VTextField", () => ({ VTextField: {} }));
vi.mock("vuetify/components/VTextarea", () => ({ VTextarea: {} }));
vi.mock("vue", async (load) => ({ ...await load(), onMounted() {}, onUnmounted() {}, useSSRContext: () => ({ modules: new Set() }) }));
vi.mock("vue-router", () => ({
  useRoute: () => navigation.route,
  useRouter: () => ({ push: vi.fn() })
}));
vi.mock("@jskit-ai/connectors-web/client", () => ({ IntegrationConfigurationFields: {} }));
vi.mock("@/components/common/Vibe64AsyncModuleState.vue", () => ({ default: {} }));
vi.mock("@/components/studio/GoogleAdsSearchPanel.vue", () => ({ default: {} }));
vi.mock("@/components/studio/PaymentConfigurationPanel.vue", () => ({ default: {} }));
vi.mock("@/lib/browserLocalStorage.js", () => ({
  readLocalStorageJson: (_key, fallback) => fallback, writeLocalStorageJson() {}, writeRecentLocalStorageJson() {}
}));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => ref("shop") }));
vi.mock("@/composables/useVibe64Integrations.js", () => ({ useVibe64Integrations: () => ({
  stagingReleaseId: ref(""), connection: ref(null), verificationInput: ref({}), dirty: ref(false),
  refreshConnection: vi.fn(),
  configuration: ref({ registrations: { google: { callbackUrlRef: "env:GOOGLE_CALLBACK" } }, integrations: {
    calendar: { provider: "google-calendar", authentication: { method: "oauth2", registrationRef: "google" } }
  } })
}) }));
import IntegrationsPanel from "@/components/studio/IntegrationsPanel.vue";
import { runInShellContext } from "./helpers/shellContext.js";

it("does not replay URL selection when unrelated dashboard context refreshes", async () => {
  navigation.route.query = { integration: "calendar", integrationEnvironment: "staging" };
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", stagingIntegrationsApiPath: "/staging" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.environment.value).toBe("staging");
    form.selectIntegration("calendar", "development");
    await nextTick();
    props.dashboardContext = { ...props.dashboardContext, stagingPublicUrl: "https://fixture.example" };
    await nextTick();
    expect(form.environment.value).toBe("development");
    expect(form.selectedId.value).toBe("calendar");
    props.dashboardContext.sessionId = "session-2";
    await nextTick();
    expect(form.environment.value).toBe("development");
  } finally { scope.stop(); }
});

it("reveals a requested integration once its detail renders, including repeated selection, without moving focus", async () => {
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", active: true } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  const detail = { scrollIntoView: vi.fn(), focus: vi.fn() };
  try {
    await nextTick();
    expect(detail.scrollIntoView).not.toHaveBeenCalled();
    form.integrationDetail.value = detail;
    await nextTick();
    expect(detail.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start", inline: "nearest", behavior: "instant" });
    form.connection.value = { status: "pending" };
    form.configuration.value = JSON.parse(JSON.stringify(form.configuration.value));
    await nextTick();
    expect(detail.scrollIntoView).toHaveBeenCalledTimes(1);
    form.selectIntegration("calendar");
    await nextTick();
    expect(detail.scrollIntoView).toHaveBeenCalledTimes(2);
    expect(form.refreshConnection).toHaveBeenCalledOnce();
    expect(detail.focus).not.toHaveBeenCalled();
  } finally { scope.stop(); }
});

it("defers reveal while inactive and cancels it when the session, environment or selection changes", async () => {
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", active: false } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  const detail = { scrollIntoView: vi.fn() };
  try {
    form.integrationDetail.value = detail;
    await nextTick();
    expect(detail.scrollIntoView).not.toHaveBeenCalled();
    props.dashboardContext.active = true;
    await nextTick();
    expect(detail.scrollIntoView).toHaveBeenCalledOnce();
    detail.scrollIntoView.mockClear();

    for (const change of [
      () => { form.selectedId.value = "missing"; },
      () => { props.dashboardContext.sessionId = "session-2"; },
      () => { form.environment.value = "staging"; }
    ]) {
      form.integrationDetail.value = null;
      form.selectIntegration("calendar");
      change();
      await nextTick();
      form.integrationDetail.value = detail;
      await nextTick();
      expect(detail.scrollIntoView).not.toHaveBeenCalled();
    }

    form.selectIntegration("missing");
    await nextTick();
    expect(detail.scrollIntoView).not.toHaveBeenCalled();
    form.selectedId.value = "calendar";
    await nextTick();
    expect(detail.scrollIntoView).not.toHaveBeenCalled();
    form.integrationDetail.value = null;
    form.selectIntegration("calendar");
    scope.stop();
    form.integrationDetail.value = detail;
    await nextTick();
    expect(detail.scrollIntoView).not.toHaveBeenCalled();
  } finally { scope.stop(); }
});

it("updates the application callback suggestion without changing an explicit override or saved Env reference", async () => {
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", stagingPublicUrl: "https://person-shop.apps.example.test" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.callbackUrl.value).toBe("https://person-shop.apps.example.test/integrations/google/callback");
    props.dashboardContext.stagingPublicUrl = "https://shop.example";
    await nextTick();
    expect(form.callbackUrl.value).toBe("https://shop.example/integrations/google/callback");
    form.callbackUrl.value = "https://explicit.example/custom-callback";
    props.dashboardContext.stagingPublicUrl = "https://another.example";
    await nextTick();
    expect(form.callbackUrl.value).toBe("https://explicit.example/custom-callback");
    expect(form.registration.value.callbackUrlRef).toBe("env:GOOGLE_CALLBACK");
    form.callbackOverride.value = null;
    props.dashboardContext.stagingPublicUrl = "";
    await nextTick();
    expect(form.callbackUrl.value).toBe("");
    expect(form.registration.value.callbackUrlRef).toBe("env:GOOGLE_CALLBACK");
  } finally { scope.stop(); }
});

it("prepares MCP registration from the current project callback, region and permissions before credentials exist", async () => {
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", stagingPublicUrl: "https://person-shop.apps.example.test" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.clientRegistrationBody.value).toBe("");
    form.add(form.providers.find((provider) => provider.id === "amplitude"));
    await nextTick();
    expect(form.registration.value.clientId).toBe("");
    expect(form.clientRegistrationEndpoint.value).toBe("https://mcp.amplitude.com/register");
    const request = JSON.parse(form.clientRegistrationBody.value);
    expect(request).toEqual({
      client_name: "shop — Amplitude",
      redirect_uris: ["https://person-shop.apps.example.test/integrations/amplitude/callback"],
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      scope: "mcp:read offline_access"
    });
    form.selected.value.settings = { region: "eu" };
    form.selected.value.scopes = ["mcp:read", "mcp:write"];
    form.callbackUrl.value = "https://custom.example/assistant/callback";
    expect(form.clientRegistrationEndpoint.value).toBe("https://mcp.eu.amplitude.com/register");
    expect(JSON.parse(form.clientRegistrationBody.value)).toMatchObject({
      redirect_uris: ["https://custom.example/assistant/callback"], scope: "mcp:read mcp:write"
    });
    form.callbackUrl.value = "";
    expect(form.clientRegistrationBody.value).toBe("");
    form.add(form.providers.find((provider) => provider.id === "atlassian"));
    await nextTick();
    expect(form.clientRegistrationEndpoint.value).toBe("https://auth.atlassian.com/VCeDsk8ZHncYF1g234fKtc4lNipbBhu3/dcr/register");
    const atlassian = JSON.parse(form.clientRegistrationBody.value);
    expect(atlassian.redirect_uris).toEqual(["https://person-shop.apps.example.test/integrations/atlassian/callback"]);
    expect(atlassian.scope.split(" ")).toEqual(form.selected.value.scopes);
    expect(atlassian).not.toHaveProperty("client_secret");
    expect(form.registration.value.clientId).toBe("");
  } finally { scope.stop(); }
});

it("prepares Canva metadata from current fields without publishing it or including secrets", async () => {
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", stagingPublicUrl: "https://shop.example" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.clientMetadata.value).toBeNull();
    form.add(form.providers.find((provider) => provider.id === "canva"));
    await nextTick();
    expect(form.clientMetadata.value.json).toBe("");
    form.registration.value.clientId = "https://shop.example/oauth/canva.json";
    expect(JSON.parse(form.clientMetadata.value.json)).toEqual({
      client_id: "https://shop.example/oauth/canva.json", client_name: "Canva",
      redirect_uris: ["https://shop.example/integrations/canva/callback"],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: "none"
    });
    form.selected.value.displayName = "Design helper";
    form.callbackUrl.value = "https://custom.example/assistant/callback";
    expect(JSON.parse(form.clientMetadata.value.json)).toMatchObject({
      client_name: "Design helper", redirect_uris: ["https://custom.example/assistant/callback"]
    });
    form.registration.value.clientId = "http://insecure.example/client.json";
    expect(form.clientMetadata.value.json).toBe("");
    expect(form.clientMetadata.value.error).toContain("valid Client metadata URL");
  } finally { scope.stop(); }
});


it("hydrates staging navigation without a development session and follows Back/Forward environment selection", async () => {
  navigation.route.query = { integrationEnvironment: "staging", integration: "calendar" };
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "", stagingIntegrationsApiPath: "/staging/integrations" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.environment.value).toBe("staging");
    expect(form.selectedId.value).toBe("calendar");
    props.dashboardContext.sessionId = "session-1";
    navigation.route.query = { integrationEnvironment: "development", integrationSession: "session-1", integration: "calendar" };
    await nextTick();
    expect(form.environment.value).toBe("development");
    expect(form.selectedId.value).toBe("calendar");
    navigation.route.query = { integrationEnvironment: "staging", integration: "calendar" };
    await nextTick();
    expect(form.environment.value).toBe("staging");
    form.selectIntegration("calendar", "staging");
    expect(form.refreshConnection).toHaveBeenCalledOnce();
    navigation.route.query = { integrationSession: "foreign", integration: "missing" };
    await nextTick();
    expect(form.environment.value).toBe("staging");
    expect(form.selectedId.value).toBe("calendar");
  } finally { scope.stop(); }
});

it("applies a staging link when its host API becomes available after mount", async () => {
  navigation.route.query = { integrationEnvironment: "staging", integration: "calendar" };
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.environment.value).toBe("development");
    expect(form.selectedId.value).toBe("");
    props.dashboardContext.stagingIntegrationsApiPath = "/staging/integrations";
    await nextTick();
    expect(form.environment.value).toBe("staging");
    expect(form.selectedId.value).toBe("calendar");
  } finally { scope.stop(); }
});

it("opens Development Env, or the Staging Env card itself on the host's Staging page", async () => {
  const scope = effectScope();
  const props = reactive({ dashboardContext: { sessionId: "session-1", stagingIntegrationsApiPath: "/staging/integrations" } });
  const form = runInShellContext(() => scope.run(() => IntegrationsPanel.setup(props, { expose() {} }))).result;
  try {
    expect(form.envPage.value).toEqual({ path: "/app/project/shop/dashboard/env" });
    form.environment.value = "staging";
    await nextTick();
    // The Staging page holds more than Staging Env: without its card's anchor the link lands at the page's top.
    expect(form.envPage.value).toEqual({ hash: "#staging-env", path: "/app/project/shop/dashboard/staging" });
  } finally { scope.stop(); }
});
