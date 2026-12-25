import { afterEach, expect, it, vi } from "vitest";
import { effectScope, nextTick, reactive, ref } from "vue";
import { useVibe64Integrations } from "@/composables/useVibe64Integrations.js";

const mocks = vi.hoisted(() => ({ resource: null, save: null, saveOptions: null, registrationOptions: null, setup: null,
  continuation: null }));
// Continue in chat after a verified setup: its requests, outside the setup command, which would announce a lost answer.
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({ request: (...args) => mocks.continuation(...args) })
}));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: () => mocks.resource
}));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    if (options.writeMethod === "PUT") mocks.saveOptions = options;
    if (options.placementSource === "vibe64.integrations.registration") mocks.registrationOptions = options;
    return reactive({ isRunning: false,
      run: options.writeMethod === "PUT" ? (...args) => mocks.save(...args) : (...args) => mocks.setup(...args) });
  }
}));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent: () => {} }));

const scopes = [];
let sequence = 0;
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  vi.unstubAllGlobals();
});
function payload(name) {
  return { baseHash: name, configuration: { schemaVersion: 1, integrations: Object.fromEntries(["calendar", "gmail", "gmail-2", "sheets", "docs"].map((id) => [id, {
    provider: "gmail", accountMode: "shared", authentication: { method: "oauth2", registrationRef: "google" }, scopes: ["https://www.googleapis.com/auth/gmail.readonly"]
  }])), registrations: { google: { source: "own", clientId: "fixture", clientSecretRef: "env:GOOGLE_SECRET", callbackUrlRef: "env:GOOGLE_CALLBACK" } }, extensions: { name } } };
}
function fixture() {
  mocks.resource = { data: ref(payload("first")), reload: vi.fn() };
  mocks.setup = vi.fn(async () => ({ status: "disconnected" }));
  mocks.continuation = vi.fn(async () => ({ ok: true }));
  const context = ref({ sessionId: "one", sessionsApiPath: `/projects/${++sequence}/sessions` });
  const scope = effectScope();
  scopes.push(scope);
  const selected = ref("");
  return { context, selected, model: scope.run(() => useVibe64Integrations(context, selected)) };
}

