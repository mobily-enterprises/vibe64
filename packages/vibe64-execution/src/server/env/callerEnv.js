import {
  envRecord
} from "../normalize.js";
import {
  DATABASE_ENV_NAMES,
  databaseEnv
} from "./databaseEnv.js";
import {
  GIT_AUTHOR_EMAIL_ENV,
  GIT_AUTHOR_NAME_ENV,
  GIT_COMMITTER_EMAIL_ENV,
  GIT_COMMITTER_NAME_ENV
} from "./gitIdentityEnv.js";
import {
  PLAYWRIGHT_BROWSERS_PATH_ENV,
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD_ENV,
  VIBE64_PLAYWRIGHT_VERSION_ENV,
  VIBE64_SETUP_CACHE_DIR_ENV,
  VIBE64_SHARED_CACHE_ROOT_ENV
} from "./sharedToolEnv.js";

const RESERVED_CALLER_ENV_NAMES = new Set([
  "HOME",
  "LOGNAME",
  "PATH",
  "TMPDIR",
  "USER",
  "VIBE64_EXECUTION_ID",
  "VIBE64_MANAGED_EXECUTION_REQUIRED",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR"
]);

const GIT_IDENTITY_CALLER_ENV_NAMES = new Set([
  GIT_AUTHOR_EMAIL_ENV,
  GIT_AUTHOR_NAME_ENV,
  GIT_COMMITTER_EMAIL_ENV,
  GIT_COMMITTER_NAME_ENV
]);

const POLICY_OWNED_CALLER_ENV_NAMES = new Set([
  ...DATABASE_ENV_NAMES,
  ...GIT_IDENTITY_CALLER_ENV_NAMES,
  PLAYWRIGHT_BROWSERS_PATH_ENV,
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD_ENV,
  VIBE64_PLAYWRIGHT_VERSION_ENV,
  VIBE64_SETUP_CACHE_DIR_ENV,
  VIBE64_SHARED_CACHE_ROOT_ENV
]);

function rejectCallerEnvPolicy(env = {}) {
  for (const key of Object.keys(envRecord(env))) {
    if (RESERVED_CALLER_ENV_NAMES.has(key) || key.startsWith("XDG_")) {
      const error = new Error(`Vibe64 command callers cannot provide execution policy env: ${key}.`);
      error.code = "vibe64_command_env_policy_reserved";
      throw error;
    }
  }
}

function commandCallerEnv(env = {}, options = {}) {
  const {
    envPolicy = "session",
    gitIdentity = "session"
  } = options;
  const callerEnv = envRecord(env);
  rejectCallerEnvPolicy(callerEnv);
  // Plain local Git keeps the identity its caller names; every other command
  // gets the session's person (gitIdentityEnv).
  const passthrough = Object.fromEntries(Object.entries(callerEnv)
    .filter(([key]) => !POLICY_OWNED_CALLER_ENV_NAMES.has(key) ||
      (gitIdentity === "none" && GIT_IDENTITY_CALLER_ENV_NAMES.has(key))));
  if (envPolicy === "staging") {
    return passthrough;
  }
  return {
    ...passthrough,
    ...databaseEnv(callerEnv)
  };
}

export {
  commandCallerEnv,
  rejectCallerEnvPolicy
};
