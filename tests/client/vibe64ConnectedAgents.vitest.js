import { readFile } from "node:fs/promises";
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ route: null, request: null, leaveApp: null, clipboard: null, use: null }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({ request: (...args) => mocks.request(...args) })
}));
vi.mock("@jskit-ai/shell-web/client/navigation/documentNavigation", () => ({ leaveApp: (...args) => mocks.leaveApp(...args) }));
vi.mock("@/lib/clipboard.js", () => ({ writeClipboardText: (...args) => mocks.clipboard(...args) }));
// The page's real state, with one addition: before the page is rendered, the test uses it as the person would, through
// the handlers its buttons call (the page, once mounted, first loads the list and the sign-in request).
vi.mock("@/composables/useVibe64ConnectedAgents.js", async (original) => {
  const { useVibe64ConnectedAgents } = await original();
  const { getCurrentInstance, onServerPrefetch } = await import("vue");
  return {
    useVibe64ConnectedAgents(options) {
      const state = useVibe64ConnectedAgents(options);
      const instance = getCurrentInstance();
      onServerPrefetch(async () => {
        await Promise.all([state.load(), state.loadRequest()]);
        await mocks.use?.(instance.setupState);
      });
      return state;
    }
  };
});

import ConnectedAgents from "../../src/components/studio/Vibe64ConnectedAgents.vue";

// The Connected agents page as the person uses it: an agent's sign-in to approve or decline, the agents that act for
// them with Revoke, and personal access tokens. Each test uses the page, then reads what it shows.

const API = "/api/vibe64/colleague/agents";