it("refreshing a mounted connection supersedes a busy response and only follows it with one status read", async () => {
  const { selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  const old = Promise.withResolvers();
  mocks.setup.mockReset();
  mocks.setup.mockImplementationOnce(() => {
    model.setupCommand.isRunning = true;
    return old.promise.finally(() => { model.setupCommand.isRunning = false; });
  });
  mocks.setup.mockResolvedValue({ status: "pending", attemptId: "new-consent", authorizationUrl: "https://provider.invalid/consent" });
  const working = model.runSetup("connect");
  model.refreshConnection();
  model.refreshConnection();
  await nextTick();
  expect(mocks.setup).toHaveBeenCalledTimes(1);
  expect(model.connection.value).toBeNull();
  old.resolve({ status: "connected", accountLabel: "Old response" });
  await working;
  await nextTick();
  expect(mocks.setup.mock.calls.map(([request]) => request.body.operation)).toEqual(["connect", "status"]);
  expect(model.connection.value).toMatchObject({ status: "pending", attemptId: "new-consent" });
  expect(model.connectionError.value).toBe("");
});

it("an explicit refresh clears stale status, preserves drafts and reports failure without repeated commands", async () => {
  const { selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  const configuration = JSON.stringify(model.configuration.value);
  mocks.setup.mockReset();
  mocks.setup.mockRejectedValue(new Error("Status unavailable"));
  model.connection.value = { status: "connected", accountLabel: "Stale" };
  model.refreshConnection();
  await nextTick();
  await nextTick();
  expect(model.connection.value).toBeNull();
  expect(model.connectionError.value).toBe("Status unavailable");
  expect(mocks.setup).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(model.configuration.value)).toBe(configuration);
  mocks.setup.mockClear();
  model.configuration.value.extensions.name = "draft";
  model.refreshConnection();
  await nextTick();
  expect(mocks.setup).not.toHaveBeenCalled();
  expect(model.configuration.value.extensions.name).toBe("draft");
});

it.each([false, true])("cancelling replacement consent rereads the old grant without reconnecting (status failure: %s)", async (statusFails) => {
  const { selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  model.connection.value = { status: "pending", attemptId: "replacement-attempt" };
  mocks.setup.mockReset();
  mocks.setup.mockResolvedValueOnce({ status: "cancelled" });
  if (statusFails) mocks.setup.mockRejectedValueOnce(new Error("Status temporarily unavailable"));
  else mocks.setup.mockResolvedValueOnce({ status: "connected", accountLabel: "Existing mailbox" });

  await model.runSetup("cancel");

  expect(mocks.setup.mock.calls.map(([request]) => request.body)).toEqual([
    { operation: "cancel", attemptId: "replacement-attempt" }, { operation: "status" }
  ]);
  if (statusFails) {
    expect(model.connection.value).toEqual({ status: "cancelled" });
    expect(model.connectionError.value).toBe("Status temporarily unavailable");
    mocks.setup.mockResolvedValueOnce({ status: "connected", accountLabel: "Existing mailbox" });
    await model.runSetup("status");
  }
  expect(model.connection.value).toEqual({ status: "connected", accountLabel: "Existing mailbox" });
  expect(model.connectionError.value).toBe("");
  expect(mocks.setup.mock.calls.every(([request]) => ["cancel", "status"].includes(request.body.operation))).toBe(true);
});

it("failed key replacement rereads current credential status without completing a setup request", async () => {
  const { selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  const updated = payload("api-key");
  updated.configuration.integrations.calendar.authentication = { method: "api-key", secretRef: "env:KEY" };
  mocks.resource.data.value = updated;
  await nextTick();
  model.connection.value = { status: "connected", verifiedAt: "2026-09-11T00:00:00Z" };
  mocks.setup.mockReset();
  mocks.setup.mockRejectedValueOnce(new Error("Replacement key rejected"));
  mocks.setup.mockResolvedValueOnce({ status: "reconnect-required", verifiedAt: "2026-09-11T00:00:00Z" });
  await model.runSetup("connect");
  expect(mocks.setup.mock.calls.map(([request]) => request.body)).toEqual([
    { operation: "connect" }, { operation: "status" }
  ]);
  expect(model.connection.value.status).toBe("reconnect-required");
  expect(model.connectionError.value).toBe("Replacement key rejected");
});

it("returning from provider consent rechecks pending status and removes listeners on disposal", async () => {
  const browserWindow = new EventTarget();
  const browserDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", browserWindow);
  vi.stubGlobal("document", browserDocument);
  const { selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  model.connection.value = { status: "pending", attemptId: "attempt-one" };
  mocks.setup.mockClear();
  mocks.setup.mockResolvedValue({ status: "connected", grantedScopes: ["calendar.read"] });
  browserWindow.dispatchEvent(new Event("focus"));
  await nextTick();
  expect(mocks.setup).toHaveBeenCalledTimes(1);
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ body: { operation: "status" } }));
  expect(model.connection.value).toEqual({ status: "connected", grantedScopes: ["calendar.read"] });
  browserWindow.dispatchEvent(new Event("focus"));
  expect(mocks.setup).toHaveBeenCalledTimes(1);
  model.connection.value = { status: "pending" };
  browserDocument.visibilityState = "hidden";
  browserDocument.dispatchEvent(new Event("visibilitychange"));
  expect(mocks.setup).toHaveBeenCalledTimes(1);
  browserDocument.visibilityState = "visible";
  browserDocument.dispatchEvent(new Event("visibilitychange"));
  await nextTick();
  expect(mocks.setup).toHaveBeenCalledTimes(2);
  scopes.at(-1).stop();
  model.connection.value = { status: "pending" };
  browserWindow.dispatchEvent(new Event("focus"));
  browserDocument.dispatchEvent(new Event("visibilitychange"));
  expect(mocks.setup).toHaveBeenCalledTimes(2);
});

it("return checks preserve pending state on failure and cannot refresh an inactive or dirty session", async () => {
  const browserWindow = new EventTarget();
  vi.stubGlobal("window", browserWindow);
  const { context, selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  mocks.setup.mockClear();
  context.value.active = false;
  await nextTick();
  model.connection.value = { status: "pending", attemptId: "attempt-one" };
  browserWindow.dispatchEvent(new Event("focus"));
  expect(mocks.setup).not.toHaveBeenCalled();
  context.value.active = true;
  await nextTick();
  mocks.setup.mockClear();
  model.connection.value = { status: "pending", attemptId: "attempt-one" };
  model.configuration.value.extensions.name = "unsaved";
  browserWindow.dispatchEvent(new Event("focus"));
  expect(mocks.setup).not.toHaveBeenCalled();
  model.configuration.value.extensions.name = "first";
  mocks.setup.mockRejectedValue(new Error("Connection check failed"));
  browserWindow.dispatchEvent(new Event("focus"));
  await nextTick();
  expect(model.connection.value).toEqual({ status: "pending", attemptId: "attempt-one" });
  expect(model.connectionError.value).toBe("Connection check failed");
});

it.each([false, true])("a previous account's late setup response cannot replace the selected account (failure=%s)", async (failure) => {
  const { selected, model } = fixture();
  selected.value = "gmail";
  await nextTick();
  let settle;
  mocks.setup.mockImplementationOnce(() => new Promise((resolve, reject) => { settle = failure ? reject : resolve; }));
  const connecting = model.runSetup("connect");
  mocks.setup.mockResolvedValue({ status: "connected", accountLabel: "support@example.test" });
  selected.value = "gmail-2";
  await nextTick();
  await nextTick();
  settle(failure ? new Error("Previous account failed") : { status: "connected", accountLabel: "business@example.test" });
  await connecting;
  expect(model.connection.value).toEqual({ status: "connected", accountLabel: "support@example.test" });
  expect(model.connectionError.value).toBe("");
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ path: expect.stringMatching(/\/gmail-2\/setup$/) }));
});

