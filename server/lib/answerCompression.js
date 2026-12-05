import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);
// Below this an answer gains too little for the encoding's own cost and header.
const MIN_COMPRESSED_BYTES = 1024;
const TEXT_TYPE = /^(?:text\/|application\/(?:[\w.+-]+\+)?(?:json|javascript|xml))/iu;
// JSKIT's kernel writes the app's environment into every HTML page in an onSend hook of its own
// (registerAppEnvironmentPage), which createInstalledRuntime registers after this one and which reads the payload as
// text: a page encoded here would leave as its gzip bytes rewritten as UTF-8, which no browser can decode.
const PAGE_TYPE = /^text\/html\b/iu;

/** Whether the request's Accept-Encoding takes gzip (or `*`) at a quality above zero. */
function acceptsGzip(header = "") {
  let accepted = false;
  for (const part of String(header).split(",")) {
    const [name, ...parameters] = part.trim().toLowerCase().split(";");
    if (name !== "gzip" && name !== "*") continue;
    const quality = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith("q="));
    const takes = !quality || Number(quality.slice(2)) > 0;
    if (name === "gzip") return takes;
    accepted = takes;
  }
  return accepted;
}

/**
 * Every text answer the server holds whole (JSON, script, plain text) of a kilobyte or more goes out gzip encoded to
 * a client that accepts it, encoded on libuv's thread pool rather than the event loop. A stream (a file, an event
 * stream, a Preview's forwarded answer), an answer already encoded, partial content, binary types and HTML pages,
 * which JSKIT rewrites after this hook, go out as they are here: the editor's page is compressed after that rewrite
 * (server/lib/spaFallback.js's registerPageAnswers). The build's own files are compressed when it is built
 * (tooling/release/precompress-assets.mjs).
 * @param {import("fastify").FastifyInstance} fastify
 */
function registerAnswerCompression(fastify) {
  fastify.addHook("onSend", async (request, reply, payload) => {
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
    if (reply.statusCode === 206 || reply.getHeader("content-encoding")) return payload;
    const type = String(reply.getHeader("content-type") || "");
    if (!TEXT_TYPE.test(type) || PAGE_TYPE.test(type)) return payload;
    // A cache between the two keeps one answer per encoding.
    const vary = String(reply.getHeader("vary") || "");
    if (!/(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/iu.test(vary)) reply.header("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    if (request.method === "HEAD" || Buffer.byteLength(payload) < MIN_COMPRESSED_BYTES) return payload;
    if (!acceptsGzip(request.headers["accept-encoding"])) return payload;
    const encoded = await compress(payload);
    reply.header("content-encoding", "gzip").removeHeader("content-length");
    return encoded;
  });
}

export { registerAnswerCompression };
