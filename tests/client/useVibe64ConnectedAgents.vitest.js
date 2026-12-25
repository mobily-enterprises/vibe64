import { beforeEach, describe, expect, it, vi } from "vitest";

// The Connected agents page's requests, each answered by the test, and where the browser was sent.
const mocks = vi.hoisted(() => ({ requests: [], answer: null, left: [] }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({
    request: async (url, options = {}) => {
      mocks.requests.push({ url, method: options.method, body: options.body });
      return mocks.answer(url, options);
    }
  })
}));
vi.mock("@jskit-ai/shell-web/client/navigation/documentNavigation", () => ({
  leaveApp: (url, options) => mocks.left.push({ url, options })
}));

import { CONNECTED_AGENTS_API_PATH } from "@local/vibe64-colleague/shared/connected-agents";
import { useVibe64ConnectedAgents } from "../../src/composables/useVibe64ConnectedAgents.js";

const API = CONNECTED_AGENTS_API_PATH;

beforeEach(() => {
  mocks.requests = [];
  mocks.left = [];
});

describe("Connected agents page", () => {
  it("is loading until the first read of the lists has finished, a failed one included, and not again after", async () => {
    let release;
    mocks.answer = () => new Promise((resolve) => { release = resolve; });
    const page = useVibe64ConnectedAgents();
    expect(page.loading.value).toBe(true);
    const reading = page.load();
    expect(page.loading.value).toBe(true);
    release({ agents: [], tokens: [] });
    await reading;
    expect(page.loading.value).toBe(false);

    mocks.answer = () => { throw new Error("offline"); };
    const failed = useVibe64ConnectedAgents();
    await failed.load();
    expect(failed.loading.value).toBe(false);
    expect(failed.loadError.value).toBe("offline");
  });

  it("returns to the agent with the person's answer, replacing the page so Back cannot answer again", async () => {
    mocks.answer = (url, options) => options.method === "GET"
      ? { client: "Example agent" }
      : { ok: true, redirectTo: `https://agent.example/callback?approved=${options.body.approve}` };
    for (const approve of [true, false]) {
      mocks.left = [];
      const page = useVibe64ConnectedAgents({ requestId: () => "req 1" });
      await page.loadRequest();
      expect(mocks.requests.at(-1)).toEqual({ url: `${API}/requests?requestId=req%201`, method: "GET", body: undefined });
      expect(page.pending.value).toEqual({ requestId: "req 1", client: "Example agent" });

      await page.answer(approve);
      expect(mocks.requests.at(-1)).toEqual({ url: `${API}/requests`, method: "POST", body: { requestId: "req 1", approve } });
      expect(mocks.left).toEqual([{ url: `https://agent.example/callback?approved=${approve}`, options: { replace: true } }]);
      expect(page.pending.value).toBeNull();
      expect(page.busy.value).toBe("");
    }
  });

  it("says a sign-in request has ended, and keeps the person on the page when their answer is refused", async () => {
    mocks.answer = (url, options) => {
      if (options.method === "GET") return { client: "Example agent" };
      throw new Error("This sign-in request has expired.");
    };
    const page = useVibe64ConnectedAgents({ requestId: () => "req-1" });
    await page.loadRequest();
    await page.answer(true);
    expect(page.pendingError.value).toBe("This sign-in request has expired.");
    expect(mocks.left).toEqual([]);
    expect(page.busy.value).toBe("");
  });

  it("revokes an agent and lists again, and says so when the revoke is refused", async () => {
    let agents = [{ grantId: "g1", client: "Example agent" }];
    mocks.answer = (url, options) => {
      if (options.method === "GET") return { agents, tokens: [] };
      if (url.endsWith("/revoke")) agents = agents.filter((agent) => agent.grantId !== options.body.grantId);
      return { ok: true };
    };
    const page = useVibe64ConnectedAgents();
    await page.load();
    expect(page.agents.value).toHaveLength(1);
    await page.revoke("g1");
    expect(mocks.requests.at(-2)).toEqual({ url: `${API}/revoke`, method: "POST", body: { grantId: "g1" } });
    expect(page.agents.value).toEqual([]);
    expect(page.busy.value).toBe("");

    mocks.answer = () => { throw new Error(""); };
    await page.revoke("g2");
    expect(page.loadError.value).toBe("The agent was not revoked. Try again.");
  });

  it("shows a new token once, and forgets it when that token is revoked", async () => {
    let tokens = [];
    mocks.answer = (url, options) => {
      if (options.method === "GET") return { agents: [], tokens };
      if (url.endsWith("/tokens")) {
        tokens = [{ tokenId: "t1", name: options.body.name }];
        return { tokenId: "t1", token: "shown-once-token" };
      }
      tokens = tokens.filter((token) => token.tokenId !== options.body.tokenId);
      return { ok: true };
    };
    const page = useVibe64ConnectedAgents();
    await page.createToken("Laptop");
    expect(mocks.requests[0]).toEqual({ url: `${API}/tokens`, method: "POST", body: { name: "Laptop" } });
    expect(page.created.value).toEqual({ tokenId: "t1", token: "shown-once-token" });
    expect(page.tokens.value).toEqual([{ tokenId: "t1", name: "Laptop" }]);

    await page.revokeToken("other");
    expect(page.created.value).toEqual({ tokenId: "t1", token: "shown-once-token" });
    await page.revokeToken("t1");
    expect(mocks.requests.at(-2)).toEqual({ url: `${API}/tokens/revoke`, method: "POST", body: { tokenId: "t1" } });
    expect(page.created.value).toBeNull();
    expect(page.tokens.value).toEqual([]);
    expect(page.busy.value).toBe("");
  });
});
