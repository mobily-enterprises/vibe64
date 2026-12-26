import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { ordinaryCommand, recordHookEvent } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageHooks.js";
import { FILE_MAX_BYTES, coveragePlaces, readAtMost } from "../../packages/vibe64-terminals/src/server/readCoverage/coveragePlaces.js";

// 12 Dec 2026: Claude Code 2.1.308 stopped keeping a helper agent's Read result in its transcript, and Vibe64's read
// count, read back from that private format, fell to 548 of 3,008 files without a word. Reads now come from each
// engine's own hook as they happen (Claude Code's and Codex's PostToolUse, OpenCode's tool.execute.after), checked
// against the file at that moment; the payloads here are the ones each engine sent in a probe that day (Claude Code
// 2.1.346, Codex 0.177.3, OpenCode 1.18.31).
const FILES = {
  "src/a.js": "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  "src/b.js": Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
  "README.md": "# Shop\n"
};
const BRIEF = "Review the server: read src/ in full.";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-read-hooks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  for (const [name, text] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), text);
  }
  execFileSync("git", ["init", "-q", source]);
  const main = path.join(root, "claude", "conversation.jsonl");
  const helpers = path.join(root, "claude", "conversation", "subagents");
  await mkdir(helpers, { recursive: true });
  await writeFile(main, `${JSON.stringify({ type: "user", message: { role: "user", content: "Review it." } })}\n`);
  const transcripts = { main: [main], helpers: [], unmeasured: [] };
  // Claude Code keeps a helper's transcript beside the conversation's, its brief first.
  const helper = async (id, brief) => {
    const file = path.join(helpers, `agent-${id}.jsonl`);
    await writeFile(file, `${JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: brief } })}\n`);
    transcripts.helpers.push(file);
    return file;
  };
  const directory = path.join(root, "state");
  const coverage = createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => transcripts, stateDirectory: directory, resolveTurn: async () => null });
  const record = (engine, event) => recordHookEvent({ directory, sourceRoot: source, engine, event });
  const lines = (name) => FILES[name].replace(/\n$/u, "").split("\n");
  const numbered = (name) => lines(name).map((line, index) => `${String(index + 1).padStart(6)}\t${line}`).join("\n");
  // Claude Code 2.1.346's PostToolUse for a Read: its content with the final newline, counted as one more line.
  const claudeRead = (name, extra = {}) => record("claude", {
    hook_event_name: "PostToolUse", tool_name: "Read", transcript_path: main, cwd: source,
    tool_input: { file_path: path.join(source, name) },
    tool_response: { type: "text", file: { filePath: path.join(source, name), content: FILES[name], numLines: lines(name).length + 1,
      startLine: 1, totalLines: lines(name).length + 1 } },
    ...extra
  });
  const status = async (query) => Object.fromEntries((await coverage.read(query)).files.map((file) => [file.path, file.status]));
  return { root, source, main, transcripts, helper, directory, coverage, record, claudeRead, numbered, status };
}

// 24 Dec 2026: every helper's reads count, whatever its brief says (the deep run's brief filter is gone).
test("Claude Code: a helper's Read and a wrapped Bash print count as they happen, every helper's", async (t) => {
  const f = await fixture(t);
  await f.helper("a6eb3230850845f03", BRIEF);
  await f.helper("b111", "Fix the flaky test.");
  assert.equal(await f.claudeRead("src/a.js", { agent_id: "a6eb3230850845f03", agent_type: "general-purpose" }), 1);
  // Vibe64's PreToolUse hook wrapped the command; the reads are the command's as the agent wrote it.
  assert.equal(await f.record("claude", {
    hook_event_name: "PostToolUse", tool_name: "Bash", transcript_path: f.main, cwd: f.source, agent_id: "a6eb3230850845f03",
    tool_input: { command: `"$VIBE64_WRAPPER" 'printf "%s\\n" '"'"'# ledger'"'"' > /tmp/ledger.md; cat -n src/b.js'` },
    tool_response: { stdout: f.numbered("src/b.js"), stderr: "", interrupted: false }
  }), 1);
  // Another helper, with another brief, read README.md.
  await f.claudeRead("README.md", { agent_id: "b111" });
  assert.deepEqual(await f.status({ files: ["src/a.js", "src/b.js", "README.md"] }),
    { "src/a.js": "full", "src/b.js": "full", "README.md": "full" });
  const [read] = (await f.coverage.read({ files: ["src/a.js"] })).files[0].reads;
  assert.deepEqual([read.engine, read.agent, read.transcript, read.start, read.end, read.total, read.matches],
    ["claude", "helper", f.transcripts.helpers[0], 1, 3, 3, true]);
});