it("verification inputs are sent only on connect and stay outside configuration", async () => {
  const { selected, model } = fixture();
  selected.value = "sheets";
  await nextTick();
  model.verificationInput.value.spreadsheetId = "sheet-123";
  await model.runSetup("connect");
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({
    body: { operation: "connect", verificationInput: { spreadsheetId: "sheet-123" } }
  }));
  await model.runSetup("status");
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ body: { operation: "status" } }));
  expect(JSON.stringify(model.configuration.value)).not.toContain("sheet-123");
  expect(model.dirty.value).toBe(false);
});

it("verification drafts survive remount and remain isolated by integration and session", () => {
  const { context, selected, model } = fixture();
  selected.value = "sheets";
  model.verificationInput.value.spreadsheetId = "sheet-one";
  selected.value = "docs";
  expect(model.verificationInput.value).toEqual({});
  model.verificationInput.value.documentId = "doc-one";
  context.value.sessionId = "two";
  expect(model.verificationInput.value).toEqual({});
  context.value.sessionId = "one";
  expect(model.verificationInput.value).toEqual({ documentId: "doc-one" });
  selected.value = "sheets";
  expect(model.verificationInput.value).toEqual({ spreadsheetId: "sheet-one" });
  scopes.at(-1).stop();
  const scope = effectScope();
  scopes.push(scope);
  const restored = scope.run(() => useVibe64Integrations(context, selected));
  expect(restored.verificationInput.value).toEqual({ spreadsheetId: "sheet-one" });
});

it("a confirmed session switch clears the previous draft before accepting the new resource", async () => {
  const { context, model } = fixture();
  model.configuration.value.extensions.name = "draft";
  expect(model.dirty.value).toBe(true);
  context.value.sessionId = "two";
  expect(model.configuration.value).toBe(null);
  expect(model.dirty.value).toBe(false);
  mocks.resource.data.value = payload("second");
  await nextTick();
  expect(model.configuration.value.extensions.name).toBe("second");
  expect(model.changedElsewhere.value).toBe(false);
});

it("saving shows only a failure: the footer already says the configuration was saved", () => {
  fixture();
  expect(mocks.saveOptions.suppressSuccessMessage).toBe(true);
  expect(mocks.saveOptions.messages).toEqual({ error: "Integration configuration could not be saved." });
});

it("client registration shows only a failure: Client ID already shows the registered client", () => {
  fixture();
  expect(mocks.registrationOptions.suppressSuccessMessage).toBe(true);
  expect(mocks.registrationOptions.messages).toEqual({
    error: "Client registration did not finish. Check the provider and project Env before trying again."
  });
});

