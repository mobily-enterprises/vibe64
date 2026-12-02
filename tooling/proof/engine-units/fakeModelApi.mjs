// The engine units proof's model provider (README.md beside this file): a local HTTP server that answers each AI
// engine's model calls in API-key mode, so no engine reaches a real provider or needs a real account. It speaks the
// three wire formats the three engines use here: Anthropic's Messages API (Claude Code), OpenAI's Responses API
// (Codex) and OpenAI's Chat Completions API (OpenCode, through the OpenAI-compatible provider Vibe64 gives an owner's
// own model server). Each engine sends its own fake key, which picks the shell commands scripted for it. While the
// conversation carries fewer tool results than there are commands, a turn that offers a shell tool is answered with
// one call of that tool running the next command; then the answer is a short text and the turn ends. Every request
// is recorded, with the key it carried and the tool results it brought back.

import http from "node:http";
import { gunzipSync, zstdDecompressSync } from "node:zlib";

const FINAL_TEXT = "The engine units proof's command finished.";

function sse(response, events, { named }) {
  response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
  for (const event of events) {
    response.write(`${named ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function requestKey(request) {
  const bearer = /^Bearer\s+(.+)$/iu.exec(String(request.headers.authorization || ""));
  return String(request.headers["x-api-key"] || bearer?.[1] || "").trim();
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => textOf(part?.text ?? part?.content ?? part?.output ?? "")).join("\n");
  return content && typeof content === "object" ? textOf(content.text ?? content.content ?? content.output ?? "") : "";
}

// Anthropic's Messages API. The shell tool is Claude Code's "Bash" or OpenCode's "bash"; OpenCode's needs a
// description, which Claude Code's takes too.
function messagesAnswer(body, commands) {
  const tool = (Array.isArray(body.tools) ? body.tools : []).find((entry) => /^bash$/iu.test(String(entry?.name || "")));
  const results = (Array.isArray(body.messages) ? body.messages : [])
    .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
    .filter((part) => part?.type === "tool_result");
  const command = commands[results.length] || "";
  const callTool = Boolean(tool && command);
  const content = callTool
    ? [{ type: "tool_use", id: `toolu_proof${Date.now()}`, name: tool.name, input: { command, description: "Run the engine units proof's probe" } }]
    : [{ type: "text", text: FINAL_TEXT }];
  return { callTool, command, content, stopReason: callTool ? "tool_use" : "end_turn", toolResults: results.map((part) => textOf(part.content)), toolName: tool?.name || "" };
}

function messagesEvents(model, answer) {
  const id = `msg_proof${Date.now()}`;
  const usage = { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const events = [{ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } }];
  answer.content.forEach((block, index) => {
    if (block.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: answer.stopReason, stop_sequence: null }, usage: { output_tokens: 10 } });
  events.push({ type: "message_stop" });
  return events;
}

// OpenAI's Responses API, as Codex sends it: its shell is code mode's `exec` custom tool (whose script calls
// tools.exec_command), or a function tool (shell_command, exec_command or shell), whichever the request offers.
function responsesTools(body) {
  return [...(Array.isArray(body.tools) ? body.tools : []),
    ...(Array.isArray(body.input) ? body.input : []).filter((item) => item?.type === "additional_tools").flatMap((item) => item.tools || [])]
    .flatMap((tool) => (tool?.type === "namespace" ? (tool.tools || []).map((nested) => ({ ...nested, namespace: tool.name })) : [tool]));
}

function responsesAnswer(body, commands) {
  const input = Array.isArray(body.input) ? body.input : [];
  const outputs = input.filter((item) => ["custom_tool_call_output", "function_call_output"].includes(item?.type));
  const tools = responsesTools(body);
  const id = `proof_${Date.now()}`;
  const message = { id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: FINAL_TEXT, annotations: [] }] };
  const toolResults = outputs.map((item) => textOf(item.output));
  const command = commands[outputs.length] || "";
  if (!command) return { callTool: false, command, item: message, toolName: "", toolResults };
  const exec = tools.find((tool) => tool?.type === "custom" && tool.name === "exec");
  if (exec) {
    return {
      callTool: true,
      item: { id, call_id: id, type: "custom_tool_call", name: exec.name, ...(exec.namespace ? { namespace: exec.namespace } : {}),
        input: `text(await tools.exec_command(${JSON.stringify({ cmd: command, login: false })}));`, status: "completed" },
      command,
      toolName: "exec (code mode's exec_command)",
      toolResults
    };
  }
  const functions = new Map(tools.filter((tool) => tool?.type === "function").map((tool) => [tool.name, tool]));
  const shell = [["shell_command", { command }], ["exec_command", { cmd: command }], ["shell", { command: ["bash", "-lc", command] }]]
    .find(([name]) => functions.has(name));
  if (!shell) return { callTool: false, command: "", item: message, toolName: "", toolResults };
  const [name, args] = shell;
  const tool = functions.get(name);
  return {
    callTool: true,
    item: { id, call_id: id, type: "function_call", name, ...(tool.namespace ? { namespace: tool.namespace } : {}), arguments: JSON.stringify(args), status: "completed" },
    command,
    toolName: name,
    toolResults
  };
}

function responsesEvents(item) {
  const result = { id: item.id, object: "response", created_at: Math.floor(Date.now() / 1000), status: "completed", output: [item],
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } };
  return [
    { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: result }
  ];
}

// OpenAI's Chat Completions API, as OpenCode's OpenAI-compatible provider sends it: its shell is the "bash" function,
// whose arguments take a description too.
function chatAnswer(body, commands) {
  const tool = (Array.isArray(body.tools) ? body.tools : []).find((entry) => /^bash$/iu.test(String(entry?.function?.name || "")));
  const results = (Array.isArray(body.messages) ? body.messages : []).filter((message) => message?.role === "tool");
  const command = commands[results.length] || "";
  return {
    callTool: Boolean(tool && command),
    command,
    toolName: tool?.function?.name || "",
    toolResults: results.map((message) => textOf(message.content))
  };
}

function chatEvents(model, answer) {
  const id = `chatcmpl-proof${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null) => ({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] });
  const events = [chunk({ role: "assistant", content: "" })];
  if (answer.callTool) {
    events.push(chunk({ tool_calls: [{ index: 0, id: `call_proof${Date.now()}`, type: "function",
      function: { name: answer.toolName, arguments: JSON.stringify({ command: answer.command, description: "Run the engine units proof's probe" }) } }] }));
    events.push(chunk({}, "tool_calls"));
  } else {
    events.push(chunk({ content: FINAL_TEXT }));
    events.push(chunk({}, "stop"));
  }
  events.push({ ...chunk({}), choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
  return events;
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  let raw = Buffer.concat(chunks);
  if (request.headers["content-encoding"] === "zstd") raw = zstdDecompressSync(raw);
  if (request.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
  return raw.length ? JSON.parse(raw.toString("utf8")) : {};
}

/**
 * Starts the fake model API on loopback.
 * @param {{ commands: Map<string, string[]> }} options each engine's fake key, and the shell commands its turn runs, in order
 * @returns {Promise<{ url: string, requests: object[], close: () => Promise<void> }>}
 */
export async function startFakeModelApi({ commands }) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const key = requestKey(request);
    const route = new URL(request.url, "http://loopback").pathname;
    const record = { at: new Date().toISOString(), key, method: request.method, route };
    requests.push(record);
    try {
      if (request.method === "GET" && /\/models$/u.test(route)) {
        json(response, 200, { data: [], models: [], object: "list" });
        return;
      }
      if (request.method !== "POST") {
        record.answer = "not found";
        json(response, 404, { error: { message: "The engine units proof's model API has no such route." } });
        return;
      }
      const body = await readBody(request);
      const scripted = commands.get(key) || [];
      // The tools the engine offered (none for a side call, such as a session title's).
      record.offered = (Array.isArray(body.tools) ? body.tools : []).map((tool) => String(tool?.name || tool?.function?.name || tool?.type || ""));
      record.known = commands.has(key);
      if (/\/messages\/count_tokens$/u.test(route)) {
        json(response, 200, { input_tokens: 10 });
        return;
      }
      if (/\/messages$/u.test(route)) {
        const answer = messagesAnswer(body, scripted);
        Object.assign(record, { api: "messages", callTool: answer.callTool, command: answer.command, toolName: answer.toolName, toolResults: answer.toolResults });
        const model = String(body.model || "proof-model");
        if (body.stream) {
          sse(response, messagesEvents(model, answer), { named: true });
        } else {
          json(response, 200, { id: `msg_proof${Date.now()}`, type: "message", role: "assistant", model, content: answer.content,
            stop_reason: answer.stopReason, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
        }
        return;
      }
      if (/\/responses$/u.test(route)) {
        const answer = responsesAnswer(body, scripted);
        Object.assign(record, { api: "responses", callTool: answer.callTool, command: answer.command, toolName: answer.toolName, toolResults: answer.toolResults });
        sse(response, responsesEvents(answer.item), { named: false });
        return;
      }
      if (/\/chat\/completions$/u.test(route)) {
        const answer = chatAnswer(body, scripted);
        Object.assign(record, { api: "chat", callTool: answer.callTool, command: answer.command, toolName: answer.toolName, toolResults: answer.toolResults });
        response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        for (const event of chatEvents(String(body.model || "proof-model"), answer)) response.write(`data: ${JSON.stringify(event)}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      record.answer = "not found";
      json(response, 404, { error: { message: "The engine units proof's model API has no such route." } });
    } catch (error) {
      record.error = String(error?.stack || error);
      if (!response.headersSent) json(response, 500, { error: { message: "The engine units proof's model API failed." } });
      else response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    })
  };
}

export { FINAL_TEXT };
