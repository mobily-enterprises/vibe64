// A recording's requests are read page by page, as the server pages them:
// Show more adds the next page, and a live recording reads newest first and
// keeps the rows already shown when new requests arrive.
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: (suffix) => `/api/app/demo${suffix}` }) }));
import { useVibe64UsageWeb } from "../../packages/vibe64-system-graph/src/client/usage/useVibe64UsageWeb.js";

const originalClient = getHttpWebClient();
afterEach(() => configureHttpWebClient(originalClient));

const requestRow = (number) => ({ id: `r_${String(number).padStart(6, "0")}`, method: "GET", path: `/api/items/${number}`, functionCount: 1, fileCount: 1, interaction: null });
const requestRows = (count, first = 1) => Array.from({ length: count }, (_, index) => requestRow(first + index));

// The server's requests read: offset cursors, newest first on request, and the total.
// Each page read is followed by one route-match read naming its rows' templates.
function serve(recorded) {
  const queries = [];
  const routeReads = [];
  configureHttpWebClient({
    async request(path, { query = {}, method, body } = {}) {
      if (method === "POST" && path.endsWith("/usage/routes")) {
        routeReads.push(body.requests.length);
        return { templates: body.requests.map(() => "") };
      }
      queries.push(query);
      const rows = query.order === "newest" ? [...recorded].reverse() : recorded;
      const offset = Number(query.cursor || 0);
      const end = offset + Number(query.limit);
      return { requests: rows.slice(offset, end), interactions: [], nextCursor: end < rows.length ? String(end) : null, total: rows.length };
    }
  });
  return { queries, routeReads };
}

const ids = (data) => data.requests.map((row) => row.id);
const filter = (values = {}) => ({ recordingId: "rec_aaaaaaaaaaaaaaaaaaaa", q: "", includeEmpty: false, newestFirst: false, ...values });

