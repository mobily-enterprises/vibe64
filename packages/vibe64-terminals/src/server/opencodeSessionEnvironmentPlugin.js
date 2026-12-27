import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import http from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  readOpenCodeEnvironments, openCodeEnvironmentForDirectory, openCodeEnvironmentForSession,
  createOpenCodeConversationPlugin,
  assertOpenCodeModelProvider,
  limitOpenCodeModelOutput
} from "@jskit-ai/assistant-core/server/opencode-process";
import { vibe64Driver } from "@local/vibe64-genesis/server/promptContext";

function text(value = "") {
  return String(value ?? "").trim();
}

// A registry file written this recently may yet be replaced by one its file system can't tell apart by time and size.
const REGISTRY_SETTLED_MS = 1000;
// The registry as last parsed, by its path and its file's identity.
// readable-check: allow no-process-state - per-process: the registry this OpenCode server's plugin parsed last
let parsedRegistry = null;

/**
 * Every registered conversation's environment, parsed again only when the registry's file is another than the one parsed
 * last (26 Dec 2026, data pass: each tool call's before and after, each inference and each shell read and parsed every
 * session's environment on the shared server to answer for one). Vibe64 replaces the file whole at each change (JSKIT's
 * writeBindings renames a new one into place), so its device, inode, size and times tell a change; a file modified less
 * than REGISTRY_SETTLED_MS before it was read is parsed again at each hook until it settles, as Git treats a racily
 * clean file, since a change within its file system's time resolution may keep all of them.
 */
