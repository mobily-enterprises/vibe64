import fastifyStatic from "@fastify/static";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { API_BASE_PATH, matchesPathPrefix, normalizePathname, toRequestPathname } from "@jskit-ai/kernel/shared/surface/paths";

const SPA_INDEX_FILE = "index.html";
const STATIC_GLOBAL_UI_PATHS = Object.freeze([
  "/assets",
  "/favicon.svg",
  "/favicon.ico",
  "/robots.txt",
  "/manifest.webmanifest"
]);
// Vite writes under assets/ only files named by their content's hash, however the build splits them, and copies
// public/'s files beside index.html instead; so a file under assets/ never changes at its address, and browsers keep
// it for good. The page and every other file are kept only with a validator and asked about on each use (no-cache),
// so a plain reload after an update runs the new build and an unchanged one answers 304 with no body. The validator
// is a hash of what is sent, never @fastify/send's ETag and Last-Modified, which come from a file's size and date: an
// installation such as the Nix store dates every file 1970, so a changed file of the same size would match and the
// browser would keep the old one.
const HASHED_BUILD_FILES = "assets/";
const HASHED_BUILD_FILE_CACHE = Object.freeze({ maxAge: 365 * 24 * 60 * 60 * 1000, immutable: true });
const UNHASHED_FILE_CACHE = "no-cache";
const UNHASHED_FILE_SEND = Object.freeze({ cacheControl: false, etag: false, lastModified: false });
const PAGE_CACHE = "no-cache";
// Marks the reply that sends the page, which the page's onSend hook validates and compresses.
const SPA_PAGE = Symbol("vibe64.spaPage");
const brotli = promisify(brotliCompress);
const gzipPage = promisify(gzip);
// The page's encodings, by its validator: one entry per page an installation sends (a build's, per environment).
const encodedPages = new Map();
const ENCODED_PAGES_KEPT = 8;

function isApiPath(pathname) {
  return matchesPathPrefix(pathname, API_BASE_PATH);
}

function hasFileExtension(pathname) {
  return path.extname(normalizePathname(pathname)) !== "";
}

/**
 * A validator of these bytes, weak since one page or file is sent in several encodings.
 * @param {string | Buffer} bytes
 */
function contentValidator(bytes) {
  return `W/"${createHash("sha256").update(bytes).digest("base64url")}"`;
}