async function render(use = null, props = {}) {
  mocks.use = use;
  const app = createSSRApp({ render: () => h(ConnectedAgents, props) });
  app.use(createVuetify({ ssr: true }));
  return renderToString(app);
}
// A handler that starts work without returning it (Create token): every request it makes has been answered.
const settled = () => new Promise((resolve) => setImmediate(resolve));
const text = (html) => html.replace(/<[^>]*>/gu, " ").replace(/&#39;/gu, "'").replace(/\s+/gu, " ");

let answers;
beforeEach(() => {
  mocks.route = { query: {} };
  answers = {
    [`GET ${API}`]: () => ({ agents: [], tokens: [] }),
    [`GET ${API}/requests?requestId=r1`]: () => ({ clientName: "Claude Code", redirectHost: "localhost:3000" })
  };
  mocks.request = vi.fn(async (path, { method, body } = {}) => {
    const answer = answers[`${method} ${path}`];
    if (!answer) throw new Error(`No answer for ${method} ${path}`);
    return answer(body);
  });
  mocks.leaveApp = vi.fn();
  // The page clipboard answers true once the text is on it.
  mocks.clipboard = vi.fn(async () => true);
});

describe("an agent's sign-in waiting for the person", () => {
  it("a failed Approve says why, in place of the buttons that can no longer answer", async () => {
    mocks.route = { query: { request: "r1" } };
    answers[`POST ${API}/requests`] = () => {
      throw new Error("");
    };
    const html = await render((page) => page.answer(true));
    expect(html).toContain('data-test="connected-agents-approval"');
    expect(html).not.toContain('data-test="connected-agents-approve"');
    expect(text(html)).toContain("This sign-in request has ended");
    expect(text(html)).toContain("Your answer was not recorded. Start the agent's sign-in again.");
    expect(mocks.leaveApp).not.toHaveBeenCalled();
  });

  it("an answer recorded returns the browser to the agent, replacing this page in its history", async () => {
    mocks.route = { query: { request: "r1" } };
    answers[`POST ${API}/requests`] = (body) => ({ redirectTo: `http://localhost:3000/callback?approve=${body.approve}` });
    const html = await render((page) => page.answer(false));
    expect(mocks.request).toHaveBeenCalledWith(`${API}/requests`, { method: "POST", body: { requestId: "r1", approve: false } });
    expect(mocks.leaveApp).toHaveBeenCalledWith("http://localhost:3000/callback?approve=false", { replace: true });
    expect(html).not.toContain('data-test="connected-agents-approval"');
  });

  it("asks with Approve and Decline, and warns when the agent signs in from anywhere but this computer", async () => {
    mocks.route = { query: { request: "r1" } };
    const shown = async (redirectHost) => {
      answers[`GET ${API}/requests?requestId=r1`] = () => ({ clientName: "Claude Code", redirectHost });
      return text(await render());
    };
    for (const local of ["localhost", "localhost:3000", "127.0.0.1", "127.0.0.1:43123", "[::1]", "[::1]:8080"]) {
      const page = await shown(local);
      expect(page).toContain("Claude Code wants to act for you in this workspace");
      expect(page).toContain("Approve");
      expect(page).toContain("Decline");
      expect(page, local).not.toContain("not on this computer");
    }
    for (const remote of ["agent.example.com", "localhost.example.com", "127.0.0.1.example.com", "evil.test:3000"]) {
      expect(await shown(remote), remote).toContain(`This agent runs at ${remote}, not on this computer.`);
    }
  });

  it("shows no approval card, nor asks for the request, where a host embeds the page with approvals off", async () => {
    mocks.route = { query: { request: "r1" } };
    const html = await render(null, { approvals: false });
    expect(html).not.toContain('data-test="connected-agents-approval"');
    expect(mocks.request.mock.calls.map(([path]) => path)).toEqual([API]);
  });
});

describe("the agents that act for the person", () => {
  it("Revoke ends an agent's access and reads the list again", async () => {
    let listed = [{ grantId: "g1", clientName: "Claude Code", createdAt: null, lastUsedAt: null }];
    answers[`GET ${API}`] = () => ({ agents: listed, tokens: [] });
    answers[`POST ${API}/revoke`] = () => {
      listed = [];
      return { ok: true };
    };
    expect(text(await render())).toContain("Claude Code");
    const html = await render((page) => page.revoke("g1"));
    expect(mocks.request).toHaveBeenCalledWith(`${API}/revoke`, { method: "POST", body: { grantId: "g1" } });
    expect(html).not.toContain('data-test="connected-agents-list"');
    expect(text(html)).toContain("No agent acts for you yet.");
  });

  it("Copy copies the command that connects Claude Code and says so", async () => {
    const html = await render((page) => page.copy(page.setupCommand, "command"));
    expect(mocks.clipboard).toHaveBeenCalledWith("claude mcp add --transport http vibe64 /mcp");
    expect(text(html)).toContain("Copied");
  });

  it("a copy the browser refuses says so beside its button, for the command and for a new token, never Copied", async () => {
    mocks.clipboard = vi.fn(async () => { throw new Error("Document is not focused."); });
    const command = text(await render((page) => page.copy(page.setupCommand, "command")));
    expect(command).not.toContain("Copied");
    expect(command).toContain("This browser would not copy. Select the command and copy it yourself.");

    answers[`POST ${API}/tokens`] = () => ({ token: "v64pat_secret", tokenId: "t1", name: "ci" });
    const token = text(await render(async (page) => {
      page.tokenName = "ci";
      page.create();
      await settled();
      await page.copy(page.created.token, "token");
    }));
    expect(mocks.clipboard).toHaveBeenLastCalledWith("v64pat_secret");
    expect(token).not.toContain("Copied");
    expect(token).toContain("This browser would not copy. Select the token and copy it yourself.");
  });
});

describe("while the lists are read, and when they cannot be", () => {
  it("says no token exists yet, once the lists are read and there are none", async () => {
    const html = text(await render());
    expect(html).toContain("No agent acts for you yet.");
    expect(html).toContain("No token has been created yet.");
    expect(html).not.toContain("Reading your connected agents");
  });

  it("offers Try again beside a failed read, without claiming that there are no agents or tokens", async () => {
    answers[`GET ${API}`] = () => {
      throw new Error("");
    };
    const html = await render();
    expect(text(html)).toContain("Your connected agents could not load.");
    expect(html).toContain('data-test="connected-agents-retry"');
    expect(text(html)).toContain("Try again");
    expect(text(html)).not.toContain("No agent acts for you yet.");
    expect(text(html)).not.toContain("No token has been created yet.");
  });

  it("Try again reads the lists again and shows what they hold", async () => {
    let failing = true;
    answers[`GET ${API}`] = () => {
      if (failing) throw new Error("");
      return { agents: [{ grantId: "g1", clientName: "Claude Code", createdAt: null, lastUsedAt: null }], tokens: [] };
    };
    const html = await render(async (page) => {
      failing = false;
      await page.load();
    });
    expect(text(html)).toContain("Claude Code");
    expect(html).not.toContain('data-test="connected-agents-retry"');
  });

  it("draws a placeholder for each list, not the empty lines, until the first read finishes", async () => {
    const source = await readFile(new URL("../../src/components/studio/Vibe64ConnectedAgents.vue", import.meta.url), "utf8");
    expect(source).toMatch(/<v-skeleton-loader v-if="loading"[^>]*Reading your connected agents/u);
    expect(source).toMatch(/<v-skeleton-loader v-if="loading"[^>]*Reading your tokens/u);
    expect(source).toContain('<v-list v-else-if="agents.length"');
  });
});

describe("personal access tokens", () => {
  it("a token that was not created keeps its typed name, so Create token can be pressed again", async () => {
    answers[`POST ${API}/tokens`] = () => {
      throw new Error("");
    };
    const html = await render(async (page) => {
      page.tokenName = "ci runner";
      page.create();
      await settled();
    });
    expect(text(html)).toContain("The token was not created. Try again.");
    expect(html).toContain('value="ci runner"');
  });

  it("a created token is shown once and clears the name; its Revoke ends it", async () => {
    let tokens = [];
    answers[`GET ${API}`] = () => ({ agents: [], tokens });
    answers[`POST ${API}/tokens`] = ({ name }) => {
      tokens = [{ tokenId: "t1", name, createdAt: null, lastUsedAt: null }];
      return { tokenId: "t1", token: "v64pat_secret" };
    };
    answers[`POST ${API}/tokens/revoke`] = () => {
      tokens = [];
      return { ok: true };
    };
    let html = await render(async (page) => {
      page.tokenName = "ci runner";
      page.create();
      await settled();
    });
    expect(mocks.request).toHaveBeenCalledWith(`${API}/tokens`, { method: "POST", body: { name: "ci runner" } });
    expect(html).toMatch(/data-test="orchestrator-token"[^>]*>v64pat_secret</u);
    expect(html).not.toContain('value="ci runner"');
    expect(text(html)).toContain("ci runner");
    html = await render((page) => page.revokeToken("t1"));
    expect(mocks.request).toHaveBeenCalledWith(`${API}/tokens/revoke`, { method: "POST", body: { tokenId: "t1" } });
    expect(text(html)).not.toContain("ci runner");
  });

  it("Never expires is sent only when chosen, and each token says when it expires, that it expired, or that it never does", async () => {
    const expiresAt = "2027-03-24T00:00:00.000Z";
    answers[`GET ${API}`] = () => ({ agents: [], tokens: [
      { tokenId: "t1", name: "laptop", createdAt: null, lastUsedAt: null, expiresAt, expired: false },
      { tokenId: "t2", name: "old runner", createdAt: null, lastUsedAt: null, expiresAt, expired: true },
      { tokenId: "t3", name: "build server", createdAt: null, lastUsedAt: null, expiresAt: "", expired: false }
    ] });
    answers[`POST ${API}/tokens`] = () => ({ tokenId: "t4", token: "v64pat_secret", expiresAt: "" });
    const html = text(await render(async (page) => {
      page.tokenName = "build server";
      page.neverExpires = true;
      page.create();
      await settled();
    }));
    expect(mocks.request).toHaveBeenCalledWith(`${API}/tokens`, { method: "POST", body: { name: "build server", neverExpires: true } });
    const day = new Date(expiresAt).toLocaleDateString();
    expect(html).toContain(`expires ${day} unless used`);
    expect(html).toContain(`expired ${day}`);
    expect(html).toContain("never expires");
    expect(html).toContain("after 90 days without being used");
  });
});