describe("recording requests", () => {
  it("shows the first 200 with the total, and Show more adds pages until every request is shown", async () => {
    const { queries, routeReads } = serve(requestRows(450));
    const { requests } = useVibe64UsageWeb({ sessionId: "s1" });
    await requests.run(filter());
    expect([requests.data.value.requests.length, requests.data.value.total, requests.data.value.nextCursor]).toEqual([200, 450, "200"]);
    expect(queries[0]).toEqual({ limit: 200 });
    await requests.more();
    await requests.more();
    expect(ids(requests.data.value)).toEqual(requestRows(450).map((row) => row.id));
    expect(requests.data.value.nextCursor).toBeNull();
    expect(await requests.more()).toBeNull();
    expect(queries).toHaveLength(3);
    expect(routeReads).toEqual([200, 200, 50]);
  });

  it("reads a live recording newest first and puts new requests on top of the rows shown", async () => {
    const recorded = requestRows(450);
    const { queries } = serve(recorded);
    const { requests } = useVibe64UsageWeb({ sessionId: "s1" });
    const live = filter({ newestFirst: true });
    await requests.run(live);
    expect(queries[0]).toEqual({ order: "newest", limit: 200 });
    expect(ids(requests.data.value).slice(0, 2)).toEqual(["r_000450", "r_000449"]);
    await requests.more();

    recorded.push(...requestRows(5, 451));
    await requests.refresh(live);
    const shown = ids(requests.data.value);
    expect(shown.slice(0, 6)).toEqual(["r_000455", "r_000454", "r_000453", "r_000452", "r_000451", "r_000450"]);
    expect([shown.length, new Set(shown).size, requests.data.value.total]).toEqual([405, 405, 455]);
    // The next page continues below the rows shown, without repeating them.
    await requests.more();
    expect(ids(requests.data.value)).toEqual([...recorded].reverse().map((row) => row.id));

    // More new requests than one page: the list starts again from the newest.
    recorded.push(...requestRows(300, 456));
    await requests.refresh(live);
    expect([ids(requests.data.value)[0], requests.data.value.requests.length, requests.data.value.nextCursor]).toEqual(["r_000755", 200, "200"]);
  });

  it("reads once more when asked to refresh while a read is under way, so the last requests are listed", async () => {
    const recorded = requestRows(3);
    const queries = [];
    let held = null;
    configureHttpWebClient({
      async request(path, { query = {}, method, body } = {}) {
        if (method === "POST") return { templates: body.requests.map(() => "") };
        queries.push(query);
        const rows = [...recorded].reverse();
        const answer = { requests: rows.slice(0, 200), interactions: [], nextCursor: null, total: rows.length };
        if (held) await held;
        return answer;
      }
    });
    const { requests } = useVibe64UsageWeb({ sessionId: "s1" });
    const live = filter({ newestFirst: true });
    await requests.run(live);
    let release;
    held = new Promise((resolve) => { release = resolve; });
    // The poll's read answers with what was recorded when it started...
    const polled = requests.refresh(live);
    // ...then the recording stops with two more requests, and its final
    // refreshes come while the poll's read is still under way.
    recorded.push(...requestRows(2, 4));
    const finals = [requests.refresh(live), requests.refresh(live)];
    held = null;
    release();
    await Promise.all([polled, ...finals]);
    expect(ids(requests.data.value)).toEqual(["r_000005", "r_000004", "r_000003", "r_000002", "r_000001"]);
    expect(queries).toHaveLength(3);
  });

  it("reads a request's own row with what it ran, to name it beyond the pages read", async () => {
    const reads = [];
    configureHttpWebClient({
      async request(path, { query = {} } = {}) {
        reads.push([path.split("/").pop(), query]);
        if (path.endsWith("/functions")) return { functions: [], total: 0, truncated: false };
        if (path.endsWith("/join")) return { joined: [], edges: [], subsystems: [] };
        return { requests: [requestRow(450)], interactions: [], nextCursor: null, total: 1 };
      }
    });
    const { result } = useVibe64UsageWeb({ sessionId: "s1" });
    await result.run({ recordingId: "rec_aaaaaaaaaaaaaaaaaaaa", requestId: "r_000450" });
    expect(result.data.value.request).toMatchObject({ id: "r_000450", path: "/api/items/450" });
    expect(reads).toContainEqual(["requests", { requestId: "r_000450", limit: 1 }]);
  });

  it("reads everything one click ran in one server read, which names the click and lists its requests", async () => {
    const reads = [];
    const click = { id: "i_0001", label: "button \"Add\"", kind: "click", componentFile: null };
    configureHttpWebClient({
      async request(path, { query = {} } = {}) {
        reads.push([path.replace(/^.*\/sessions\/s1\//u, ""), query]);
        if (path.endsWith("/functions")) return { functions: [], total: 0, truncated: false, requests: ["r_000003", "r_000004"], interaction: click };
        return { joined: [], edges: [], subsystems: [] };
      }
    });
    const { result } = useVibe64UsageWeb({ sessionId: "s1" });
    await result.run({ recordingId: "rec_aaaaaaaaaaaaaaaaaaaa", interactionId: "i_0001" });
    expect(reads.map(([path]) => path)).toEqual(["rec_aaaaaaaaaaaaaaaaaaaa/interactions/i_0001/functions", "usage/join"]);
    expect(reads[0][1]).toEqual({ limit: 1500 });
    expect(result.data.value).toMatchObject({ requestId: "", interactionId: "i_0001", request: null, interactions: [click], requestIds: ["r_000003", "r_000004"] });
  });

  it("drops a Show more page that was read for a list the view has since replaced", async () => {
    const recorded = requestRows(450);
    let holdMore = null;
    configureHttpWebClient({
      async request(path, { query = {}, method, body } = {}) {
        if (method === "POST") return { templates: body.requests.map(() => "") };
        const offset = Number(query.cursor || 0);
        const end = offset + Number(query.limit);
        const answer = { requests: recorded.slice(offset, end), interactions: [], nextCursor: end < recorded.length ? String(end) : null, total: recorded.length };
        if (query.cursor && holdMore) await holdMore;
        return answer;
      }
    });
    const { requests } = useVibe64UsageWeb({ sessionId: "s1" });
    await requests.run(filter());
    let release;
    holdMore = new Promise((resolve) => { release = resolve; });
    const adding = requests.more();
    // The search changes while the next page is on its way: that list replaces the one the page was read for.
    await requests.run(filter({ includeEmpty: true }));
    const replaced = requests.data.value;
    holdMore = null;
    release();
    expect(await adding).toBeNull();
    expect(requests.data.value).toBe(replaced);
    expect([requests.data.value.requests.length, requests.data.value.nextCursor]).toEqual([200, "200"]);
  });

  it("reads again from the start when the search or filter changed", async () => {
    serve(requestRows(450));
    const { requests } = useVibe64UsageWeb({ sessionId: "s1" });
    await requests.run(filter());
    await requests.more();
    await requests.refresh(filter({ includeEmpty: true }));
    expect([requests.data.value.requests.length, ids(requests.data.value)[0]]).toEqual([200, "r_000001"]);
  });
});
