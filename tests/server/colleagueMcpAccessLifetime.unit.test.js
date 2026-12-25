import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createEventRuntime } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createWatchSources } from "../../packages/vibe64-colleague/src/server/watchSources.js";
import { createWatchReading } from "../../packages/vibe64-colleague/src/server/watchReading.js";
import { createColleagueMcp } from "../../packages/vibe64-colleague/src/server/mcp/colleagueMcp.js";
import { NO_PEOPLE_REMOVED, assertColleagueMcpHost } from "../../packages/vibe64-colleague/src/server/mcp/mcpHost.js";
import { ruleStartedAt } from "../../packages/vibe64-core/src/server/ruleStart.js";
import { TOKEN_IDLE_MS, createMcpAccessStore } from "../../packages/vibe64-colleague/src/server/mcp/mcpAccessStore.js";

// How long what acts through Colleague's MCP door lasts: a personal access token ends after 90 days unused (each use
// moves its end) unless it was made never to expire, and a person who stops being a member loses every grant and token
// they held, so adding the same login again restores none.

const DAY = 24 * 60 * 60 * 1000;
// A first run of this code long after the rule was written: more than 90 days after 24 Dec 2026, the day it was.
const FIRST_RUN = Date.parse("2027-06-01T00:00:00.000Z");
const ada = { key: "user:ada", username: "ada", displayName: "Ada" };
const grace = { key: "user:grace", username: "grace", displayName: "Grace" };
let root;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-lifetime-"));
});

after(() => rm(root, { recursive: true, force: true }));

const savedTokens = async store => JSON.parse(await readFile(store.file, "utf8")).tokens;

test("a personal access token unused for 90 days is refused, and each use within them moves its end", async () => {
  assert.equal(TOKEN_IDLE_MS, 90 * DAY);
  let clock = FIRST_RUN + 10 * DAY;
  const store = createMcpAccessStore({ systemRoot: path.join(root, "sliding"), now: () => clock });
  const created = await store.createToken(ada, "Laptop");
  assert.equal(created.expiresAt, new Date(clock + 90 * DAY).toISOString(), "its end is shown when it is made");
  clock += 80 * DAY;
  const used = await store.authenticate(created.token);
  assert.equal(used?.id, created.tokenId, "used within its 90 days, it works");
  clock += 89 * DAY;
  assert.ok(await store.authenticate(created.token), "169 days after it was made, 89 after its last use, it still works");
  assert.equal((await store.listFor(ada)).tokens[0].expiresAt, new Date(clock + 90 * DAY).toISOString(), "the use moved its end");
  clock += 90 * DAY + 1;
  assert.equal(await store.authenticate(created.token), null, "90 days unused, it is refused");
  assert.equal(await store.active({ kind: "token", id: created.tokenId }), false, "an open connection's next call is refused too");
  const [listed] = (await store.listFor(ada)).tokens;
  assert.deepEqual([listed.expired, listed.expiresAt], [true, new Date(clock - 1).toISOString()], "the page says it expired, and when");
  await store.close();
});

test("a personal access token made never to expire is never refused for being unused", async () => {
  let clock = FIRST_RUN + DAY;
  const store = createMcpAccessStore({ systemRoot: path.join(root, "never"), now: () => clock });
  const created = await store.createToken(ada, "Build server", { neverExpires: true });
  assert.equal(created.expiresAt, "");
  clock += 5 * 365 * DAY;
  assert.ok(await store.authenticate(created.token), "five years unused, it still works");
  assert.ok(await store.active({ kind: "token", id: created.tokenId }));
  const [listed] = (await store.listFor(ada)).tokens;
  assert.deepEqual([listed.expiresAt, listed.expired], ["", false]);
  assert.equal((await savedTokens(store))[0].neverExpires, true);
  await store.close();
});