// PR-YP2CH49B, 23 Dec 2026: Claude Code's Read shows a CRLF file's lines without their CR, and the file's own lines kept
// it, so a full Read of mobile/android/gradlew.bat never counted. `cat` prints the CR; the line is the same either way.
test("Claude Code: a full Read or cat of a file with CRLF or mixed line ends counts as one with LF does", async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.source, "gradlew.bat"), "@echo off\r\nset A=1\r\n\r\nexit /b 0\r\n");
  await writeFile(path.join(f.source, "mixed.txt"), "one\r\ntwo\nthree\r\n");
  const read = (name, content, lines) => f.record("claude", {
    hook_event_name: "PostToolUse", tool_name: "Read", transcript_path: f.main, cwd: f.source,
    tool_input: { file_path: path.join(f.source, name) },
    tool_response: { type: "text", file: { filePath: path.join(f.source, name), content, numLines: lines, startLine: 1, totalLines: lines } }
  });
  assert.equal(await read("gradlew.bat", "@echo off\nset A=1\n\nexit /b 0\n", 5), 1);
  assert.equal(await read("mixed.txt", "one\ntwo\nthree\n", 4), 1);
  const bash = (command, stdout) => f.record("claude", {
    hook_event_name: "PostToolUse", tool_name: "Bash", transcript_path: f.main, cwd: f.source,
    tool_input: { command }, tool_response: { stdout, stderr: "", interrupted: false }
  });
  await writeFile(path.join(f.source, "shell.bat"), "rem a\r\nrem b\r\n");
  await writeFile(path.join(f.source, "numbered.bat"), "rem a\r\nrem b\r\n");
  assert.equal(await bash("cat shell.bat", "rem a\r\nrem b\r\n"), 1);
  assert.equal(await bash("cat -n numbered.bat", "     1\trem a\r\n     2\trem b\r\n"), 1);
  assert.deepEqual(await f.status({ files: ["gradlew.bat", "mixed.txt", "shell.bat", "numbered.bat"] }),
    { "gradlew.bat": "full", "mixed.txt": "full", "shell.bat": "full", "numbered.bat": "full" });
});

test("output an engine did not show the model whole, and lines that are not the file's, record nothing", async (t) => {
  const f = await fixture(t);
  const long = `${f.numbered("src/a.js")}\n${"x".repeat(30_001)}`;
  assert.equal(await f.record("claude", { hook_event_name: "PostToolUse", tool_name: "Bash", transcript_path: f.main, cwd: f.source,
    tool_input: { command: "cat -n src/a.js; printf x" }, tool_response: { stdout: long, stderr: "" } }), 0);
  assert.equal(await f.record("claude", { hook_event_name: "PostToolUse", tool_name: "Read", transcript_path: f.main, cwd: f.source,
    tool_input: { file_path: path.join(f.source, "README.md") },
    tool_response: { type: "text", file: { filePath: path.join(f.source, "README.md"), content: "# Old shop\n", numLines: 2, startLine: 1, totalLines: 2 } }
  }), 0);
  assert.deepEqual(await f.status({ files: ["src/a.js", "README.md"] }), { "src/a.js": "none", "README.md": "none" });
});

test("Codex: a helper thread's shell print counts, the helper known by its own rollout", async (t) => {
  const f = await fixture(t);
  const rollout = path.join(f.root, "codex", "rollout-helper.jsonl");
  await mkdir(path.dirname(rollout), { recursive: true });
  await writeFile(rollout, `${JSON.stringify({ type: "session_meta" })}\n`);
  f.transcripts.helpers.push(rollout);
  assert.equal(await f.record("codex", {
    hook_event_name: "PostToolUse", tool_name: "Bash", transcript_path: rollout, cwd: f.source, agent_id: "01a26810", agent_type: "default",
    turn_id: "t1", tool_use_id: "call_1", tool_input: { command: "cat -n src/a.js" }, tool_response: `${f.numbered("src/a.js")}\n`
  }), 1);
  const [read] = (await f.coverage.read({ files: ["src/a.js"] })).files[0].reads;
  assert.deepEqual([read.status ?? "full", read.engine, read.agent, read.transcript], ["full", "codex", "helper", rollout]);
});

