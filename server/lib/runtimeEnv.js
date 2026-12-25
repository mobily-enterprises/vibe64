import {
  VIBE64_RUNTIME_NAMESPACE_ENV,
  runtimeNamespace
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  VIBE64_PROJECTS_ROOT_ENV,
  VIBE64_SERVICE_DATA_ROOT_ENV,
  VIBE64_SELF_TARGET_SYSTEM_ROOT_ENV,
  VIBE64_SYSTEM_ROOT_ENV
} from "@local/vibe64-core/server/studioRoots";
import { loadEnvFile } from "./envFile.js";
import { surfaceRuntime } from "./surfaceRuntime.js";

/**
 * A port from a setting, or 0 for one the system picks when the server listens (PORT=0, as a release's start-up
 * check asks: a port chosen beforehand could be taken before the server binds it). A value that is no port is
 * refused by name, never replaced by another port the person did not ask for.
 * @param {unknown} value
 * @param {string} [name] the setting the value came from, as the refusal names it
 * @returns {number}
 */
function toPort(value, name = "PORT") {
  const text = String(value ?? "").trim();
  const parsed = Number(text);
  if (/^\d+$/u.test(text) && Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
    return parsed;
  }
  const error = new Error(`${name} must be a whole number from 0 to 65535, but it is "${text}". Fix it or remove it.`);
  error.code = "vibe64_invalid_port";
  throw error;
}

function isTruthyEnvValue(value = "") {
  const normalized = String(value || "").trim().toLowerCase();
  return Boolean(normalized) && !["0", "false", "no", "off"].includes(normalized);
}

/**
 * The one environment the server composes from: the process environment, with
 * .env loaded and the server's own settings resolved. Every value stays a
 * string, as the kernel's RuntimeEnv says; PORT is "" when none is configured,
 * and the system root is honored only for a self-targeting server.
 * @returns {import("@jskit-ai/kernel/server/types").RuntimeEnv}
 */
function resolveRuntimeEnv() {
  loadEnvFile();
  const serverSurface = surfaceRuntime.normalizeSurfaceMode(
    process.env.JSKIT_SERVER_SURFACE || process.env.SERVER_SURFACE
  );
  const rawPort = String(process.env.PORT || "").trim();
  const selfTargetSystemRoot = isTruthyEnvValue(process.env[VIBE64_SELF_TARGET_SYSTEM_ROOT_ENV])
    ? String(process.env[VIBE64_SYSTEM_ROOT_ENV] || "").trim()
    : "";
  return Object.freeze({
    ...process.env,
    [VIBE64_RUNTIME_NAMESPACE_ENV]: runtimeNamespace({
      env: process.env
    }),
    [VIBE64_PROJECTS_ROOT_ENV]: String(process.env[VIBE64_PROJECTS_ROOT_ENV] || "").trim(),
    [VIBE64_SERVICE_DATA_ROOT_ENV]: String(process.env[VIBE64_SERVICE_DATA_ROOT_ENV] || "").trim(),
    [VIBE64_SYSTEM_ROOT_ENV]: selfTargetSystemRoot || undefined,
    // The official Learning catalogue's repository (owner/name); unset uses the default.
    VIBE64_LEARNING_CATALOG_REPOSITORY: String(process.env.VIBE64_LEARNING_CATALOG_REPOSITORY || "").trim() || undefined,
    SERVER_SURFACE: serverSurface,
    PORT: rawPort ? String(toPort(rawPort)) : "",
    HOST: String(process.env.HOST || "").trim() || "127.0.0.1"
  });
}

export {
  toPort,
  resolveRuntimeEnv
};