test("a token stored before expiry began counts its 90 days from this editor's first run with the rule, however late", async () => {
  const token = `v64pat_${randomBytes(32).toString("base64url")}`;
  const stored = {
    version: 1,
    clients: [],
    grants: [],
    tokens: [{ tokenId: "3f2b8a7e-0000-4000-8000-000000000001", name: "Old", hash: createHash("sha256").update(token).digest("hex"),
      person: ada, createdAt: "2025-03-01T00:00:00.000Z", lastUsedAt: "" }]
  };
  /** An editor's store holding the old token, its clock at `clock`; the same name is the same editor, run again. */
  const editorAt = async (name, clock) => {
    const store = createMcpAccessStore({ systemRoot: path.join(root, name), now: () => clock });
    if (!await stat(store.file).catch(() => null)) {
      await mkdir(path.dirname(store.file), { recursive: true, mode: 0o700 });
      await writeFile(store.file, JSON.stringify(stored), { mode: 0o600 });
    }
    return store;
  };
  const first = await editorAt("old-first-run", FIRST_RUN);
  assert.ok(await first.authenticate(token), "on the first run, months after the rule was written, the old token still works");
  await first.close();

  // The first run only lists the token, so no use of it moves its end: only the rule's recorded start counts.
  for (const [name, laterDays, works] of [["old-89", 89, true], ["old-91", 91, false]]) {
    const firstRun = await editorAt(name, FIRST_RUN);
    assert.equal((await firstRun.listFor(ada)).tokens[0].expired, false);
    await firstRun.close();
    const later = await editorAt(name, FIRST_RUN + laterDays * DAY);
    assert.equal(Boolean(await later.authenticate(token)), works,
      `${laterDays} days after the recorded first run, the unused old token ${works ? "still works" : "is refused"}`);
    await later.close();
  }
});

test("the rule's start is written once: two first runs racing agree, and a damaged record starts it now without rewriting", async () => {
  const file = path.join(root, "rule-start", "started.json");
  const [one, two] = await Promise.all([ruleStartedAt(file, FIRST_RUN), ruleStartedAt(file, FIRST_RUN + DAY)]);
  assert.equal(one, two, "both callers answer the one time written");
  assert.ok([FIRST_RUN, FIRST_RUN + DAY].includes(one));
  assert.equal(await ruleStartedAt(file, FIRST_RUN + 400 * DAY), one, "a later run reads it, never moves it");
  const damaged = path.join(root, "rule-start", "damaged.json");
  await writeFile(damaged, "{", { mode: 0o600 });
  assert.equal(await ruleStartedAt(damaged, FIRST_RUN), FIRST_RUN);
  assert.equal(await readFile(damaged, "utf8"), "{", "the damaged record is left as it is");
});

test("a use moves the token's end at once, and is written to the file at most once a day", async () => {
  let clock = FIRST_RUN + DAY;
  const store = createMcpAccessStore({ systemRoot: path.join(root, "daily"), now: () => clock });
  const { token } = await store.createToken(ada, "Laptop");
  assert.ok(await store.authenticate(token));
  const first = new Date(clock).toISOString();
  assert.equal((await savedTokens(store))[0].lastUsedAt, first, "the first use is written");
  clock += 60 * 60 * 1000;
  assert.ok(await store.authenticate(token));
  assert.equal((await store.listFor(ada)).tokens[0].lastUsedAt, new Date(clock).toISOString(), "the page shows the latest use");
  assert.equal((await savedTokens(store))[0].lastUsedAt, first, "an hour later, the file is not rewritten");
  clock += DAY;
  assert.ok(await store.authenticate(token));
  assert.equal((await savedTokens(store))[0].lastUsedAt, new Date(clock).toISOString(), "a day later, it is");
  await store.close();
});