test("OpenCode: reads and prints count, its helpers' too, so OpenCode is measured once its hook recorded a read", async (t) => {
  const f = await fixture(t);
  f.transcripts.unmeasured.push("OpenCode");
  const event = (sessionID, tool, args, output, metadata = {}, parentSessionID = "") =>
    f.record("opencode", { sessionID, parentSessionID, directory: f.source, tool, args, output, metadata });
  assert.equal((await f.coverage.read({ files: ["src/a.js"] })).unmeasured.join(), "OpenCode");
  await event("ses_main", "read", { filePath: "src/a.js" },
    `<path>${path.join(f.source, "src/a.js")}</path>\n<type>file</type>\n<content>\n1: const a = 1;\n2: const b = 2;\n3: const c = 3;\n\n(End of file - total 3 lines)\n</content>`,
    { truncated: false });
  await event("ses_child", "bash", { command: "cat -n src/b.js" }, `${f.numbered("src/b.js")}\n`, { exit: 0, truncated: false }, "ses_main");
  await event("ses_other", "bash", { command: "cat -n README.md" }, `${f.numbered("README.md")}\n`, { exit: 0, truncated: false }, "ses_main");
  // A helper's start is no read.
  assert.equal(await event("ses_main", "task", { prompt: `${BRIEF} Part 1.` }, "<task>done</task>", { sessionId: "ses_child", parentSessionId: "ses_main" }), 0);
  // Output OpenCode cut short is no read.
  await event("ses_main", "bash", { command: "cat src/b.js" }, FILES["src/b.js"], { truncated: true });
  const result = await f.coverage.read({ files: ["src/a.js", "src/b.js", "README.md"] });
  assert.deepEqual(result.unmeasured, []);
  assert.deepEqual(Object.fromEntries(result.files.map((file) => [file.path, [file.status, file.reads[0]?.agent]])),
    { "src/a.js": ["full", "main"], "src/b.js": ["full", "helper"], "README.md": ["full", "helper"] });
});

test("a run's window counts the hook reads after its marker, an engine's with transcripts and one without", async (t) => {
  const f = await fixture(t);
  // A hook read is filed at its transcript's size when the tool ended, where Claude Code then writes the tool's result.
  const result = async () => writeFile(f.main, `${await readFile(f.main, "utf8")}${JSON.stringify({ type: "user", message: { role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "…" }] } })}\n`);
  await f.claudeRead("src/a.js");
  await result();
  await f.record("opencode", { sessionID: "ses_main", directory: f.source, tool: "bash", args: { command: "cat -n src/a.js" },
    output: `${f.numbered("src/a.js")}\n`, metadata: {} });
  const marker = await f.coverage.mark();
  // The conversation goes on, then reads again.
  await writeFile(f.main, `${await readFile(f.main, "utf8")}${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "On." } })}\n`);
  assert.deepEqual(await f.status({ files: ["src/a.js", "src/b.js"], since: { marker } }), { "src/a.js": "none", "src/b.js": "none" });
  await f.claudeRead("src/b.js");
  await result();
  await f.record("opencode", { sessionID: "ses_main", directory: f.source, tool: "bash", args: { command: "cat -n src/a.js" },
    output: `${f.numbered("src/a.js")}\n`, metadata: {} });
  assert.deepEqual(await f.status({ files: ["src/a.js", "src/b.js"], since: { marker } }), { "src/a.js": "full", "src/b.js": "full" });
});

// 24 Dec 2026, security pass: a hook event is the session's AI's to write, and the editor that checks it reads what the
// session's units cannot. A Read, a cat or an OpenCode read of a file outside the session's source, its content guessed
// right, matched it and recorded a read; a cd into a folder outside proved the folder was there; a file of gigabytes was
// read whole. Now each records nothing, and the editor reads no file outside the source, nor more than its limit.
test("a hook event naming a file or folder outside the session's source records nothing, however it names it", async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.root, "private");
  await mkdir(outside, { recursive: true });
  const secret = "token = s3cret\n";
  await writeFile(path.join(outside, "secret.txt"), secret);
  await symlink(outside, path.join(f.source, "linked"));
  const claudeRead = (file, content = secret) => f.record("claude", { hook_event_name: "PostToolUse", tool_name: "Read", transcript_path: f.main,
    cwd: f.source, tool_input: { file_path: file },
    tool_response: { type: "text", file: { filePath: file, content, numLines: 2, startLine: 1, totalLines: 2 } } });
  const bash = (command, stdout, cwd = f.source) => f.record("claude", { hook_event_name: "PostToolUse", tool_name: "Bash",
    transcript_path: f.main, cwd, tool_input: { command }, tool_response: { stdout, stderr: "" } });
  assert.equal(await claudeRead(path.join(outside, "secret.txt")), 0);
  assert.equal(await claudeRead(path.join(f.source, "..", "private", "secret.txt")), 0);
  assert.equal(await claudeRead(path.join(f.source, "linked", "secret.txt")), 0);
  assert.equal(await bash(`cat ${path.join(outside, "secret.txt")}`, secret), 0);
  assert.equal(await bash("cat secret.txt", secret, outside), 0);
  assert.equal(await bash("cat ../private/*.txt", secret), 0);
  assert.equal(await bash("cat linked/secret.txt", secret), 0);
  // A folder outside is never entered: a read after a cd into one proves nothing about it.
  assert.equal(await bash(`for d in x; do cd ${outside} && cat -n ${path.join(f.source, "src/a.js")}; done`, f.numbered("src/a.js")), 0);
  assert.equal(await f.record("opencode", { sessionID: "ses_main", directory: outside, tool: "read", args: { filePath: "secret.txt" },
    output: "<content>\n1: token = s3cret\n</content>", metadata: {} }), 0);
  // A file larger than the limit is never read whole.
  const large = path.join(f.source, "large.txt");
  const content = `${"x".repeat(FILE_MAX_BYTES)}\n`;
  await writeFile(large, content);
  assert.equal(await claudeRead(large, content), 0);
  assert.equal(await readFile(path.join(f.directory, "hook-reads.jsonl"), "utf8").catch(() => ""), "");
  // Without the session's source, nothing is read at all.
  assert.equal(await recordHookEvent({ directory: f.directory, engine: "claude", event: { hook_event_name: "PostToolUse",
    tool_name: "Bash", transcript_path: f.main, cwd: f.source, tool_input: { command: "cat src/a.js" },
    tool_response: { stdout: FILES["src/a.js"], stderr: "" } } }), 0);
  // The session's own file still counts, read the same ways.
  assert.equal(await bash("cat src/a.js", FILES["src/a.js"]), 1);
  assert.equal(await claudeRead(path.join(f.source, "src/a.js"), FILES["src/a.js"]), 1);
});

