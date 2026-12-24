// A Files API answer of `ok: false` (HTTP 200) is a refusal: it throws its message, so the Files page never reports
// a refused copy, move or delete as done.
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { afterEach, describe, expect, it } from "vitest";
import { fileAreaRequest, fileAreaUrl } from "../../src/lib/vibe64FileAreaRequest.js";

const originalClient = getHttpWebClient();
afterEach(() => configureHttpWebClient(originalClient));

function answering(answer) {
  const calls = [];
  configureHttpWebClient({
    async request(url, options) {
      calls.push({ url, options });
      return answer;
    }
  });
  return calls;
}

describe("fileAreaRequest", () => {
  it("throws the server's refusal message when it answers ok false", async () => {
    answering({ ok: false, error: "That name is taken." });
    await expect(fileAreaRequest("/api/files/copy", { method: "POST" })).rejects.toThrow("That name is taken.");
  });

  it("throws a fallback message when the refusal names none", async () => {
    answering({ ok: false });
    await expect(fileAreaRequest("/api/files/copy")).rejects.toThrow("File operation failed.");
  });

  it("sends the request as given and returns an accepted answer as it is", async () => {
    const answer = { ok: true, entries: [] };
    const calls = answering(answer);
    const options = { method: "DELETE" };
    await expect(fileAreaRequest("/api/files/file", options)).resolves.toBe(answer);
    expect(calls).toEqual([{ url: "/api/files/file", options }]);
  });

  it("accepts an answer that has no ok field", async () => {
    const answer = { entries: [1] };
    answering(answer);
    await expect(fileAreaRequest("/api/files/tree")).resolves.toBe(answer);
  });
});

describe("fileAreaUrl", () => {
  it("escapes the path and adds the query", () => {
    expect(fileAreaUrl("/api/files", "tree", "a b&c/d.txt", { limit: 20 }))
      .toBe("/api/files/tree?path=a+b%26c%2Fd.txt&limit=20");
  });

  it("builds an address with only the path", () => {
    expect(fileAreaUrl("/api/files", "download", "")).toBe("/api/files/download?path=");
  });
});