it("a busy save keeps the draft editable and allows retry without reloading", async () => {
  const { model } = fixture();
  model.configuration.value.extensions.name = "draft";
  mocks.save = vi.fn().mockRejectedValueOnce(Object.assign(new Error("Another assistant operation is starting. Try again in a moment."), {
    statusCode: 409, code: "vibe64_agent_write_mode_busy"
  })).mockResolvedValueOnce(payload("edited draft"));

  await model.save();

  expect(model.error.value).toBe("Another assistant operation is starting. Try again in a moment.");
  expect(model.configuration.value.extensions.name).toBe("draft");
  expect(model.dirty.value).toBe(true);
  expect(model.changedElsewhere.value).toBe(false);
  model.configuration.value.extensions.name = "edited draft";
  await model.save();
  expect(mocks.save).toHaveBeenCalledTimes(2);
  expect(mocks.save.mock.calls[1][0].body).toMatchObject({
    baseHash: "first", configuration: { extensions: { name: "edited draft" } }
  });
  expect(model.configuration.value.extensions.name).toBe("edited draft");
  expect(model.dirty.value).toBe(false);
  expect(model.error.value).toBe("");
  expect(mocks.resource.reload).not.toHaveBeenCalled();
});

it.each(["vibe64_source_editor_conflict", "vibe64_source_editor_file_exists"])("a save conflict retains the draft and requires reload (%s)", async (code) => {
  const { model } = fixture();
  model.configuration.value.extensions.name = "draft";
  mocks.save = vi.fn().mockRejectedValue(Object.assign(new Error("Configuration changed. Reload before saving."), {
    statusCode: 409, code
  }));

  await model.save();
  expect(model.configuration.value.extensions.name).toBe("draft");
  expect(model.changedElsewhere.value).toBe(true);
  await model.save();
  expect(mocks.save).toHaveBeenCalledTimes(1);

  mocks.resource.reload.mockResolvedValue({ data: payload("outside edit") });
  await model.discard();
  expect(model.configuration.value.extensions.name).toBe("outside edit");
  expect(model.changedElsewhere.value).toBe(false);
  expect(model.dirty.value).toBe(false);
});

it.each([false, true])("late save result from the previous session is ignored (failure=%s)", async (failure) => {
  const { context, model } = fixture();
  let settle;
  mocks.save = () => new Promise((resolve, reject) => { settle = failure ? reject : resolve; });
  model.configuration.value.extensions.name = "draft";
  const saving = model.save();
  context.value.sessionId = "two";
  mocks.resource.data.value = payload("second");
  await nextTick();
  settle(failure ? Object.assign(new Error("old conflict"), { statusCode: 409 }) : payload("old saved"));
  await saving;
  expect(model.configuration.value.extensions.name).toBe("second");
  expect(model.error.value).toBe("");
  expect(model.changedElsewhere.value).toBe(false);
});

it("late reload from a discarded previous-session draft cannot replace the current session", async () => {
  const { context, model } = fixture();
  let finish;
  mocks.resource.reload = () => new Promise((resolve) => { finish = resolve; });
  const discarding = model.discard();
  context.value.sessionId = "two";
  mocks.resource.data.value = payload("second");
  await nextTick();
  finish({ data: payload("old reload") });
  await discarding;
  expect(model.configuration.value.extensions.name).toBe("second");
});


it("returning to a session restores its draft and detects external changes", async () => {
  const { context, model } = fixture();
  model.configuration.value.extensions.name = "first draft";
  context.value.sessionId = "two";
  mocks.resource.data.value = payload("second");
  await nextTick();
  model.configuration.value.extensions.name = "second draft";
  context.value.sessionId = "one";
  expect(model.configuration.value.extensions.name).toBe("first draft");
  mocks.resource.data.value = payload("first changed elsewhere");
  await nextTick();
  expect(model.configuration.value.extensions.name).toBe("first draft");
  expect(model.changedElsewhere.value).toBe(true);
  context.value.sessionId = "two";
  mocks.resource.data.value = payload("second");
  await nextTick();
  expect(model.configuration.value.extensions.name).toBe("second draft");
  expect(model.changedElsewhere.value).toBe(false);
});

