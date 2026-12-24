import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { resolveScopedApiBasePath } from "@jskit-ai/kernel/shared/surface";
import {
  currentProjectSlugFromLocation
} from "@/lib/vibe64ProjectScope.js";

function studioApiPath(relativePath) {
  return resolveScopedApiBasePath({
    routeBase: "/",
    relativePath,
    strictParams: false
  });
}

function resolveStudioRequestUrl(url) {
  return scopedDevelopmentApiUrl(url, currentProjectSlugFromLocation());
}

/**
 * The studio's HTTP request: the app's HTTP client, at the URL scoped to the project this page shows.
 * @param {string} url
 * @param {{ method: string, body?: object }} options
 */
function requestStudio(url, options) {
  return getHttpWebClient().request(resolveStudioRequestUrl(url), options);
}

function scopedDevelopmentApiUrl(url, slug = currentProjectSlugFromLocation(), {
  scopeGlobalPaths = false
} = {}) {
  const projectSlug = String(slug || "").trim();
  if (!projectSlug) {
    return url;
  }
  const source = String(url || "").trim();
  if (!source) {
    return url;
  }

  const absolute = /^[a-z][a-z0-9+.-]*:\/\//iu.test(source);
  const base = typeof window === "undefined" ? "http://vibe64.local" : window.location.origin;
  const parsed = new URL(source, base);
  const pathname = scopedDevelopmentApiPathname(parsed.pathname, projectSlug, {
    scopeGlobalPaths
  });
  if (pathname === parsed.pathname) {
    return url;
  }
  parsed.pathname = pathname;
  return absolute ? parsed.toString() : `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function scopedDevelopmentApiPathname(pathname = "", slug = "", {
  scopeGlobalPaths = false
} = {}) {
  const normalizedPathname = String(pathname || "").trim();
  if (
    !slug ||
    normalizedPathname.startsWith("/api/app/") ||
    (!scopeGlobalPaths && isGlobalApiPathname(normalizedPathname)) ||
    !isDevelopmentApiPathname(normalizedPathname)
  ) {
    return normalizedPathname;
  }
  return `/api/app/${encodeURIComponent(slug)}${normalizedPathname.slice("/api".length)}`;
}

function isGlobalApiPathname(pathname = "") {
  return pathname === "/api/studio/health" ||
    pathname.startsWith("/api/studio/health/") ||
    pathname === "/api/studio/browser-lifecycle/ws" ||
    // Report a problem's workspace collect and its one send route, which every page uses, a project's included.
    pathname === "/api/studio/problem-report" ||
    pathname.startsWith("/api/studio/problem-report/") ||
    pathname === "/api/vibe64/projects" ||
    pathname.startsWith("/api/vibe64/projects/") ||
    pathname === "/api/vibe64/colleague" ||
    pathname.startsWith("/api/vibe64/colleague/") ||
    pathname === "/api/vibe64/training" ||
    pathname.startsWith("/api/vibe64/training/") ||
    pathname === "/api/vibe64/voice" ||
    pathname.startsWith("/api/vibe64/voice/") ||
    pathname === "/api/vibe64/launcher" ||
    pathname.startsWith("/api/vibe64/launcher/") ||
    pathname === "/api/vibe64/github" ||
    pathname.startsWith("/api/vibe64/github/") ||
    pathname === "/api/vibe64/secure-requests" ||
    pathname.startsWith("/api/vibe64/secure-requests/") ||
    // The lent browser is the person's, not a project's (packages/vibe64-browser-loan).
    pathname === "/api/vibe64/browser-loan" ||
    pathname.startsWith("/api/vibe64/browser-loan/") ||
    pathname === "/api/vibe64/browser-extension.zip";
}

function isDevelopmentApiPathname(pathname = "") {
  return (
    pathname === "/api/studio" ||
    pathname.startsWith("/api/studio/") ||
    pathname === "/api/vibe64" ||
    pathname.startsWith("/api/vibe64/")
  );
}

function resolveWebSocketUrl(pathname, browserWindow = window) {
  const protocol = browserWindow.location.protocol === "https:" ? "wss:" : "ws:";
  const scopedPathname = scopedDevelopmentApiUrl(pathname, currentProjectSlugFromLocation());
  return `${protocol}//${browserWindow.location.host}${scopedPathname}`;
}

export {
  requestStudio,
  resolveStudioRequestUrl,
  resolveWebSocketUrl,
  scopedDevelopmentApiPathname,
  scopedDevelopmentApiUrl,
  studioApiPath
};
