import assert from "node:assert/strict";
import test from "node:test";

import { sanitizedCommandEnvironment } from "../../packages/vibe64-terminals/src/server/agentSessionCommandRun.js";

// An agent's shell command reaches the editor through vibe64-session-command, which sends the engine's whole
// environment, and the editor runs the command (the project's own code: its tests, its scripts, its packages) with what
// is left once the session's controls are taken out. The engine's own sign-in rode along: a Claude terminal on an
// external provider has its provider key in ANTHROPIC_AUTH_TOKEN, and Codex's home and key have names of their own.
// The engine keeps its environment; the commands it asks for no longer get its credentials. A project that needs a
// provider key of its own has it in its Env, which the command gets as the project's (agentSessionCommand.js).
test("an agent's command gets the engine's environment without the engine's credentials", () => {
  const engine = {
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "provider-key",
    ANTHROPIC_BASE_URL: "https://models.example.test",
    ANTHROPIC_MODEL: "example-model",
    CLAUDE_CODE_OAUTH_TOKEN: "plan-token",
    CODEX_HOME: "/home/acme/.codex",
    HOME: "/home/acme",
    LANG: "C.UTF-8",
    OPENAI_API_KEY: "openai-key",
    OPENAI_BASE_URL: "https://models.example.test/v1",
    PATH: "/usr/bin:/bin",
    VIBE64_CODEX_API_KEY: "codex-key",
    VIBE64_CODEX_APP_SERVER_SOCKET: "/home/acme/.vibe64/codex-app-server.sock",
    VIBE64_CODEX_CUSTOM_HOME: "/home/acme/.vibe64/codex-custom"
  };
  assert.deepEqual(sanitizedCommandEnvironment(engine), {
    HOME: "/home/acme",
    LANG: "C.UTF-8",
    PATH: "/usr/bin:/bin"
  });
});