it("leaving and remounting preserves a draft without writing configuration", async () => {
  const { context, model } = fixture();
  model.configuration.value.extensions.name = "keep while in Env";
  scopes.at(-1).stop();
  const scope = effectScope();
  scopes.push(scope);
  const restored = scope.run(() => useVibe64Integrations(context, ref("")));
  expect(restored.configuration.value.extensions.name).toBe("keep while in Env");
  expect(restored.dirty.value).toBe(true);
  expect(restored.changedElsewhere.value).toBe(false);
});

it("staging isolates saved configuration and commands while restoring development drafts", async () => {
  const { context, selected, model } = fixture();
  model.configuration.value.extensions.name = "unsaved development";
  context.value = { ...context.value, integrationEnvironment: "staging", owner: true,
    sourceOperationsSuspended: true, stagingIntegrationsApiPath: "/projects/example/staging/integrations" };
  mocks.resource.data.value = { ...payload("published"), stagingReleaseId: "release-one", environment: "staging" };
  await nextTick();
  expect(model.configuration.value.extensions.name).toBe("published");
  selected.value = "calendar";
  await nextTick();
  mocks.setup.mockClear();
  await model.runSetup("connect");
  expect(mocks.setup).toHaveBeenCalledWith({ path: "/projects/example/staging/integrations/calendar/setup",
    body: { operation: "connect", stagingReleaseId: "release-one" } });
  mocks.save = vi.fn();
  model.configuration.value.extensions.name = "attempted staging edit";
  await model.save();
  expect(mocks.save).not.toHaveBeenCalled();
  // The form disables edits; reset this deliberate direct-state mutation.
  model.configuration.value.extensions.name = "published";
  context.value = { ...context.value, integrationEnvironment: "development", sourceOperationsSuspended: false };
  await nextTick();
  expect(model.configuration.value.extensions.name).toBe("unsaved development");
  expect(model.dirty.value).toBe(true);
  expect(model.stagingReleaseId.value).toBe("");
});

it("staging commands require an owner and ignore completions from a replaced release", async () => {
  const { context, selected, model } = fixture();
  context.value = { ...context.value, integrationEnvironment: "staging", owner: false,
    stagingIntegrationsApiPath: "/projects/other/staging/integrations" };
  mocks.resource.data.value = { ...payload("published"), stagingReleaseId: "release-one", environment: "staging" };
  selected.value = "calendar";
  await nextTick();
  mocks.setup.mockClear();
  await model.runSetup("connect");
  expect(mocks.setup).not.toHaveBeenCalled();
  context.value = { ...context.value, owner: true };
  let complete;
  mocks.setup.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  const pending = model.runSetup("connect");
  mocks.resource.data.value = { ...payload("published"), stagingReleaseId: "release-two", environment: "staging" };
  await nextTick();
  complete({ status: "connected", accountLabel: "old account" });
  await pending;
  expect(model.stagingReleaseId.value).toBe("release-two");
  expect(model.connection.value?.accountLabel).not.toBe("old account");
});

it("a new release removing the selected integration stops setup requests", async () => {
  const { context, selected, model } = fixture();
  context.value = { ...context.value, integrationEnvironment: "staging", owner: true,
    stagingIntegrationsApiPath: "/projects/removed/staging/integrations" };
  mocks.resource.data.value = { ...payload("published"), stagingReleaseId: "one", environment: "staging" };
  selected.value = "calendar";
  await nextTick();
  await model.runSetup("status");
  expect(mocks.setup).toHaveBeenCalled();
  mocks.setup.mockClear();
  const removed = payload("next");
  delete removed.configuration.integrations.calendar;
  mocks.resource.data.value = { ...removed, stagingReleaseId: "two", environment: "staging" };
  await nextTick();
  await nextTick();
  await model.runSetup("status");
  await model.runSetup("connect");
  expect(model.connection.value).toBe(null);
  expect(mocks.setup).not.toHaveBeenCalled();
  selected.value = "gmail";
  await nextTick();
  await model.runSetup("status");
  expect(mocks.setup).toHaveBeenLastCalledWith({ path: "/projects/removed/staging/integrations/gmail/setup",
    body: { operation: "status", stagingReleaseId: "two" } });
});

