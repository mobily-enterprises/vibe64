import os from "node:os";
import path from "node:path";

import {
  currentOsUser,
  resolveOsUser
} from "./osUserIdentity.js";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { normalizeInteger } from "./normalize.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const APP_CREDENTIAL_SCOPE = "app";
const USER_CREDENTIAL_SCOPE = "user";
const GITHUB_ACCOUNT_MODE_LOCAL = "local";
const GITHUB_ACCOUNT_MODE_USER = "user";
const VIBE64_GITHUB_ACCOUNT_MODE_ENV = "VIBE64_GITHUB_ACCOUNT_MODE";

function normalizeGithubAccountMode(value = "", fallback = GITHUB_ACCOUNT_MODE_USER) {
  const normalized = normalizeText(value).toLowerCase();
  if (normalized === GITHUB_ACCOUNT_MODE_LOCAL || normalized === APP_CREDENTIAL_SCOPE) {
    return GITHUB_ACCOUNT_MODE_LOCAL;
  }
  if (normalized === GITHUB_ACCOUNT_MODE_USER || normalized === USER_CREDENTIAL_SCOPE) {
    return GITHUB_ACCOUNT_MODE_USER;
  }
  return fallback === GITHUB_ACCOUNT_MODE_LOCAL ? GITHUB_ACCOUNT_MODE_LOCAL : GITHUB_ACCOUNT_MODE_USER;
}

function normalizeHome(value = "") {
  const normalized = normalizeText(value);
  return normalized && path.isAbsolute(normalized) ? path.resolve(normalized) : "";
}

function credentialHomeRequiredError(label = "credential") {
  return {
    code: "vibe64_credential_home_required",
    error: `A real OS home directory is required for ${label} operations.`,
    errors: [
      {
        code: "vibe64_credential_home_required",
        message: `A real OS home directory is required for ${label} operations.`
      }
    ],
    ok: false
  };
}

// GitHub work no signed-in person with an account here started (a host's own background work, for example) has no
// GitHub sign-in to use. Hosts tell it by its code, which predates these words.
const GITHUB_PERSON_REQUIRED_CODE = "vibe64_os_user_required";
const GITHUB_PERSON_REQUIRED_MESSAGE = "No signed-in person with an account on this machine started this GitHub work, so " +
  "there is no GitHub sign-in to use for it.";

/**
 * A GitHub refusal in the shape every credential context answers with.
 * @param {string} code
 * @param {string} message
 * @param {string} accountMode
 */
function githubRefusal(code, message, accountMode) {
  return {
    accountMode,
    code,
    error: message,
    errors: [{ code, message }],
    ok: false
  };
}

/**
 * The person's account this machine could not read whole, named, with what to do: the host may not have their account
 * back yet (a moment after a machine restart), or it is gone.
 * @param {string} username
 * @param {string} unread what could not be read, as "find ada's account"
 */
function accountUnreadableMessage(username, unread) {
  return `Vibe64 could not ${unread} on this machine, so it cannot use ${username}'s GitHub sign-in. Try again in a ` +
    `moment; if it keeps happening, the workspace owner can check ${username}'s account.`;
}

// The refusal for a person whose account's user or group id this machine could not read: never root's 0 instead.
function accountIdsUnreadable(username, accountMode) {
  return githubRefusal(
    "vibe64_os_user_identity_required",
    accountUnreadableMessage(username, `read the user and group of ${username}'s account`),
    accountMode
  );
}

function actingUsernameFromUser(user) {
  return normalizeText(user?.username || user?.osUsername || user?.name);
}

function actingHomeFromUser(user) {
  return normalizeHome(user?.home || user?.osHome);
}

function actingUidFromUser(user) {
  return normalizeInteger(user?.uid ?? user?.osUid);
}

function actingGidFromUser(user) {
  return normalizeInteger(user?.gid ?? user?.osGid);
}

function currentUserCredentialContext() {
  const user = currentOsUser();
  if (!user.username || !user.home) {
    return credentialHomeRequiredError("local user");
  }
  return {
    gid: normalizeInteger(user.gid),
    home: user.home,
    ok: true,
    scope: APP_CREDENTIAL_SCOPE,
    uid: normalizeInteger(user.uid),
    username: user.username
  };
}

function appCredentialContext({
  home = os.homedir(),
  // readable-check: allow method-probe - platform object: process.getuid() and process.getgid() exist only on POSIX
  gid = typeof process.getgid === "function" ? process.getgid() : null,
  // readable-check: allow method-probe - platform object: process.getuid() and process.getgid() exist only on POSIX
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  username = ""
} = {}) {
  const resolvedHome = normalizeHome(home);
  const resolvedUsername = normalizeText(username || currentOsUser().username);
  if (!resolvedHome) {
    return credentialHomeRequiredError("application");
  }
  return {
    home: resolvedHome,
    gid: normalizeInteger(gid),
    ok: true,
    scope: APP_CREDENTIAL_SCOPE,
    toolHomeSource: resolvedHome,
    uid: normalizeInteger(uid),
    username: resolvedUsername,
    userKey: resolvedUsername || APP_CREDENTIAL_SCOPE
  };
}