test("read coverage reads a file only up to its limit, and never more than one byte past it", async (t) => {
  const f = await fixture(t);
  const places = await coveragePlaces(f.source, [], { maxBytes: 16 });
  await writeFile(path.join(f.source, "at.txt"), "x".repeat(16));
  await writeFile(path.join(f.source, "over.txt"), "x".repeat(4096));
  assert.equal(await places.text(path.join(f.source, "at.txt")), "x".repeat(16));
  assert.equal(await places.text(path.join(f.source, "over.txt")), null);
  // However large the file, or grown since its size was taken, at most the limit and one byte are read.
  const handle = await open(path.join(f.source, "over.txt"), "r");
  t.after(() => handle.close());
  let read = 0;
  const counted = { stat: () => handle.stat(), read: async (...args) => {
    const result = await handle.read(...args);
    read += result.bytesRead;
    return result;
  } };
  assert.equal(await readAtMost(counted, 16), null);
  assert.equal(read, 17);
});

test("a command Vibe64 wrapped is the agent's command again, a wrapper the agent wrote itself is kept", () => {
  assert.equal(ordinaryCommand(`"$VIBE64_WRAPPER" 'cat -n '"'"'a b.js'"'"''`), "cat -n 'a b.js'");
  assert.equal(ordinaryCommand(`"$VIBE64_WRAPPER" '"$VIBE64_WRAPPER" '"'"'ls'"'"''`), "ls");
  assert.equal(ordinaryCommand("cat -n a.js"), "cat -n a.js");
  // A subagent's wrapped command names its agent first (agentSessionCommandHook.js); it is the agent's command all the same.
  assert.equal(ordinaryCommand(`VIBE64_AGENT_ID=a6eb3230850845f03 "$VIBE64_WRAPPER" 'cat -n '"'"'a b.js'"'"''`), "cat -n 'a b.js'");
  assert.equal(ordinaryCommand(`VIBE64_AGENT_ID=a;id "$VIBE64_WRAPPER" 'ls'`), `VIBE64_AGENT_ID=a;id "$VIBE64_WRAPPER" 'ls'`);
});

test("the session hook hands Claude Code's and Codex's PostToolUse to the session's control and stays silent, even with none", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-read-hook-client-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, "control.sock");
  const requests = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push({ url: request.url, body: JSON.parse(body) });
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, reads: 1 }));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const hook = fileURLToPath(new URL("../../packages/vibe64-runtime/src/server/agentSessionCommandHook.js", import.meta.url));
  const run = (args, env, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
  const control = { socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" };
  const event = { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "/x/a.js" }, tool_response: { type: "text" } };
  const sent = await run(["claude"], { VIBE64_SESSION_RENAME_CONTROL: JSON.stringify(control) }, event);
  assert.deepEqual(sent, { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(requests, [{ url: "/agent-session-command/read-hook",
    body: { token: "token-1", sessionId: "session-1", generationId: "generation-1", engine: "claude", event } }]);
  // No control, or the control gone: the tool is no worse off.
  assert.deepEqual(await run(["codex"], {}, event), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(await run(["codex"], { VIBE64_SESSION_RENAME_CONTROL: JSON.stringify({ ...control, socketPath: path.join(root, "gone.sock") }) }, event),
    { code: 0, stdout: "", stderr: "" });
  assert.equal(requests.length, 1);
});
