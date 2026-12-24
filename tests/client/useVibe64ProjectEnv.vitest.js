import { effectScope, nextTick, ref } from "vue";
import { describe, expect, it, vi } from "vitest";

const resources = vi.hoisted(() => []);
const commands = vi.hoisted(() => []);
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: (options) => {
    resources.push(options);
    return { data: { value: null }, isInitialLoading: { value: false }, loadError: { value: "" }, reload: async () => {} };
  }
}));
// JSKIT's useCommand as its useCommandCore runs one: a run while one is pending sends nothing and answers null, and a
// failed run calls onRunError, then shows its error through the command's feedback (`shown`) unless onRunError threw,
// and rethrows. Each request sent waits for the test's answer.
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    const command = {
      isRunning: false,
      options,
      requests: [],
      shown: [],
      async run(context = {}) {
        if (command.isRunning) return null;
        command.isRunning = true;
        const request = { context, ...Promise.withResolvers() };
        command.requests.push(request);
        try {
          return await request.promise;
        } catch (error) {
          if (options.onRunError) await options.onRunError(error, { context });
          command.shown.push(error.message);
          throw error;
        } finally {
          command.isRunning = false;
        }
      }
    };
    commands.push(command);
    return command;
  }
}));

const { useVibe64ProjectEnv } = await import("../../src/composables/useVibe64ProjectEnv.js");
const { VIBE64_ENV_SECRET_REVEAL_API_SUFFIX } = await import("../../src/lib/studioGateApi.js");

// Whether a realtime event reads the Env again: JSKIT's resource reads it for every event of its kind unless the
// resource's matches says otherwise.
function readsAgain(options, context) {
  const matches = options.realtime.matches || (() => true);
  return matches(context) === true;
}

describe("the Env panel's live reads", () => {
  it("reads the Env again on a change of its own project that can change its files, never for another project or a runtime opening", () => {
    const scope = effectScope();
    scope.run(() => useVibe64ProjectEnv({ projectSlug: ref("books"), selectedSessionId: ref("s1") }));
    const env = resources.at(-1);
    const change = (payload) => ({ event: "vibe64.project.changed", payload });

    expect(readsAgain(env, change({ projectSlug: "books" }))).toBe(true);
    expect(readsAgain(env, change({ projectSlug: "shop" }))).toBe(false);
    expect(readsAgain(env, change({ projectSlug: "books", reason: "a-host-change" })), "a reason it does not know").toBe(true);
    for (const reason of ["runtime-opened", "runtime-closed", "github-refreshed", "main-chat-approvals",
      "repository-workflow-settings"]) {
      expect(readsAgain(env, change({ projectSlug: "books", reason })), reason).toBe(false);
    }
    scope.stop();
  });
});

describe("the Env panel's secret reveal", () => {
  function envWithReveal() {
    const scope = effectScope();
    const selectedSessionId = ref("s1");
    const env = scope.run(() => useVibe64ProjectEnv({ projectSlug: ref("books"), selectedSessionId }));
    const reveal = commands.findLast((command) => command.options.apiSuffix === VIBE64_ENV_SECRET_REVEAL_API_SUFFIX);
    return { env, reveal, scope, selectedSessionId };
  }

  // The reveal command runs once at a time, so a Reveal pressed in the new Env waits for the read the switch left.
  it.each([
    ["a session switch", async ({ selectedSessionId }) => { selectedSessionId.value = "s2"; await nextTick(); }],
    ["Refresh", async ({ env }) => { await env.refresh(); }]
  ])("reveals a secret pressed after %s once the left read ends, and never shows that read's error", async (_name, leave) => {
    const context = envWithReveal();
    const { env, reveal, scope } = context;
    try {
      const left = env.revealSecret({ key: "DATABASE_URL" });
      await leave(context);
      expect(env.secretRevealBusyKey.value).toBe("");
      const next = env.revealSecret({ key: "DATABASE_URL" });
      expect(env.secretRevealBusyKey.value).toBe("DATABASE_URL");

      reveal.requests[0].reject(new Error("Env secret could not be revealed."));
      await expect(left).resolves.toBe(false);
      await vi.waitFor(() => expect(reveal.requests).toHaveLength(2));
      reveal.requests[1].resolve({ ok: true, value: "this Env's value" });
      await expect(next).resolves.toBe(true);
      expect(env.revealedSecrets.value).toEqual({ DATABASE_URL: "this Env's value" });
      expect(reveal.shown).toEqual([]);
    } finally {
      scope.stop();
    }
  });

  it("still shows a failed reveal of the Env on screen", async () => {
    const { env, reveal, scope } = envWithReveal();
    try {
      const pending = env.revealSecret({ key: "API_KEY" });
      reveal.requests[0].reject(new Error("Only the workspace owner can reveal secrets."));
      await expect(pending).rejects.toThrow("Only the workspace owner can reveal secrets.");
      expect(reveal.shown).toEqual(["Only the workspace owner can reveal secrets."]);
      expect(env.secretRevealBusyKey.value).toBe("");
    } finally {
      scope.stop();
    }
  });
});
