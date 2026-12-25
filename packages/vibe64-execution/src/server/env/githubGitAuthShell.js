function githubGitAuthScript() {
  return [
    "vibe64_git_remote_url_is_github() {",
    "  case \"$1\" in",
    "    https://github.com/*|http://github.com/*|git@github.com:*|ssh://git@github.com/*)",
    "      return 0;",
    "      ;;",
    "    *)",
    "      return 1;",
    "      ;;",
    "  esac;",
    "};",
    "vibe64_remove_github_git_askpass() {",
    "  if [ -n \"${VIBE64_GIT_ASKPASS_DIR:-}\" ]; then",
    "    rm -rf -- \"$VIBE64_GIT_ASKPASS_DIR\";",
    "  fi;",
    "};",
    "vibe64_enable_github_git_auth_for_url() {",
    "  VIBE64_GIT_AUTH_REMOTE_URL=\"$1\";",
    "  if ! vibe64_git_remote_url_is_github \"$VIBE64_GIT_AUTH_REMOTE_URL\"; then",
    "    return 0;",
    "  fi;",
    "  if [ -n \"${VIBE64_GIT_AUTH_TOKEN:-}\" ]; then",
    "    return 0;",
    "  fi;",
    "  if ! command -v gh >/dev/null 2>&1; then",
    "    printf '[studio] GitHub CLI is required for private GitHub repository access.\\n' >&2;",
    "    return 1;",
    "  fi;",
    "  VIBE64_GIT_AUTH_TOKEN=\"$(gh auth token 2>/dev/null || true)\";",
    "  if [ -z \"$VIBE64_GIT_AUTH_TOKEN\" ]; then",
    "    printf '[studio] GitHub authentication is not ready for private repository access. Reconnect GitHub, then retry.\\n' >&2;",
    "    return 1;",
    "  fi;",
    "  export VIBE64_GIT_AUTH_TOKEN;",
    // A folder of its own that mktemp makes, unguessable and private, so nothing planted ahead at a known name (a link,
    // or a file another account can write) is written through or run; removed when the script exits. A caller that
    // sets its own EXIT trap afterwards calls vibe64_remove_github_git_askpass in it.
    "  VIBE64_GIT_ASKPASS_DIR=\"$(mktemp -d \"${TMPDIR:-/tmp}/vibe64-git-askpass.XXXXXX\")\" || return 1;",
    "  trap vibe64_remove_github_git_askpass EXIT;",
    "  VIBE64_GIT_ASKPASS=\"$VIBE64_GIT_ASKPASS_DIR/askpass\";",
    "  printf '%s\\n' '#!/bin/sh' 'case \"$1\" in' '*Username*) printf \"%s\\\\n\" \"x-access-token\" ;;' '*) printf \"%s\\\\n\" \"$VIBE64_GIT_AUTH_TOKEN\" ;;' 'esac' > \"$VIBE64_GIT_ASKPASS\" || return 1;",
    // Each step returns its failure: called from if or ||, set -e stops nothing inside the function, which returned 0
    // with GIT_ASKPASS naming no helper.
    "  chmod 700 \"$VIBE64_GIT_ASKPASS\" || return 1;",
    "  export GIT_ASKPASS=\"$VIBE64_GIT_ASKPASS\";",
    "  export GIT_TERMINAL_PROMPT=0;",
    "};",
    "vibe64_enable_github_git_auth_for_remote() {",
    "  VIBE64_GIT_AUTH_REMOTE_NAME=\"$1\";",
    "  VIBE64_GIT_AUTH_REMOTE_URL=\"$(git remote get-url \"$VIBE64_GIT_AUTH_REMOTE_NAME\" 2>/dev/null || true)\";",
    "  vibe64_enable_github_git_auth_for_url \"$VIBE64_GIT_AUTH_REMOTE_URL\";",
    "}"
  ].join("\n");
}

export {
  githubGitAuthScript
};
