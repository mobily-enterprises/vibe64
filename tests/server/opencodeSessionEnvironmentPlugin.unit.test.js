import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import fsPromises, { mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { initializeGenesisProject } from "../../packages/vibe64-genesis/src/server/index.js";

import {
  Vibe64SessionEnvironment
} from "../../packages/vibe64-terminals/src/server/opencodeSessionEnvironmentPlugin.js";

function wrappedCommand(wrapperPath, command) {
  return [wrapperPath, command].map((value) => `'${value.replaceAll("'", `'"'"'`)}'`).join(" ");
}

// 12 Dec 2026: OpenCode keeps no transcript Vibe64 reads, so its reads went uncounted; its tool.execute.after now hands
// each read and shell command, a helper's too, to the session's control (readCoverage/readCoverageHooks.js). A task (a
// helper's start) went too while a helper's brief filtered reads; since 24 Dec 2026 every agent's reads count, so a
// task is nothing the control reads.
test("OpenCode hands each finished read and print to the session's control, the command without the wrapper", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-read-hook-"));
  const registryPath = path.join(root, "sessions.json");
  const socketPath = path.join(root, "control.sock");
  const wrapperPath = "/managed/session-wrapper";
  const previous = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ url: request.url, body: JSON.parse(body) });
      response.writeHead(200, { "Content-Type": "application/json" }).end("{\"ok\":true}");
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); });
    if (previous === undefined) delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    else process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previous;
    await rm(root, { recursive: true, force: true });
  });
  const control = { socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" };
  await writeFile(registryPath, JSON.stringify({ sessions: [{
    upstreamSessionId: "parent", workdir: root, env: { VIBE64_WRAPPER: wrapperPath, VIBE64_SESSION_RENAME_CONTROL: JSON.stringify(control) }
  }] }));
  process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
  const plugin = await Vibe64SessionEnvironment({ client: { session: {
    async get({ path: { id } }) { return { data: { id, parentID: id === "child" ? "parent" : undefined } }; }
  } } });
  await plugin["tool.execute.after"]({ sessionID: "parent", tool: "read", callID: "c1", args: { filePath: "a.js" } },
    { title: "a.js", output: "<content>\n1: a\n</content>", metadata: { truncated: false } });
  await plugin["tool.execute.after"]({ sessionID: "child", tool: "bash", callID: "c2", args: { command: wrappedCommand(wrapperPath, "cat -n a.js") } },
    { title: "cat", output: "     1\ta\n", metadata: { exit: 0, truncated: false } });
  // Edits, searches and a helper's start are no reads.
  await plugin["tool.execute.after"]({ sessionID: "parent", tool: "edit", callID: "c3", args: {} }, { output: "" });
  await plugin["tool.execute.after"]({ sessionID: "parent", tool: "task", callID: "c4", args: { prompt: "Read src/ in full." } },
    { output: "<task>done</task>", metadata: { sessionId: "child" } });
  assert.deepEqual(requests.map(({ url, body }) => [url, body.engine, body.token, body.event]), [
    ["/agent-session-command/read-hook", "opencode", "token-1", { sessionID: "parent", parentSessionID: "", directory: root, tool: "read",
      args: { filePath: "a.js" }, output: "<content>\n1: a\n</content>", metadata: { truncated: false } }],
    ["/agent-session-command/read-hook", "opencode", "token-1", { sessionID: "child", parentSessionID: "parent", directory: root, tool: "bash",
      args: { command: "cat -n a.js" }, output: "     1\ta\n", metadata: { exit: 0, truncated: false } }]
  ]);
});