it("inherited object properties cannot select an integration or invoke setup", async () => {
  const { selected, model } = fixture();
  mocks.resource.data.value = payload("configured");
  await nextTick();
  mocks.setup.mockClear();
  for (const id of ["__proto__", "constructor", "toString"]) {
    selected.value = id;
    await nextTick();
    await model.runSetup("status");
    await model.runSetup("connect");
  }
  expect(mocks.setup).not.toHaveBeenCalled();
});


it("binds setup to the selected saved request and reloads the server conversation on completion", async () => {
  const { context, selected, model } = fixture();
  const refresh = vi.fn(async () => {});
  mocks.resource.data.value = payload("a".repeat(64));
  context.value.refreshConversation = refresh;
  context.value.integrationSetupRequest = { sessionId: "one", integrationId: "calendar", turnId: "000001", requestId: "b".repeat(64) };
  selected.value = "calendar";
  await nextTick();
  mocks.setup.mockClear();
  const decision = { outcome: "completed", requestId: "b".repeat(64), continuation: { status: "accepted" } };
  mocks.setup.mockResolvedValue({ status: "connected", integrationSetup: decision });
  await model.runSetup("connect");
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ body: {
    operation: "connect", setupRequest: { turnId: "000001", requestId: "b".repeat(64), configurationHash: "a".repeat(64) }
  } }));
  expect(refresh).toHaveBeenCalledTimes(1);
  // A later reconnection is account management, not another completion of this request.
  await model.runSetup("connect");
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ body: { operation: "connect" } }));
});

it.each([false, true])("resumes verified setup and preserves the connection when delivery is uncertain (uncertain=%s)", async (uncertain) => {
  const { context, selected, model } = fixture();
  context.value.refreshConversation = vi.fn(async () => {});
  context.value.integrationSetupRequest = {
    sessionId: "one", integrationId: "calendar", turnId: "000001", requestId: "b".repeat(64)
  };
  selected.value = "calendar";
  await nextTick();
  mocks.setup.mockClear();
  const decision = { outcome: "completed", requestId: "b".repeat(64), continuation: { status: "pending" } };
  mocks.setup.mockImplementation(async () => ({ status: "connected", integrationSetup: decision }));
  mocks.continuation.mockImplementation(async () => {
    if (uncertain) throw new Error("Delivery unconfirmed. Check again.");
    return { ok: true, integrationSetup: { ...decision, continuation: { status: "accepted" } } };
  });
  await model.runSetup("connect");
  expect(mocks.setup).toHaveBeenCalledTimes(1);
  expect(mocks.continuation).toHaveBeenCalledExactlyOnceWith(`${context.value.sessionsApiPath}/one/integration-setup/resume`, {
    method: "POST", body: { turnId: "000001", requestId: "b".repeat(64) }
  });
  expect(model.connection.value.status).toBe("connected");
  expect(model.connectionError.value).toBe(uncertain ? "Delivery unconfirmed. Check again." : "");
  expect(model.connection.value.integrationSetup.continuation.status).toBe(uncertain ? "pending" : "accepted");
  expect(context.value.refreshConversation).toHaveBeenCalledTimes(1);
});

/** A verified setup whose continuation in chat has not been accepted yet. */
async function verifiedSetupAwaitingContinuation() {
  const fixtureModel = fixture();
  fixtureModel.context.value.refreshConversation = vi.fn(async () => {});
  fixtureModel.context.value.integrationSetupRequest = {
    sessionId: "one", integrationId: "calendar", turnId: "000001", requestId: "b".repeat(64)
  };
  fixtureModel.selected.value = "calendar";
  await nextTick();
  const decision = { outcome: "completed", requestId: "b".repeat(64), continuation: { status: "pending" } };
  mocks.setup.mockImplementation(async () => ({ status: "connected", integrationSetup: decision }));
  return { ...fixtureModel, accepted: { ...decision, continuation: { status: "accepted" } } };
}

// The continuation waits for the session's workspace setup, so the server answers within two seconds that it is
// resuming while it goes on.
it("follows a held continuation with the same request until its outcome", async () => {
  const { context, model, accepted } = await verifiedSetupAwaitingContinuation();
  mocks.continuation.mockResolvedValueOnce({ ok: true, resuming: true, sessionId: "one", turnId: "000001", waitingFor: "workspace-setup" })
    .mockResolvedValueOnce({ ok: true, integrationSetup: accepted });
  await model.runSetup("connect");
  expect(mocks.continuation).toHaveBeenCalledTimes(2);
  expect(mocks.continuation.mock.calls[1]).toEqual([`${context.value.sessionsApiPath}/one/integration-setup/resume`, {
    method: "POST", body: { turnId: "000001", requestId: "b".repeat(64) }
  }]);
  expect(model.connection.value.integrationSetup.continuation.status).toBe("accepted");
  expect(model.connectionError.value).toBe("");
});

