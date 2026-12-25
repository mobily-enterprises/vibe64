// How the session work child (sessionWorkOperationCommand.js) runs each command its operation asks for: in this
// process's own children, never through the command gateway, which the child does not load.
import { refuseEditorGitRepositoryConfig } from "@local/vibe64-execution/server/gitRepositoryConfigCheck";

/**
 * The child's command runner. Before each git command it reads the repository's config, and where Git finds the
 * repository, as the gateway does before the editor's own git (gitRepositoryConfigCheck.js): the parent read them once
 * before the child started (sessionWorkCommands.js's saveCommand), and the session's AI can write its repository's
 * config while the operation runs, so a filter, hook path or work tree written meanwhile is refused here, before the
 * Git that would run it.
 * @param {object} options
 * @param {(command: string, args: string[], options: object) => Promise<object>} options.runCapture starts a command
 *   (the child's own starter, which its caller imports)
 * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} options.env the environment every command starts from
 * @param {string} [options.cwd] where a command that names no folder runs
 * @param {AbortSignal} [options.signal] stops every command it starts
 * @returns {(request?: object) => Promise<object>}
 */
function createSessionWorkLocalCommand({ runCapture, env: baseEnv, cwd: baseCwd, signal }) {
  return async function runLocalCommand(request = {}) {
    const env = { ...baseEnv, ...(request.env || {}) };
    const cwd = request.cwd || baseCwd;
    await refuseEditorGitRepositoryConfig({ request: { ...request, cwd } }, env);
    return runCapture(request.command, request.args, {
      cwd,
      env,
      execution: request.execution,
      input: request.input,
      maxBuffer: request.maxBuffer,
      outputEncoding: request.outputEncoding,
      signal,
      timeout: request.timeout
    });
  };
}

export { createSessionWorkLocalCommand };