test("the OpenCode plugin loads without Genesis compiler or native parser modules", async () => {
  const pluginUrl = new URL("../../packages/vibe64-terminals/src/server/opencodeSessionEnvironmentPlugin.js", import.meta.url).href;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, next) {
      if (specifier.startsWith("genesis-compiler") || specifier.startsWith("@ast-grep/")) {
        throw new Error("Native compiler dependency loaded by the OpenCode plugin: " + specifier);
      }
      return next(specifier, context);
    } });
    const { Vibe64SessionEnvironment } = await import(${JSON.stringify(pluginUrl)});
    await Vibe64SessionEnvironment();
  `]);
});

test("OpenCode raises output only for models with an advertised output limit", async () => {
  const plugin = await Vibe64SessionEnvironment();
  for (const [advertisedOutputTokenLimit, expectedOutputTokens] of [
    [131_072, 131_072],
    [65_536, 65_536],
    [16_384, 16_384],
    [0, 32_000],
    [undefined, 32_000]
  ]) {
    const output = { maxOutputTokens: 131_072 };
    await plugin["chat.params"]({
      model: {
        limit: { output: advertisedOutputTokenLimit }
      }
    }, output);
    assert.equal(output.maxOutputTokens, expectedOutputTokens);
  }
});

test("tool-free non-project conversations receive their own current system context without a project plugin", async (t) => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-ephemeral-context-"));
  const registryPath = path.join(temporaryRoot, "sessions.json");
  const previousRegistry = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  t.after(async () => {
    if (previousRegistry === undefined) delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    else process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previousRegistry;
    await rm(temporaryRoot, { force: true, recursive: true });
  });
  const scope = { scope: "ephemeral", stableContext: "You have no tools or shell. Trusted host snapshot: active." };
  const sessions = [{ upstreamSessionId: "private-conversation", promptContext: scope }, {
    upstreamSessionId: "project-conversation"
  }];
  await writeFile(registryPath, JSON.stringify({ sessions }));
  process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
  const plugin = await Vibe64SessionEnvironment();
  const transform = plugin["experimental.chat.system.transform"];
  const output = { system: ["You are a coding agent. Inspect the project."] };
  const system = output.system;
  await transform({ sessionID: "private-conversation" }, output);
  assert.equal(output.system, system);
  assert.deepEqual(system, [scope.stableContext]);

  scope.stableContext = "You have no tools or shell. Refreshed host snapshot: stopped.";
  await writeFile(registryPath, JSON.stringify({ sessions }));
  await transform({ sessionID: "private-conversation" }, output);
  await transform({ sessionID: "private-conversation" }, output);
  assert.deepEqual(output.system, [scope.stableContext]);

  for (const sessionID of ["project-conversation", "unregistered-conversation", ""]) {
    const ordinary = { system: ["Original project or provider guidance."] };
    await transform({ sessionID }, ordinary);
    assert.deepEqual(ordinary.system, ["Original project or provider guidance."]);
  }
  const messages = { messages: [{
    info: { role: "user", sessionID: "private-conversation" },
    parts: [{ type: "text", text: "What is wrong?\nPlease explain." }]
  }] };
  const authored = structuredClone(messages);
  await plugin["experimental.chat.messages.transform"]({}, messages);
  assert.deepEqual(messages, authored);
  for (const tool of ["bash", "shell", "read", "glob", "grep", "edit", "write", "apply_patch", "task", "webfetch", "websearch", "skill", "todowrite", "question", "future-tool"]) {
    const output = { args: { command: "ls -la /private/conversation", subagent_type: "general" } };
    const before = structuredClone(output);
    await assert.rejects(
      plugin["tool.execute.before"]({ sessionID: "private-conversation", tool }, output),
      /Tools are unavailable in this host conversation/u
    );
    assert.deepEqual(output, before);
  }
  await plugin["tool.execute.before"]({ sessionID: "project-conversation", tool: "read" }, {});
  const childPlugin = await Vibe64SessionEnvironment({ client: { session: {
    async get() { return { data: { parentID: "private-conversation" } }; }
  } } });
  await assert.rejects(
    childPlugin["tool.execute.before"]({ sessionID: "native-child", tool: "read" }, {}),
    /Tools are unavailable in this host conversation/u
  );
  for (const sessionID of ["unregistered-conversation", ""]) {
    await assert.rejects(
      plugin["tool.execute.before"]({ sessionID, tool: "read" }, {}),
      /could not verify this conversation's tool access/u
    );
  }

  scope.stableContext = "";
  await writeFile(registryPath, JSON.stringify({ sessions }));
  await assert.rejects(transform({ sessionID: "private-conversation" }, output), /bounded stableContext/u);
  await writeFile(registryPath, "unreadable registry");
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "private-conversation", tool: "read" }, {}), SyntaxError);
});

test("OpenCode binds shell commands once and hides the session wrapper from model history", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-session-environment-"));
  const registryPath = path.join(temporaryRoot, "sessions.json");
  const wrapperPath = "/managed/attachments/session-command/current/vibe64-session-command";
  const previousRegistry = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  try {
    await writeFile(registryPath, JSON.stringify({
      sessions: [{
        env: {
          VIBE64_WRAPPER: wrapperPath
        },
        upstreamSessionId: "upstream-session-1",
        workdir: "/managed/sessions/session-1/source"
      }]
    }));
    process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
    const plugin = await Vibe64SessionEnvironment();
    const command = "/usr/bin/google-chrome --headless https://example.test &";
    const output = {
      args: { command }
    };

    await plugin["tool.execute.before"]({
      sessionID: "upstream-session-1",
      tool: "bash"
    }, output);

    const wrapped = wrappedCommand(wrapperPath, command);
    assert.equal(output.args.command, wrapped);

    const copiedWrapper = {
      args: { command: wrapped }
    };
    await plugin["tool.execute.before"]({
      sessionID: "upstream-session-1",
      tool: "bash"
    }, copiedWrapper);
    assert.equal(copiedWrapper.args.command, wrapped);

    const nestedWrapper = wrappedCommand(wrapperPath, wrapped);
    const copiedNestedWrapper = {
      args: { command: nestedWrapper }
    };
    await plugin["tool.execute.before"]({
      sessionID: "upstream-session-1",
      tool: "shell"
    }, copiedNestedWrapper);
    assert.equal(copiedNestedWrapper.args.command, wrapped);

    const quotedWrapper = wrappedCommand(wrapperPath, "printf '%s\\n' \"$HOME\" | cat\n# café");
    const copiedQuotedWrapper = {
      args: { command: quotedWrapper }
    };
    await plugin["tool.execute.before"]({
      sessionID: "upstream-session-1",
      tool: "bash"
    }, copiedQuotedWrapper);
    assert.equal(
      copiedQuotedWrapper.args.command,
      wrappedCommand(wrapperPath, "printf '%s\\n' \"$HOME\" | cat\n# café")
    );

    const storedPart = {
      state: {
        input: { command: nestedWrapper },
        status: "completed"
      },
      tool: "bash",
      type: "tool"
    };
    const history = {
      messages: [{
        info: { sessionID: "upstream-session-1" },
        parts: [
          storedPart,
          {
            state: {
              input: { command: quotedWrapper },
              status: "completed"
            },
            tool: "bash",
            type: "tool"
          },
          {
            state: {
              input: { command: "printf ordinary" },
              status: "completed"
            },
            tool: "shell",
            type: "tool"
          }
        ]
      }, {
        info: { sessionID: "another-session" },
        parts: [storedPart]
      }]
    };
    await plugin["experimental.chat.messages.transform"]({}, history);
    assert.equal(history.messages[0].parts[0].state.input.command, command);
    assert.equal(history.messages[0].parts[1].state.input.command, "printf '%s\\n' \"$HOME\" | cat\n# café");
    assert.equal(history.messages[0].parts[2].state.input.command, "printf ordinary");
    assert.equal(history.messages[1].parts[0].state.input.command, nestedWrapper);
    assert.equal(storedPart.state.input.command, nestedWrapper);

    const unknown = {
      args: { command: "pwd" }
    };
    await assert.rejects(plugin["tool.execute.before"]({
      sessionID: "another-session",
      tool: "bash"
    }, unknown), /could not verify this conversation's tool access/u);
    assert.equal(unknown.args.command, "pwd");
  } finally {
    if (previousRegistry === undefined) {
      delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    } else {
      process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previousRegistry;
    }
    await rm(temporaryRoot, { force: true, recursive: true });
  }
});

test("native child helpers inherit only their registered parent's account, command control, and Helper preference", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-child-boundary-"));
  const registryPath = path.join(root, "sessions.json");
  const previous = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  t.after(async () => {
    if (previous === undefined) delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    else process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previous;
    await rm(root, { recursive: true, force: true });
  });
  const sessions = [{
    workdir: root, upstreamSessionId: "shared-parent", modelProviderId: "deepseek", helperModelId: "chosen-helper",
    promptContext: { scope: "session", conversationKind: "main", session: {
      managedGit: true, managedPreview: false, managedEnvironment: false, managedDatabaseRefresh: false
    } },
    env: { VIBE64_WRAPPER: "/managed/shared-session-wrapper" }
  }, {
    upstreamSessionId: "owner-parent", modelProviderId: "zai-coding-plan", helperModelId: "glm-5-flash",
    env: { VIBE64_WRAPPER: "/managed/owner-session-wrapper" }
  }];
  await writeFile(registryPath, JSON.stringify({ sessions }));
  process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
  await promisify(execFile)("git", ["init", "--quiet"], { cwd: root });
  await initializeGenesisProject({ projectRoot: root });
  const parents = { child: "shared-parent", grandchild: "child", "owner-child": "owner-parent", loop: "loop" };
  let reads = 0;
  const plugin = await Vibe64SessionEnvironment({ client: { session: {
    async get({ path: { id } }) {
      reads += 1;
      if (id === "broken") return { error: new Error("Unavailable") };
      return { data: { id, parentID: parents[id] } };
    }
  } } });
  for (const sessionID of ["shared-parent", "child", "grandchild"]) {
    const command = { args: { command: "git status --short" } };
    await plugin["tool.execute.before"]({ sessionID, tool: "bash" }, command);
    assert.equal(command.args.command, wrappedCommand(sessions[0].env.VIBE64_WRAPPER, "git status --short"));
    await plugin["tool.execute.before"]({ sessionID, tool: "bash" }, command);
    assert.equal(command.args.command, wrappedCommand(sessions[0].env.VIBE64_WRAPPER, "git status --short"));
    const history = { messages: [{ info: { sessionID }, parts: [{ type: "tool", tool: "bash", state: { input: command.args } }] }] };
    await plugin["experimental.chat.messages.transform"]({}, history);
    assert.equal(history.messages[0].parts[0].state.input.command, "git status --short");
    await plugin["tool.execute.before"]({ sessionID, tool: "task" }, { args: { subagent_type: "vibe64-helper-deepseek" } });
    const output = { message: { model: { providerID: "deepseek", modelID: "old-default" } } };
    await plugin["chat.message"]({ sessionID, agent: "vibe64-helper-deepseek" }, output);
    assert.deepEqual(output.message.model, { providerID: "deepseek", modelID: "chosen-helper" });
    await plugin["chat.params"]({ sessionID, agent: "vibe64-helper-deepseek", model: { providerID: "deepseek", id: "chosen-helper" } }, {});
    // Task filtering alone is insufficient: native @mentions can bypass it.
    await assert.rejects(plugin["tool.execute.before"]({ sessionID, tool: "task" }, { args: { subagent_type: "vibe64-helper-zai-coding-plan" } }), { message: "Choose the helper belonging to this session's selected AI account." });
    await assert.rejects(plugin["chat.message"]({ sessionID, agent: "vibe64-helper-zai-coding-plan" }, { message: {} }), { message: "This helper is not available through the session's selected AI account." });
    await assert.rejects(plugin["chat.params"]({ sessionID, agent: "vibe64-helper-zai-coding-plan", model: { providerID: "zai-coding-plan", id: "glm-5-flash" } }, {}), /selected AI account/u);
    await assert.rejects(plugin["chat.params"]({ sessionID, agent: "vibe64-helper-deepseek", model: { providerID: "zai-coding-plan", id: "glm-5-flash" } }, {}), /selected AI account/u);
    // On the selected account's own provider, a helper agent of another account, or another model than the chosen one, is refused as such.
    await assert.rejects(plugin["chat.params"]({ sessionID, agent: "vibe64-helper-zai-coding-plan", model: { providerID: "deepseek", id: "chosen-helper" } }, {}), { message: "This helper is not available through the session's selected AI account." });
    await assert.rejects(plugin["chat.params"]({ sessionID, agent: "vibe64-helper-deepseek", model: { providerID: "deepseek", id: "another-model" } }, {}), { message: "This helper is not available through the session's selected AI account." });
  }
  await plugin["tool.execute.before"]({ sessionID: "shared-parent", tool: "task" }, { args: { subagent_type: "vibe64-helper-deepseek", task_id: "grandchild" } });
  const inherited = { system: ["Project guidance"] };
  await plugin["experimental.chat.system.transform"]({ sessionID: "grandchild" }, inherited);
  const guidancePath = path.join(root, "genesis/engineering.md");
  const guidance = await readFile(guidancePath, "utf8");
  await writeFile(guidancePath, guidance.replace(/(## Project requirements\s*)[\s\S]*/u,
    "$1- REFRESH_CHECK_742: retain current application guidance.\n"));
  await plugin["experimental.chat.system.transform"]({ sessionID: "grandchild" }, inherited);
  assert.equal(inherited.system.length, 2);
  assert.match(inherited.system[1], /managed `git` and `gh` commands/u);
  assert.match(inherited.system[1], /REFRESH_CHECK_742/u);
  const currentInstructions = inherited.system[1];
  sessions[0].workdir = path.join(root, "missing-project");
  await writeFile(registryPath, JSON.stringify({ sessions }));
  await assert.rejects(
    plugin["experimental.chat.system.transform"]({ sessionID: "grandchild" }, inherited),
    /Project instructions could not be loaded/u
  );
  assert.equal(inherited.system[1], currentInstructions);
  sessions[0].workdir = root;
  await writeFile(registryPath, JSON.stringify({ sessions }));
  await plugin["experimental.chat.system.transform"]({ sessionID: "grandchild" }, inherited);
  assert.equal(inherited.system[1], currentInstructions);
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "shared-parent", tool: "task" }, { args: { subagent_type: "vibe64-helper-deepseek", task_id: "owner-child" } }), { message: "This helper conversation does not belong to the current session." });
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "shared-parent", tool: "task" }, { args: { subagent_type: "general", task_id: "owner-child" } }), { message: "This helper conversation does not belong to the current session." });
  await assert.rejects(plugin["chat.params"]({ sessionID: "grandchild", agent: "general", model: { providerID: "zai-coding-plan", id: "glm-5-flash" } }, {}), /selected AI account/u);
  const owner = { message: {} };
  await plugin["chat.message"]({ sessionID: "owner-child", agent: "vibe64-helper-zai-coding-plan" }, owner);
  assert.equal(owner.message.model.providerID, "zai-coding-plan");
  for (const sessionID of ["unknown", "loop"]) {
    const output = { args: { command: "pwd" } };
    await assert.rejects(plugin["tool.execute.before"]({ sessionID, tool: "bash" }, output), /could not verify this conversation's tool access/u);
    await assert.rejects(plugin["tool.execute.before"]({ sessionID, tool: "read" }, {}), /could not verify this conversation's tool access/u);
    await assert.rejects(plugin["chat.message"]({ sessionID, agent: "vibe64-helper-deepseek" }, { message: {} }), { message: "This helper is not available through the session's selected AI account." });
  }
  await assert.rejects(plugin["tool.execute.before"]({ sessionID: "broken", tool: "bash" }, { args: { command: "pwd" } }), /could not verify/u);
  assert.ok(reads < 100, "Parent cycles must terminate");
  sessions[0].helperModelId = "";
  await writeFile(registryPath, JSON.stringify({ sessions }));
  await assert.rejects(plugin["chat.message"]({ sessionID: "child", agent: "vibe64-helper-deepseek" }, { message: {} }), { message: "This helper is not available through the session's selected AI account." });
});

// 23 Dec 2026: before every inference, a helper conversation's history looked up its account once per message, each
// lookup reading the registry again and asking OpenCode for every parent up the chain, so the work grew with the
// conversation's length. Every message of one history now shares one lookup per conversation.
test("a helper conversation's history finds its account once per transform, however long it is", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-history-lookups-"));
  const registryPath = path.join(root, "sessions.json");
  const wrapperPath = "/managed/session-wrapper";
  const previous = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  t.after(async () => {
    if (previous === undefined) delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    else process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previous;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(registryPath, JSON.stringify({ sessions: [{
    upstreamSessionId: "parent", workdir: root, env: { VIBE64_WRAPPER: wrapperPath }
  }] }));
  process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
  const parents = { child: "parent", grandchild: "child" };
  let parentReads = 0;
  const plugin = await Vibe64SessionEnvironment({ client: { session: {
    async get({ path: { id } }) {
      parentReads += 1;
      return { data: { id, parentID: parents[id] } };
    }
  } } });
  async function lookupsFor(length) {
    parentReads = 0;
    const history = { messages: Array.from({ length }, () => ({
      info: { sessionID: "grandchild" },
      parts: [{ type: "tool", tool: "bash", state: { input: { command: wrappedCommand(wrapperPath, "pwd") } } }]
    })) };
    await plugin["experimental.chat.messages.transform"]({}, history);
    assert.ok(history.messages.every((message) => message.parts[0].state.input.command === "pwd"));
    return parentReads;
  }
  assert.equal(await lookupsFor(1), 2, "one read for each parent up the chain");
  assert.equal(await lookupsFor(50), 2, "a longer history asks for nothing more");
});

// 24 Dec 2026 (security pass): every session's turns share one OpenCode server, and its shell.env picked the
// environment by the shell's directory alone, so a command session A ran in session B's directory started with B's
// session control and command environment. A shell now gets its own conversation's environment, and only in that
// conversation's directory.
test("a shell started in another session's directory gets neither session's environment", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-shell-env-"));
  const registryPath = path.join(root, "sessions.json");
  const previous = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  t.after(async () => {
    if (previous === undefined) delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    else process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previous;
    await rm(root, { recursive: true, force: true });
  });
  const sourceA = path.join(root, "a", "source");
  const sourceB = path.join(root, "b", "source");
  await writeFile(registryPath, JSON.stringify({ sessions: [
    { upstreamSessionId: "session-a", workdir: sourceA, env: { VIBE64_SESSION_RENAME_CONTROL: "control-a", ONLY_A: "a" } },
    { upstreamSessionId: "session-b", workdir: sourceB, env: { VIBE64_SESSION_RENAME_CONTROL: "control-b", ONLY_B: "b" } }
  ] }));
  process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
  const plugin = await Vibe64SessionEnvironment({ client: { session: {
    async get({ path: { id } }) { return { data: { id, parentID: id === "helper-a" ? "session-a" : undefined } }; }
  } } });
  const shellEnv = async (input) => {
    const output = { env: {} };
    await plugin["shell.env"](input, output);
    return output.env;
  };

  const own = await shellEnv({ sessionID: "session-a", cwd: path.join(sourceA, "src") });
  assert.equal(own.VIBE64_SESSION_RENAME_CONTROL, "control-a");
  assert.equal(own.ONLY_A, "a");
  assert.equal((await shellEnv({ sessionID: "helper-a", cwd: sourceA })).ONLY_A, "a", "a helper shares its parent's");

  for (const input of [
    { sessionID: "session-a", cwd: sourceB },
    { sessionID: "helper-a", cwd: path.join(sourceB, "src") },
    { sessionID: "unregistered", cwd: sourceB }
  ]) {
    assert.deepEqual(await shellEnv(input), {}, `${input.sessionID} in ${input.cwd} gets no environment`);
  }
});

// 26 Dec 2026, data pass: every hook (each tool call's before and after, each inference's chat.params, each shell's
// environment) read and parsed the registry of every conversation on the shared OpenCode server to answer for one, so
// each agent step paid for every session's environment two or three times. A hook now parses the registry only when
// its file is another than the one parsed last: as often for 30 tool calls as for 3, and a replaced registry at once.
test("OpenCode's hooks parse the session registry once per version of its file, however many tool calls ask", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-opencode-registry-reads-"));
  const registryPath = path.join(root, "sessions.json");
  const previous = process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
  let registryReads = 0;
  const realReadFile = fsPromises.readFile;
  const mocked = t.mock.method(fsPromises, "readFile", function (file, ...rest) {
    if (String(file) === registryPath) registryReads += 1;
    return realReadFile.call(this, file, ...rest);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY;
    else process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = previous;
    await rm(root, { recursive: true, force: true });
  });
  // The registry as Vibe64 writes it (JSKIT's writeBindings): a whole new file renamed into place.
  const registered = (sessions) => ({ sessions: sessions.map((id) => ({ upstreamSessionId: id, workdir: path.join(root, id), env: {} })) });
  const replaceRegistry = async (sessions, settled = true) => {
    const temporary = `${registryPath}.tmp`;
    await writeFile(temporary, JSON.stringify(registered(sessions)));
    // Written long enough ago that no later write can share its time.
    if (settled) await utimes(temporary, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await rename(temporary, registryPath);
  };
  const sessions = Array.from({ length: 200 }, (_, index) => `session-${index}`);
  await replaceRegistry(sessions);
  process.env.VIBE64_OPENCODE_SESSION_ENV_REGISTRY = registryPath;
  const plugin = await Vibe64SessionEnvironment({ client: { session: { async get({ path: { id } }) { return { data: { id } }; } } } });
  const toolCalls = async (count, sessionID = "session-7") => {
    registryReads = 0;
    for (let index = 0; index < count; index += 1) {
      await plugin["tool.execute.before"]({ sessionID, tool: "read" }, { args: { filePath: "a.js" } });
      await plugin["chat.params"]({ sessionID, model: { providerID: undefined } }, {});
    }
    return registryReads;
  };
  const few = await toolCalls(3);
  const many = await toolCalls(30);
  t.diagnostic(`registry reads: ${few} for 3 tool calls, ${many} for 30`);
  assert.ok(few <= 1, `3 tool calls parse the registry at most once: ${few}`);
  assert.equal(many, 0, "30 more tool calls on the same registry parse it no more");

  // A registry replaced, even within its file system's time resolution, is read at the next hook, every time.
  await replaceRegistry([...sessions, "session-new"], false);
  await toolCalls(1, "session-new");
  await replaceRegistry([...sessions, "session-newer"], false);
  await toolCalls(1, "session-newer");
  await assert.rejects(toolCalls(1, "session-new"), /could not verify this conversation's tool access/u);
});