async function sessionEnvironments() {
  const registryPath = text(process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY);
  if (!registryPath) return readOpenCodeEnvironments(registryPath);
  const readAt = Date.now();
  const file = await stat(registryPath);
  const identity = [registryPath, file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join("\0");
  if (parsedRegistry?.identity === identity) return parsedRegistry.environments;
  const environments = await readOpenCodeEnvironments(registryPath);
  // A later replacement is written after this read, so its modification time never equals a settled file's.
  parsedRegistry = readAt - file.mtimeMs > REGISTRY_SETTLED_MS ? { identity, environments } : null;
  return environments;
}

/**
 * The registered environment a shell starts with: its conversation's (a helper's, its registered parent's), and only
 * when the shell's directory belongs to that same conversation, so a command run in another session's directory never
 * gets that session's environment. A shell with no conversation (OpenCode names none) takes its directory's, as JSKIT's.
 * @param {{ sessionID?: string, sessionId?: string, cwd?: string }} input OpenCode's `shell.env` input
 * @param {object | null} client OpenCode's client, asked for each parent up a helper's chain
 */
async function shellEnvironment(input = {}, client = null) {
  const environments = await sessionEnvironments();
  const byDirectory = openCodeEnvironmentForDirectory(environments, input.cwd);
  const sessionID = text(input.sessionID || input.sessionId);
  if (!sessionID) return byDirectory;
  const byConversation = await sessionEnvironmentForUpstreamSession(sessionID, client, environments).catch(() => null);
  return byConversation && byConversation === byDirectory ? byConversation : null;
}

/**
 * The registered environment of an OpenCode conversation, or of the nearest registered parent of a helper's.
 * @param {string} sessionId
 * @param {object | null} client OpenCode's client, asked for each parent up the chain
 * @param {object[] | null} [environments] the registry already read, read again when not given
 */
async function sessionEnvironmentForUpstreamSession(sessionId = "", client = null, environments = null) {
  try {
    return await openCodeEnvironmentForSession(environments || await sessionEnvironments(), sessionId, client);
  } catch (error) {
    if (error.code === "assistant_opencode_parent_unverified") {
      throw new Error("Vibe64 could not verify the subagent's parent session.");
    }
    throw error;
  }
}

function isSelectedHelperAgent(agent, selected) {
  return Boolean(selected?.helperModelId && agent === `vibe64-helper-${selected.modelProviderId}`);
}

function shellQuote(value = "") {
  return `'${String(value ?? "").replaceAll("'", `'"'"'`)}'`;
}

function unavailableCommand() {
  return "printf '%s\\n' 'vibe64_agent_control_unavailable: Session command control is unavailable. Reconnect the assistant.' >&2; exit 126";
}

function unwrapSessionCommand(command = "", selected = null) {
  const original = String(command);
  const wrapperPath = text(selected?.env?.VIBE64_WRAPPER);
  if (!wrapperPath) {
    return original;
  }
  const prefix = `${shellQuote(wrapperPath)} '`;
  if (!original.startsWith(prefix) || !original.endsWith("'")) {
    return original;
  }
  const decoded = original.slice(prefix.length, -1).replaceAll(`'"'"'`, "'");
  return `${shellQuote(wrapperPath)} ${shellQuote(decoded)}` === original
    ? decoded
    : original;
}

function ordinarySessionCommand(command = "", selected = null) {
  let ordinary = String(command);
  let unwrapped = unwrapSessionCommand(ordinary, selected);
  while (unwrapped !== ordinary) {
    ordinary = unwrapped;
    unwrapped = unwrapSessionCommand(ordinary, selected);
  }
  return ordinary;
}

// The session control the agent's environment names (agentSessionCommandRun.js SESSION_RENAME_CONTROL_ENV).
const CONTROL_ENV_NAME = "VIBE64_SESSION_RENAME_CONTROL";
const READ_TOOLS = new Set(["read", "bash", "shell"]);

/**
 * Hands a finished read or shell command, with what it returned, to the session's control, which records the reads it
 * proves (readCoverage/readCoverageHooks.js); any failure is the tool's no concern.
 */
function recordRead(selected, event) {
  let control = null;
  try {
    control = JSON.parse(text(selected?.env?.[CONTROL_ENV_NAME]) || "null");
  } catch {
    return Promise.resolve();
  }
  if (!["socketPath", "token", "sessionId", "generationId"].every((field) => typeof control?.[field] === "string" && control[field])) {
    return Promise.resolve();
  }
  const body = JSON.stringify({
    token: control.token, sessionId: control.sessionId, generationId: control.generationId, engine: "opencode", event
  });
  return new Promise((resolve) => {
    const request = http.request({
      socketPath: control.socketPath,
      method: "POST",
      path: "/agent-session-command/read-hook",
      timeout: 20_000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, (response) => {
      response.resume();
      response.on("end", resolve);
      response.on("error", resolve);
    });
    request.on("error", resolve);
    request.on("timeout", () => request.destroy());
    request.end(body);
  });
}

function sessionCommand(command = "", selected = null) {
  const wrapperPath = text(selected?.env?.VIBE64_WRAPPER);
  if (!wrapperPath) {
    return unavailableCommand();
  }
  const ordinary = ordinarySessionCommand(command, selected);
  return [
    shellQuote(wrapperPath),
    shellQuote(ordinary)
  ].join(" ");
}

const Vibe64SessionEnvironment = async ({ client } = {}) => {
  const common = await createOpenCodeConversationPlugin({
    client,
    registryPath: text(process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY),
    resolveHostInstructions: async (id) => {
      const selected = await sessionEnvironmentForUpstreamSession(id, client);
      if (!selected?.promptContext) return { conversation: selected?.conversation, instructions: null };
      const { workdir, promptContext } = selected;
      if (promptContext.scope === "ephemeral") {
        return {
          conversation: selected.conversation,
          instructions: {
            identity: JSON.stringify(promptContext),
            placement: "replace",
            read: () => vibe64Driver(promptContext)
          }
        };
      }
      return {
        conversation: selected.conversation,
        instructions: {
        // Project guidance can change independently of the registry: read it
        // before every inference instead of supplying a cached revision.
          placement: "append",
          read: () => {
          // Keep the compiler and native indexers out of OpenCode's plugin process.
          // The fixed composer shares OpenCode's existing managed process group.
            const executable = fileURLToPath(new URL(
              "../../bin/vibe64-genesis-host-context",
              import.meta.resolve("@local/vibe64-genesis/server/promptContext")
            ));
            return new Promise((resolve, reject) => {
              const child = execFile(executable, ["--instructions"], {
                cwd: workdir,
                timeout: 30_000,
                maxBuffer: 256 * 1024,
                encoding: "utf8"
              }, (error, stdout) => {
                if (error) reject(new Error("Project instructions could not be loaded. Retry the conversation.", { cause: error }));
                else resolve(stdout);
              });
              child.stdin.on("error", () => {});
              child.stdin.end(JSON.stringify({ workdir, promptContext }));
            });
          }
        }
      };
    }
  });
  return {
    ...common,
    "chat.message": async (input = {}, output = {}) => {
      if (!text(input.agent).startsWith("vibe64-helper-")) return;
      const selected = await sessionEnvironmentForUpstreamSession(input.sessionID, client);
      if (!isSelectedHelperAgent(input.agent, selected)) {
        throw new Error("This helper is not available through the session's selected AI account.");
      }
      output.message.model = { providerID: selected.modelProviderId, modelID: selected.helperModelId };
    },
    "chat.params": async (input = {}, output = {}) => {
      const selected = await sessionEnvironmentForUpstreamSession(input.sessionID, client);
      assertOpenCodeModelProvider(selected, input);
      if (text(input.agent).startsWith("vibe64-helper-") && (
        !isSelectedHelperAgent(input.agent, selected) ||
        input.model?.providerID !== selected.modelProviderId || input.model?.id !== selected.helperModelId
      )) {
        throw new Error("This helper is not available through the session's selected AI account.");
      }
      limitOpenCodeModelOutput(input, output);
    },
    "experimental.chat.messages.transform": async (...hookArguments) => {
      const output = hookArguments[1] || {};
      const messages = Array.isArray(output.messages) ? output.messages : [];
      const environments = await sessionEnvironments();
      // Every message of one conversation shares one lookup: a helper's walks its parents through OpenCode.
      const lookups = new Map();
      const environmentFor = (sessionID) => {
        const id = text(sessionID);
        if (!lookups.has(id)) lookups.set(id, sessionEnvironmentForUpstreamSession(id, client, environments));
        return lookups.get(id);
      };
      output.messages = await Promise.all(messages.map(async (message) => {
        const selected = await environmentFor(message?.info?.sessionID);
        if (!selected || !Array.isArray(message?.parts)) {
          return message;
        }
        let changed = false;
        const parts = message.parts.map((part) => {
          if (
            part?.type !== "tool" ||
            !["bash", "shell"].includes(text(part.tool).toLowerCase()) ||
            typeof part?.state?.input?.command !== "string"
          ) {
            return part;
          }
          const command = ordinarySessionCommand(part.state.input.command, selected);
          if (command === part.state.input.command) {
            return part;
          }
          changed = true;
          return {
            ...part,
            state: {
              ...part.state,
              input: {
                ...part.state.input,
                command
              }
            }
          };
        });
        return changed ? { ...message, parts } : message;
      }));
    },
    "shell.env": async (input = {}, output = {}) => {
      const selected = await shellEnvironment(input, client);
      if (!selected) {
        return;
      }
      if (selected.conversation) return common["shell.env"](input, output);
      const env = selected.env && typeof selected.env === "object" && !Array.isArray(selected.env)
        ? selected.env
        : {};
      const outputEnv = output.env && typeof output.env === "object" && !Array.isArray(output.env)
        ? output.env
        : {};
      output.env = outputEnv;
      Object.assign(outputEnv, env);
      const pathEntries = Array.isArray(selected.pathEntries)
        ? selected.pathEntries.map(text).filter(Boolean)
        : [];
      outputEnv.PATH = [
        ...pathEntries,
        text(env.PATH),
        text(process.env.PATH)
      ].filter(Boolean).join(path.delimiter);
    },
    // Every read and shell command, a helper's too, with what it returned: the reads it proves are recorded as they
    // happen. OpenCode keeps no transcript Vibe64 reads, so this is how its reads count.
    "tool.execute.after": async (input = {}, output = {}) => {
      const tool = text(input.tool).toLowerCase();
      if (!READ_TOOLS.has(tool)) return;
      const sessionID = text(input.sessionID || input.sessionId);
      const selected = await sessionEnvironmentForUpstreamSession(sessionID, client).catch(() => null);
      if (!selected || selected.conversation || !text(selected.workdir)) return;
      const args = input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args : {};
      await recordRead(selected, {
        sessionID,
        parentSessionID: sessionID === text(selected.upstreamSessionId) ? "" : text(selected.upstreamSessionId),
        directory: path.resolve(selected.workdir),
        tool,
        args: typeof args.command === "string" ? { ...args, command: ordinarySessionCommand(args.command, selected) } : args,
        output: typeof output.output === "string" ? output.output : "",
        metadata: output.metadata && typeof output.metadata === "object" ? output.metadata : {}
      });
    },
    "tool.execute.before": async (input = {}, output = {}) => {
      const selected = await sessionEnvironmentForUpstreamSession(input.sessionID || input.sessionId, client);
      if (!selected) {
        throw new Error("Vibe64 could not verify this conversation's tool access. Reconnect the assistant.");
      }
      if (selected.conversation) return common["tool.execute.before"](input, output);
      if (selected.promptContext?.scope === "ephemeral") {
        throw new Error("Tools are unavailable in this host conversation. Use only the supplied context.");
      }
      if (input.tool === "task") {
        if (text(output.args?.subagent_type).startsWith("vibe64-helper-") &&
            !isSelectedHelperAgent(output.args.subagent_type, selected)) {
          throw new Error("Choose the helper belonging to this session's selected AI account.");
        }
        if (text(output.args?.task_id)) {
          const resumed = await sessionEnvironmentForUpstreamSession(output.args.task_id, client);
          if (!selected || resumed?.upstreamSessionId !== selected.upstreamSessionId) {
            throw new Error("This helper conversation does not belong to the current session.");
          }
        }
      }
      if (!["bash", "shell"].includes(text(input.tool).toLowerCase())) {
        return;
      }
      const args = output.args && typeof output.args === "object" && !Array.isArray(output.args)
        ? output.args
        : null;
      if (!args || typeof args.command !== "string") {
        return;
      }
      args.command = sessionCommand(args.command, selected);
    }
  };
};

export {
  Vibe64SessionEnvironment
};