function codexCredentialContext(options = {}) {
  return appCredentialContext(options);
}

function githubCredentialContext(input, options = {}) {
  const {
    accountMode = GITHUB_ACCOUNT_MODE_USER
  } = options;
  const resolvedAccountMode = normalizeGithubAccountMode(accountMode);
  if (resolvedAccountMode === GITHUB_ACCOUNT_MODE_LOCAL) {
    const local = currentUserCredentialContext();
    return local.ok === false
      ? {
          ...local,
          accountMode: resolvedAccountMode
        }
      : {
          accountMode: resolvedAccountMode,
          gid: local.gid,
          home: local.home,
          ok: true,
          scope: APP_CREDENTIAL_SCOPE,
          toolHomeSource: local.home,
          uid: local.uid,
          username: local.username,
          userKey: local.username || GITHUB_ACCOUNT_MODE_LOCAL
        };
  }

  const user = input?.vibe64User || {};
  const username = actingUsernameFromUser(user);
  const home = actingHomeFromUser(user);
  const uid = actingUidFromUser(user);
  const gid = actingGidFromUser(user);
  if (!username) {
    return githubRefusal(GITHUB_PERSON_REQUIRED_CODE, GITHUB_PERSON_REQUIRED_MESSAGE, resolvedAccountMode);
  }
  if (!home) {
    return githubRefusal(
      "vibe64_credential_home_required",
      accountUnreadableMessage(username, `find ${username}'s account`),
      resolvedAccountMode
    );
  }
  if (uid === null || gid === null) return accountIdsUnreadable(username, resolvedAccountMode);
  return {
    accountMode: resolvedAccountMode,
    home,
    gid,
    ok: true,
    scope: USER_CREDENTIAL_SCOPE,
    toolHomeSource: home,
    uid,
    username,
    userKey: username
  };
}

/**
 * @param {object} input
 * @param {string} [input.accountMode]
 * @param {RuntimeEnv} input.env names the account mode when the caller does not
 * @param {string} [input.ownerUserKey]
 * @param {typeof resolveOsUser} [input.osUserResolver]
 */
async function resolveGithubHomeForStoredActor({
  accountMode = "",
  env,
  ownerUserKey = "",
  osUserResolver = resolveOsUser
}) {
  const resolvedAccountMode = normalizeGithubAccountMode(
    accountMode || env[VIBE64_GITHUB_ACCOUNT_MODE_ENV],
    GITHUB_ACCOUNT_MODE_LOCAL
  );
  if (resolvedAccountMode === GITHUB_ACCOUNT_MODE_LOCAL) {
    const local = githubCredentialContext({}, { accountMode: resolvedAccountMode });
    if (local.ok === false) {
      return {
        ...local,
        credentialScope: "",
        ownerUserKey: "",
        toolHomeSource: ""
      };
    }
    return {
      accountMode: resolvedAccountMode,
      credentialScope: local.scope,
      hostGid: local.gid,
      hostUid: local.uid,
      ok: true,
      ownerUserKey: local.username || "",
      toolHomeSource: local.home || ""
    };
  }

  const username = normalizeText(ownerUserKey);
  if (!username) {
    return githubRefusal(GITHUB_PERSON_REQUIRED_CODE, GITHUB_PERSON_REQUIRED_MESSAGE, resolvedAccountMode);
  }
  // A stored owner whose account was removed since is refused like one with no home, never thrown at the caller.
  let osUser;
  try {
    osUser = await osUserResolver(username);
  } catch (error) {
    if (error?.code !== "vibe64_os_user_not_found") throw error;
    osUser = null;
  }
  const home = normalizeHome(osUser?.home);
  if (!home) {
    return githubRefusal(
      "vibe64_credential_home_required",
      accountUnreadableMessage(username, `find ${username}'s account`),
      resolvedAccountMode
    );
  }
  const hostUid = normalizeInteger(osUser?.uid);
  const hostGid = normalizeInteger(osUser?.gid);
  if (hostUid === null || hostGid === null) return accountIdsUnreadable(username, resolvedAccountMode);
  return {
    accountMode: resolvedAccountMode,
    credentialScope: USER_CREDENTIAL_SCOPE,
    hostGid,
    hostUid,
    ok: true,
    ownerUserKey: username,
    toolHomeSource: home
  };
}

export {
  appCredentialContext,
  APP_CREDENTIAL_SCOPE,
  GITHUB_ACCOUNT_MODE_LOCAL,
  GITHUB_ACCOUNT_MODE_USER,
  USER_CREDENTIAL_SCOPE,
  VIBE64_GITHUB_ACCOUNT_MODE_ENV,
  codexCredentialContext,
  githubCredentialContext,
  normalizeGithubAccountMode,
  resolveGithubHomeForStoredActor
};
