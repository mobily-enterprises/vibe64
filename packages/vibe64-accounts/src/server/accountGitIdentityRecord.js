// Writes the person's Account Git identity record (vibe64-core's accountGitIdentities.js), the one source of whom their
// commits in a session name, beside the `git config --global` Save Git identity and GitHub sign-in write in their tool
// home. A session's speaker record copies it at the person's next message or turn.
import {
  accountGitIdentityPersonKey,
  createAccountGitIdentityStore
} from "@local/vibe64-core/server/accountGitIdentities";

/**
 * Records `gitIdentity` as the Account Git identity of the person `githubContext` names. `onlyIfMissing` keeps one the
 * person already has (GitHub sign-in never replaces a name they gave).
 * @param {{ systemRoot: string, githubContext: { accountMode?: string, userKey?: string, username?: string },
 *   gitIdentity: { name: string, email: string }, onlyIfMissing?: boolean }} input
 */
async function recordAccountGitIdentity({ systemRoot, githubContext, gitIdentity, onlyIfMissing = false }) {
  const personKey = accountGitIdentityPersonKey({
    accountMode: githubContext?.accountMode,
    userKey: githubContext?.userKey || githubContext?.username
  });
  const store = createAccountGitIdentityStore({ systemRoot });
  return store.write(personKey, { email: gitIdentity.email, name: gitIdentity.name }, { onlyIfMissing });
}

export { recordAccountGitIdentity };