it.each([0, 502, 504])("repeats a continuation whose answer was lost with status %s, and never shows that failure", async (status) => {
  const { model, accepted } = await verifiedSetupAwaitingContinuation();
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    mocks.continuation.mockRejectedValueOnce(Object.assign(new Error(`Request failed with status ${status}.`), { status }))
      .mockResolvedValueOnce({ ok: true, integrationSetup: accepted });
    const running = model.runSetup("connect");
    await vi.advanceTimersByTimeAsync(5_000);
    await running;
    expect(mocks.continuation).toHaveBeenCalledTimes(2);
    expect(model.connection.value.integrationSetup.continuation.status).toBe("accepted");
    expect(model.connectionError.value).toBe("");
  } finally {
    vi.useRealTimers();
  }
});

it("does not attach another session's, slot's or staging request to application commands", async () => {
  const { context, selected, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  for (const request of [
    { sessionId: "other", integrationId: "calendar", turnId: "000001", requestId: "b".repeat(64) },
    { sessionId: "one", integrationId: "gmail", turnId: "000001", requestId: "b".repeat(64) },
    { sessionId: "one", integrationId: "calendar", turnId: ["000001"], requestId: "b".repeat(64) }
  ]) {
    context.value.integrationSetupRequest = request;
    await nextTick();
    mocks.setup.mockClear();
    await model.runSetup("connect");
    expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ body: { operation: "connect" } }));
  }
  context.value = { ...context.value, integrationEnvironment: "staging", owner: true,
    stagingIntegrationsApiPath: "/projects/example/staging/integrations",
    integrationSetupRequest: { sessionId: "one", integrationId: "calendar", turnId: "000001", requestId: "b".repeat(64) } };
  mocks.resource.data.value = { ...payload("published"), stagingReleaseId: "release-one", environment: "staging" };
  await nextTick();
  mocks.setup.mockClear();
  await model.runSetup("connect");
  expect(mocks.setup).toHaveBeenLastCalledWith(expect.objectContaining({ body: { operation: "connect", stagingReleaseId: "release-one" } }));

});


it("Analytics public configuration never starts a connection command", async () => {
  const { selected, model } = fixture();
  const updated = payload("analytics");
  updated.configuration.integrations.analytics = {
    provider: "google-analytics", accountMode: "shared", scopes: [],
    authentication: { method: "none" }, settings: { measurementId: "G-ABC1234567" }
  };
  mocks.resource.data.value = updated;
  await nextTick();
  mocks.setup.mockClear();
  selected.value = "analytics";
  await nextTick();
  for (const operation of ["status", "connect", "disconnect", "cancel"]) await model.runSetup(operation);
  expect(mocks.setup).not.toHaveBeenCalled();
  expect(model.connection.value).toBeNull();
  expect(model.configuration.value.integrations.analytics).toEqual(updated.configuration.integrations.analytics);
});


