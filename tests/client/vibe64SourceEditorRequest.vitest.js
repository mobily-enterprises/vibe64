// A source editor answer of `ok: false` is a refusal that throws, with the server's message and code, so a refused
// save, create or rename is never treated as done.
import { configureHttpWebClient, getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { afterEach, describe, expect, it } from "vitest";
import { sourceEditorRequest } from "../../src/lib/vibe64SourceEditorRequest.js";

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

describe("sourceEditorRequest", () => {
  it("throws the refusal with its message and code", async () => {
    answering({ ok: false, error: "File changed on disk.", code: "file_changed" });
    const error = await sourceEditorRequest("/api/source/file", { method: "PUT" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("File changed on disk.");
    expect(error.code).toBe("file_changed");
  });

  it("throws a fallback message when the refusal names none", async () => {
    answering({ ok: false });
    await expect(sourceEditorRequest("/api/source/file")).rejects.toThrow("Source editor request failed.");
  });

  it("returns an accepted payload as it is and passes the request on", async () => {
    const payload = { ok: true, content: "x" };
    const calls = answering(payload);
    const options = { method: "GET" };
    await expect(sourceEditorRequest("/api/source/file", options)).resolves.toBe(payload);
    expect(calls).toEqual([{ url: "/api/source/file", options }]);
  });
});
