import {
  STUDIO_HOST_GID_ENV,
  STUDIO_HOST_UID_ENV
} from "./studioRuntimeIdentity.js";
import {
  NPM_CONFIG_PREFIX_ENV,
  PLAYWRIGHT_BROWSERS_PATH_ENV,
  VIBE64_SHARED_CACHE_ROOT_ENV,
  runtimePackRoot
} from "@local/vibe64-execution/server";
import {
  shellQuote
} from "@local/vibe64-execution/server";

const STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV = "VIBE64_MYSQL_CLIENT_CONFIG_DIR";

function requiredLine(name) {
  return `[ -n "\${${name}:-}" ] || { printf '%s\\n' 'Vibe64 command ${name} is required.' >&2; exit 1; }`;
}

/**
 * Pinned tool packs come with their own npm prefix, cache and browsers; the
 * person's own tools need none of them.
 */
function studioToolHomeSetupLines() {
  const home = "[ -n \"$HOME\" ] || { printf '%s\\n' 'Vibe64 command HOME is required.' >&2; exit 1; }";
  if (!runtimePackRoot()) {
    return [home];
  }
  return [
    home,
    requiredLine(NPM_CONFIG_PREFIX_ENV),
    requiredLine(VIBE64_SHARED_CACHE_ROOT_ENV),
    requiredLine(PLAYWRIGHT_BROWSERS_PATH_ENV),
    ...madeFolderLines("HOME", NPM_CONFIG_PREFIX_ENV)
  ];
}

/**
 * Makes each folder the named variables give, or stops naming the folder, the variable, and who the command runs as:
 * some mkdir builds say only "mkdir: Permission denied" (uutils coreutils, Ubuntu 26.04's), so a command whose home
 * cannot be made (an account whose home is /nonexistent) failed without saying which folder or whose.
 * @param {...string} names
 */
function madeFolderLines(...names) {
  return names.map((name) => `mkdir -p -- "$${name}" || { printf 'Vibe64 could not make %s, this command'"'"'s ${name}, ` +
    `as %s (uid %s, HOME=%s).\n' "$${name}" "$(id -un 2>/dev/null || echo unknown)" "$(id -u)" "$HOME" >&2; exit 1; }`);
}

/**
 * The mysql client's settings folder, with the database password in its my.cnf. The shared temporary folder's name is
 * one anyone can guess, and another account may have made it first, or left a link there: a folder this account does
 * not own, or a link, is never used there (a fresh mktemp folder is), and a configured or runtime folder that is one
 * stops the command, so the password is never written, and no folder changed, where someone else chose.
 */
function studioMysqlClientConfigSetupLines() {
  const notOwned = "[ -L \"$MYSQL_HOME\" ] || [ ! -O \"$MYSQL_HOME\" ]";
  return [
    "if [ -n \"${DB_HOST:-}\" ] || [ -n \"${DB_USER:-}\" ] || [ -n \"${DB_PASSWORD:-}\" ] || [ -n \"${DB_PORT:-}\" ]; then",
    `  if [ -n "\${${STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV}:-}" ]; then`,
    `    export MYSQL_HOME="$${STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV}"`,
    "  elif [ -n \"${XDG_RUNTIME_DIR:-}\" ]; then",
    "    export MYSQL_HOME=\"$XDG_RUNTIME_DIR/vibe64/mysql-client\"",
    "  else",
    "    MYSQL_HOME=\"${TMPDIR:-/tmp}/vibe64-mysql-client-$(id -u)\"",
    `    if ! mkdir -m 700 -- "$MYSQL_HOME" 2>/dev/null && { ${notOwned}; }; then`,
    "      MYSQL_HOME=\"$(mktemp -d \"${TMPDIR:-/tmp}/vibe64-mysql-client-XXXXXXXX\")\"",
    "    fi",
    "    export MYSQL_HOME",
    "  fi",
    "  mkdir -p -- \"$MYSQL_HOME\"",
    `  if ${notOwned}; then`,
    "    printf 'Vibe64 will not write the database settings in %s: it is a link or another account'\"'\"'s folder.\\n' \"$MYSQL_HOME\" >&2",
    "    exit 1",
    "  fi",
    "  chmod 700 -- \"$MYSQL_HOME\"",
    "  {",
    "    printf '%s\\n' '[client]'",
    "    [ -n \"${DB_HOST:-}\" ] && printf 'host=%s\\n' \"$DB_HOST\"",
    "    [ -n \"${DB_USER:-}\" ] && printf 'user=%s\\n' \"$DB_USER\"",
    "    [ -n \"${DB_PASSWORD:-}\" ] && printf 'password=%s\\n' \"$DB_PASSWORD\"",
    "    [ -n \"${DB_PORT:-}\" ] && printf 'port=%s\\n' \"$DB_PORT\"",
    "    if [ -n \"${DB_NAME:-}\" ]; then",
    "      printf '%s\\n' '[mysql]'",
    "      printf 'database=%s\\n' \"$DB_NAME\"",
    "      printf '%s\\n' '[mariadb-client]'",
    "      printf 'database=%s\\n' \"$DB_NAME\"",
    "    fi",
    "  } > \"$MYSQL_HOME/my.cnf\"",
    "  chmod 600 \"$MYSQL_HOME/my.cnf\"",
    "fi"
  ];
}

function studioUserCommand(commandArgs = []) {
  const args = Array.isArray(commandArgs) ? commandArgs : [commandArgs];
  const normalizedArgs = args
    .map((arg) => String(arg ?? ""))
    .filter((arg, index) => index > 0 || arg.trim());
  return (normalizedArgs.length ? normalizedArgs : ["bash"]).map(shellQuote).join(" ");
}

function studioUserStartupScript(commandArgs = ["bash"], options = {}) {
  const {
    setupLines = []
  } = options;
  const startupCommand = studioUserCommand(commandArgs);
  return [
    "set -e",
    ...studioToolHomeSetupLines(),
    ...studioMysqlClientConfigSetupLines(),
    ...setupLines,
    `if [ "$(id -u)" = "0" ] && [ -n "\${${STUDIO_HOST_UID_ENV}:-}" ] && [ -n "\${${STUDIO_HOST_GID_ENV}:-}" ] && command -v setpriv >/dev/null 2>&1; then`,
    "  if [ -n \"${MYSQL_HOME:-}\" ]; then",
    // Only the folder made above and its one file, never through a link (no -R: nothing else in it is this script's).
    `    chown -h -- "$${STUDIO_HOST_UID_ENV}:$${STUDIO_HOST_GID_ENV}" "$MYSQL_HOME" "$MYSQL_HOME/my.cnf"`,
    "  fi",
    `  exec setpriv --reuid "$${STUDIO_HOST_UID_ENV}" --regid "$${STUDIO_HOST_GID_ENV}" --clear-groups ${startupCommand}`,
    "fi",
    `exec ${startupCommand}`
  ].join("\n");
}

const __testables = Object.freeze({
  STUDIO_MYSQL_CLIENT_CONFIG_DIR_ENV,
  studioMysqlClientConfigSetupLines,
  studioToolHomeSetupLines
});

export {
  studioUserStartupScript,
  __testables
};