it("staging payment reviews are owner-only and tied to the staging release", async () => {
  const { context, selected, model } = fixture();
  const published = payload("payments");
  published.configuration.integrations.stripe = { provider: "stripe", accountMode: "shared", authentication: { method: "api-key", secretRef: "env:STRIPE_KEY" } };
  published.configuration.extensions.payments = { version: 1, environments: { live: { integrationId: "stripe", providerAccountId: "acct_fixture", webhookSecretRef: "env:WEBHOOK", returnUrlRef: "env:RETURN" } }, plans: {} };
  context.value = { ...context.value, integrationEnvironment: "staging", owner: false,
    sourceOperationsSuspended: true, stagingIntegrationsApiPath: "/projects/payments/staging/integrations" };
  mocks.resource.data.value = { ...published, stagingReleaseId: "one", environment: "staging" };
  selected.value = "stripe";
  await nextTick();
  mocks.setup.mockClear();
  await model.runPaymentOperation({ operation: "payments-preview", paymentEnvironment: "live" });
  expect(mocks.setup).not.toHaveBeenCalled();
  context.value = { ...context.value, owner: true };
  mocks.setup.mockResolvedValueOnce({ status: "payments", paymentEnvironment: "live", review: { reviewId: "review", pending: false, drift: [] } });
  await model.runPaymentOperation({ operation: "payments-preview", paymentEnvironment: "live" });
  expect(mocks.setup).toHaveBeenLastCalledWith({ path: "/projects/payments/staging/integrations/stripe/setup",
    body: { operation: "payments-preview", paymentEnvironment: "live", stagingReleaseId: "one" } });
  let complete;
  mocks.setup.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  const pending = model.runPaymentOperation({ operation: "payments-publish", paymentEnvironment: "live", reviewId: "review" });
  mocks.resource.data.value = { ...published, stagingReleaseId: "two", environment: "staging" };
  await nextTick();
  complete({ status: "payments", review: { reviewId: "obsolete" } });
  await pending;
  expect(model.paymentResult.value).toBeNull();
  mocks.setup.mockClear();
  await model.runPaymentOperation({ operation: "payments-publish", paymentEnvironment: "live", reviewId: "review" });
  expect(mocks.setup).not.toHaveBeenCalled();
});

it("says why a payment read was refused after the guidance, and keeps the catalogue write's wording alone", async () => {
  const { selected, model } = fixture();
  const published = payload("payments");
  published.configuration.integrations.stripe = { provider: "stripe", accountMode: "shared", authentication: { method: "api-key", secretRef: "env:STRIPE_KEY" } };
  published.configuration.extensions.payments = { version: 1, environments: { live: { integrationId: "stripe", providerAccountId: "acct_fixture", webhookSecretRef: "env:WEBHOOK", returnUrlRef: "env:RETURN" } }, plans: {} };
  mocks.resource.data.value = published;
  selected.value = "stripe";
  await nextTick();
  const inspect = "The application could not inspect payments. Check its payment command, configuration and Env, then retry.";
  const history = "Billing history could not load. Check the application's payment command and provider access, then use View billing history to retry.";
  mocks.setup.mockRejectedValueOnce(new Error("Stripe key rejected."));
  await model.runPaymentOperation({ operation: "payments-readiness", paymentEnvironment: "live" });
  expect(model.paymentError.value).toBe(`${inspect} Reason: Stripe key rejected.`);
  mocks.setup.mockRejectedValueOnce(new Error("Account not found."));
  await model.runPaymentOperation({ operation: "payments-history", paymentEnvironment: "live", subjectId: "customer-a", collection: "transactions" });
  expect(model.paymentError.value).toBe(`${history} Reason: Account not found.`);
  mocks.setup.mockRejectedValueOnce(new Error(""));
  await model.runPaymentOperation({ operation: "payments-readiness", paymentEnvironment: "live" });
  expect(model.paymentError.value).toBe(inspect);
  mocks.setup.mockResolvedValueOnce({ status: "payments", paymentEnvironment: "live", review: { reviewId: "review", pending: false, drift: [] } });
  await model.runPaymentOperation({ operation: "payments-preview", paymentEnvironment: "live" });
  mocks.setup.mockRejectedValueOnce(new Error("Provider timed out."));
  await model.runPaymentOperation({ operation: "payments-publish", paymentEnvironment: "live", reviewId: "review" });
  expect(model.paymentError.value).toBe("Applying the catalogue did not finish cleanly. Check the application's pending provider operation before applying again; changes may already exist.");
});

it.each(["inactive", "per-user", "suspended"])("connection refresh preserves the %s guard", async (unavailable) => {
  const { selected, context, model } = fixture();
  selected.value = "calendar";
  await nextTick();
  mocks.setup.mockClear();
  if (unavailable === "inactive") context.value.active = false;
  if (unavailable === "per-user") {
    const configuration = payload("per-user");
    configuration.configuration.integrations.calendar.accountMode = "per-user";
    mocks.resource.data.value = configuration;
  }
  if (unavailable === "suspended") context.value.sourceOperationsSuspended = true;
  model.refreshConnection();
  await nextTick();
  expect(mocks.setup).not.toHaveBeenCalled();
  expect(model.dirty.value).toBe(false);
});