/** Colleague's MCP door with a host that reports former members through `forget`, which the test calls. */
function mcpWithHost(systemRoot) {
  const host = { forget: null, onFailure: null, stopped: false };
  const actions = createActionCatalogue();
  const mcp = createColleagueMcp({
    actions,
    watchReading: createWatchReading({ actions, watchSources: createWatchSources() }),
    watchSources: { list: () => [] },
    events: createEventRuntime(),
    personActionContext: async () => ({ surface: "app", channel: "internal" }),
    resolvePerson: async () => null,
    systemRoot,
    projectsListAction: "vibe64.project.projects.list",
    projectsListScope: () => "",
    secureRequests: Object.freeze({}),
    watchPeopleRemoved(forget, onFailure) {
      Object.assign(host, { forget, onFailure });
      return () => {
        host.stopped = true;
      };
    },
    logger: silentLogger
  });
  return { host, mcp };
}

/** An approved OAuth grant for a person: registration, the person's approval and the code exchange. */
async function grantFor(store, person) {
  const client = await store.registerClient({ clientName: "Claude Code", redirectUris: ["http://127.0.0.1:41000/callback"] });
  const verifier = randomBytes(32).toString("base64url");
  const requestId = store.openRequest({ clientId: client.clientId, clientName: client.clientName, redirectUri: "http://127.0.0.1:41000/callback",
    codeChallenge: createHash("sha256").update(verifier).digest("base64url"), resource: "", state: "s" });
  const { code } = store.answerRequest(requestId, person);
  return store.exchangeCode({ code, clientId: client.clientId, redirectUri: "http://127.0.0.1:41000/callback", codeVerifier: verifier });
}

test("a person who stops being a member loses every grant and token they held; adding the login again restores none", async () => {
  const { host, mcp } = mcpWithHost(path.join(root, "former-member"));
  assert.equal(typeof host.forget, "function", "Colleague listens to the host's news of former members from the start");
  const graceGrant = await grantFor(mcp.store, grace);
  const graceToken = await mcp.store.createToken(grace, "Grace's laptop", { neverExpires: true });
  const adaGrant = await grantFor(mcp.store, ada);
  const adaToken = await mcp.store.createToken(ada, "Ada's laptop");

  const dropped = await host.forget("grace");
  assert.deepEqual(dropped.sort(), [graceGrant.grantId, graceToken.tokenId].sort());
  assert.equal(await mcp.store.authenticate(graceGrant.accessToken), null, "her agent's access token is refused");
  assert.equal(await mcp.store.authenticate(graceToken.token), null, "her personal access token is refused, even one never to expire");
  assert.equal(await mcp.store.refresh({ refreshToken: graceGrant.refreshToken, clientId: "any" }), null, "her refresh token gets nothing");
  assert.deepEqual(await mcp.store.listFor(grace), { agents: [], tokens: [] }, "the login added again finds nothing restored");
  assert.ok(await mcp.store.authenticate(adaGrant.accessToken), "another person keeps their agents");
  assert.ok(await mcp.store.authenticate(adaToken.token), "and their tokens");
  assert.deepEqual(await host.forget("grace"), [], "a person with nothing left loses nothing more");
  assert.deepEqual(await host.forget(""), [], "no name names no one");

  await mcp.close();
  assert.equal(host.stopped, true, "closing stops listening to the host");
});

test("a host's watchPeopleRemoved is passed on when it is a function, refused when it is anything else, and a no-op locally", () => {
  const watchPeopleRemoved = () => () => {};
  assert.equal(assertColleagueMcpHost({ projectsListAction: "host.projects.list", watchPeopleRemoved }, () => "").watchPeopleRemoved,
    watchPeopleRemoved);
  assert.equal(assertColleagueMcpHost({ projectsListAction: "host.projects.list" }, () => "").watchPeopleRemoved, NO_PEOPLE_REMOVED);
  assert.equal(assertColleagueMcpHost(null, () => "shop").watchPeopleRemoved, NO_PEOPLE_REMOVED, "the standalone editor has no members");
  assert.throws(() => assertColleagueMcpHost({ projectsListAction: "host.projects.list", watchPeopleRemoved: "yes" }, () => ""),
    /watchPeopleRemoved/u);
});