/** Whether If-None-Match names this validator, compared weakly as RFC 9110 says. */
function validatorMatches(ifNoneMatch, validator) {
  if (!ifNoneMatch) return false;
  const opaque = validator.replace(/^W\//u, "");
  return String(ifNoneMatch).split(",").some((tag) => {
    const named = tag.trim();
    return named === "*" || named.replace(/^W\//u, "") === opaque;
  });
}

/**
 * The encoding to send the page in: brotli, else gzip, whichever Accept-Encoding takes at a quality above zero.
 * @param {string} [header]
 * @returns {"br" | "gzip" | ""}
 */
function pageEncoding(header = "") {
  const qualities = new Map();
  for (const part of String(header).split(",")) {
    const [name, ...parameters] = part.trim().toLowerCase().split(";");
    const quality = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith("q="));
    qualities.set(name, quality ? Number(quality.slice(2)) : 1);
  }
  const takes = (name) => (qualities.has(name) ? qualities.get(name) : qualities.get("*") ?? 0) > 0;
  if (takes("br")) return "br";
  if (takes("gzip")) return "gzip";
  return "";
}

async function encodedPage(page, validator, encoding) {
  const key = `${validator} ${encoding}`;
  let encoded = encodedPages.get(key);
  if (!encoded) {
    const textParams = { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: page.length };
    encoded = encoding === "br" ? brotli(page, { params: textParams }) : gzipPage(page, { level: constants.Z_BEST_COMPRESSION });
    if (encodedPages.size >= ENCODED_PAGES_KEPT) encodedPages.delete(encodedPages.keys().next().value);
    encodedPages.set(key, encoded);
    encoded.catch(() => encodedPages.delete(key));
  }
  return encoded;
}

/**
 * The runtime's global UI paths plus the static files every surface serves.
 * @param {readonly string[]} runtimeGlobalUiPaths
 */
function buildGlobalUiPaths(runtimeGlobalUiPaths) {
  const paths = new Set(runtimeGlobalUiPaths);
  for (const staticPath of STATIC_GLOBAL_UI_PATHS) {
    paths.add(staticPath);
  }
  return [...paths];
}

function toStaticFilePath(pathname) {
  const normalizedPathname = normalizePathname(pathname);

  const relativePath = normalizedPathname.replace(/^\/+/, "");
  if (!relativePath || relativePath.endsWith("/")) {
    return "";
  }

  const normalizedRelativePath = path.posix.normalize(relativePath);
  if (
    !normalizedRelativePath ||
    normalizedRelativePath === "." ||
    normalizedRelativePath === ".." ||
    normalizedRelativePath.startsWith("../") ||
    normalizedRelativePath.includes("/../")
  ) {
    return "";
  }

  return normalizedRelativePath;
}

function canServeStaticFile(distRoot, relativePath) {
  if (!distRoot || !relativePath) {
    return false;
  }

  const normalizedDistRoot = path.resolve(distRoot);
  const resolvedPath = path.resolve(normalizedDistRoot, relativePath);
  if (!(resolvedPath === normalizedDistRoot || resolvedPath.startsWith(`${normalizedDistRoot}${path.sep}`))) {
    return false;
  }

  return existsSync(resolvedPath);
}

// The index each build root last served, kept while its file is unchanged: by its change time too, which every write
// moves and no tool sets back, since an update's page may have the old one's size and the Nix store's 1970 date, and a
// filesystem may give it the deleted page's inode.
const spaDocuments = new Map();

async function readSpaDocument(distRoot) {
  const file = path.resolve(distRoot, SPA_INDEX_FILE);
  const stats = await stat(file, { bigint: true });
  const identity = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  const cached = spaDocuments.get(file);
  if (cached?.identity === identity) {
    return cached.document;
  }
  const document = await readFile(file, "utf8");
  spaDocuments.set(file, { identity, document });
  return document;
}

// Each file outside assets/ the server last validated, by its identity as the page's (above).
const fileValidators = new Map();

async function fileValidator(file) {
  const stats = await stat(file, { bigint: true });
  const identity = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  const cached = fileValidators.get(file);
  if (cached?.identity === identity) {
    return cached.validator;
  }
  const validator = contentValidator(await readFile(file));
  fileValidators.set(file, { identity, validator });
  return validator;
}

/**
 * Lets the not-found handler send the build's files (reply.sendFile): a file's brotli or gzip copy beside it, which
 * the build writes for the files under assets/ (tooling/release/precompress-assets.mjs), to a browser that accepts
 * it, and `Vary: Accept-Encoding` on every file.
 * @param {import("fastify").FastifyInstance} app
 * @param {string} distRoot
 */
function registerWebBuildFiles(app, distRoot) {
  return app.register(fastifyStatic, {
    root: distRoot,
    index: false,
    serve: false,
    preCompressed: true
  });
}

/**
 * Sends one of the build's files, kept for good when it is under assets/, where every name carries its content's
 * hash, and otherwise asked about on each use, with a hash of its bytes as its validator.
 * @param {import("fastify").FastifyRequest} request
 * @param {import("fastify").FastifyReply} reply
 * @param {string} distRoot
 * @param {string} staticFilePath relative to the build's folder
 */
async function sendBuildFile(request, reply, distRoot, staticFilePath) {
  if (staticFilePath.startsWith(HASHED_BUILD_FILES)) {
    return reply.sendFile(staticFilePath, HASHED_BUILD_FILE_CACHE);
  }
  const validator = await fileValidator(path.resolve(distRoot, staticFilePath));
  reply.header("Cache-Control", UNHASHED_FILE_CACHE).header("ETag", validator);
  if (validatorMatches(request.headers["if-none-match"], validator)) {
    return reply.code(304).send();
  }
  return reply.sendFile(staticFilePath, UNHASHED_FILE_SEND);
}

/**
 * Validates and compresses the page as it leaves, after JSKIT's kernel has written the app's environment into it in
 * an onSend hook of its own (registerAppEnvironmentPage, which createInstalledRuntime registers before this one): its
 * validator is a hash of the page as sent, a request naming it gets 304 with no body, and a browser that accepts
 * brotli or gzip gets the page so, each encoding made once per page.
 * @param {import("fastify").FastifyInstance} app
 */
function registerPageAnswers(app) {
  app.addHook("onSend", async (request, reply, payload) => {
    if (reply[SPA_PAGE] !== true || reply.statusCode !== 200) return payload;
    if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
    const page = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    const validator = contentValidator(page);
    const vary = String(reply.getHeader("vary") || "");
    if (!/(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/iu.test(vary)) reply.header("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
    reply.header("ETag", validator);
    reply.removeHeader("content-length");
    if (validatorMatches(request.headers["if-none-match"], validator)) {
      reply.code(304);
      return null;
    }
    const encoding = pageEncoding(request.headers["accept-encoding"]);
    if (!encoding) return payload;
    reply.header("content-encoding", encoding);
    return encodedPage(page, validator, encoding);
  });
}

const MISSING_BUILD_MESSAGE = "The Vibe64 page files are not built yet. Run `npm run build`, then reload this page.";
const MISSING_BUILD_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Vibe64 is not built yet</title></head>
<body style="font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 36rem; padding: 0 1rem">
<h1 style="font-size: 1.25rem">Vibe64 is not built yet</h1>
<p>The Vibe64 page files are not built yet. Run <code>npm run build</code>, then reload this page.</p>
</body>
</html>
`;

/** The page route's answer when there is no frontend build: a page for a browser, the usual 404 body for a client. */
function sendMissingBuild(request, reply) {
  if (/\btext\/html\b/iu.test(String(request.headers?.accept || ""))) {
    return reply.code(404).header("Cache-Control", "no-store").type("text/html; charset=utf-8").send(MISSING_BUILD_PAGE);
  }
  return reply.code(404).send({ message: MISSING_BUILD_MESSAGE, error: "Not Found", statusCode: 404 });
}

/**
 * Answers every unmatched request: API paths, other methods and missing files
 * get a 404, and page routes get the single-page application's index, asked about on each use and compressed as it
 * leaves (registerPageAnswers).
 * @param {import("fastify").FastifyInstance} app
 * @param {object} build
 * @param {string} build.distRoot
 * @param {boolean} build.hasWebBuild
 */
function registerSpaNotFoundHandler(app, { distRoot, hasWebBuild }) {
  registerPageAnswers(app);
  app.setNotFoundHandler(async (request, reply) => {
    const pathname = toRequestPathname(request.url);
    const method = String(request.method || "GET")
      .trim()
      .toUpperCase();
    if (isApiPath(pathname) || (method !== "GET" && method !== "HEAD")) {
      return reply.code(404).send({
        message: `Route ${method}:${pathname} not found`,
        error: "Not Found",
        statusCode: 404
      });
    }
    if (hasFileExtension(pathname)) {
      const staticFilePath = toStaticFilePath(pathname);
      if (hasWebBuild && staticFilePath && canServeStaticFile(distRoot, staticFilePath)) {
        return sendBuildFile(request, reply, distRoot, staticFilePath);
      }
      return reply.code(404).send({
        message: `Route ${method}:${pathname} not found`,
        error: "Not Found",
        statusCode: 404
      });
    }
    if (!hasWebBuild) {
      return sendMissingBuild(request, reply);
    }
    reply[SPA_PAGE] = true;
    return reply
      .header("Cache-Control", PAGE_CACHE)
      .type("text/html; charset=utf-8")
      .send(await readSpaDocument(distRoot));
  });
}

export {
  SPA_INDEX_FILE,
  buildGlobalUiPaths,
  registerSpaNotFoundHandler,
  registerWebBuildFiles
};
