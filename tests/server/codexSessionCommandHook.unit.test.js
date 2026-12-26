import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const hookPath = fileURLToPath(new URL(
  "../../packages/vibe64-runtime/src/server/agentSessionCommandHook.js",
  import.meta.url
));

function runHook(input = {}) {
  return runHookText(JSON.stringify(input));
}

function runHookText(text) {
  const result = spawnSync(process.execPath, [hookPath], {
    encoding: "utf8",
    input: text
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// A hook that fails, or allows by printing nothing, lets the agent run the original command outside the session's
// wrapper: input it cannot read (a heredoc over its size limit, text that is not a JSON object) is refused instead.
test("A shell command the hook cannot read is refused, never run outside the session's wrapper", () => {
  const oversized = JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: `cat > notes.txt <<'EOF'\n${"x".repeat(2 * 1024 * 1024)}\nEOF` }
  });
  for (const [label, text] of [["oversized", oversized], ["not JSON", "{\"tool_name\": \"Bash\""], ["not an object", "[]"]]) {
    const output = runHookText(text);
    assert.equal(output.hookSpecificOutput.permissionDecision, "deny", label);
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /could not read/u, label);
  }
});

// Both engines register this hook only as PreToolUse on Bash (Claude Code's matcher "Bash", Codex's "^Bash$"), so
// input it reads in that mode that is not a PreToolUse Bash call is a call it cannot bind: refused, never allowed by
// printing nothing.
test("A shell call whose hook input is not a PreToolUse Bash call is refused, never run outside the session's wrapper", () => {
  for (const [label, input] of [
    ["no event name", { tool_name: "Bash", tool_input: { command: "id" } }],
    ["another event", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "id" } }],
    ["no tool name", { hook_event_name: "PreToolUse", tool_input: { command: "id" } }],
    ["empty object", {}]
  ]) {
    const output = runHook(input);
    assert.equal(output.hookSpecificOutput.permissionDecision, "deny", label);
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /could not bind this shell command/u, label);
  }
});

test("Codex rewrites every Bash tool command through the session-owned command wrapper", () => {
  const command = "/usr/bin/google-chrome --headless https://example.test >/tmp/chrome.log 2>&1 &";
  const output = runHook({
    hook_event_name: "PreToolUse",
    tool_input: { command },
    tool_name: "Bash"
  });

  assert.equal(output.hookSpecificOutput.permissionDecision, "allow");
  const rewritten = output.hookSpecificOutput.updatedInput.command;
  assert.match(rewritten, /VIBE64_WRAPPER/u);
  assert.equal(rewritten, `"$VIBE64_WRAPPER" '${command}'`);
  assert.doesNotMatch(rewritten, /Reconnect the assistant/u);
});

// The defect pass (26 Dec 2026): the repeated-command count told five helpers' single runs of one command apart from
// one agent's five runs only when the command names its agent. Claude Code's hook input names a subagent (agent_id,
// only inside one); the wrapped command carries it as VIBE64_AGENT_ID, and only when it has an id's shape.
test("A Claude Code subagent's command carries its agent id to the wrapper; an id of any other shape is left out", () => {
  const command = "cat -n 'a b.js'";
  const wrapped = (input) => runHook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...input })
    .hookSpecificOutput.updatedInput.command;
  assert.equal(wrapped({ agent_id: "a6eb3230850845f03" }), `VIBE64_AGENT_ID=a6eb3230850845f03 "$VIBE64_WRAPPER" 'cat -n '"'"'a b.js'"'"''`);
  // The Main agent's command, and one whose id is not an id, keep the plain shape.
  for (const agentId of [undefined, "", "a b", "x;id", "$(id)", "a".repeat(65), 7, { id: "a1" }]) {
    assert.equal(wrapped({ agent_id: agentId }), `"$VIBE64_WRAPPER" 'cat -n '"'"'a b.js'"'"''`, String(agentId));
  }
  assert.equal(wrapped({ agent_id: "a".repeat(64) }), `VIBE64_AGENT_ID=${"a".repeat(64)} "$VIBE64_WRAPPER" 'cat -n '"'"'a b.js'"'"''`);
});

test("Codex denies a Bash tool call without command text", () => {
  const output = runHook({
    hook_event_name: "PreToolUse",
    tool_input: {},
    tool_name: "Bash"
  });

  assert.equal(output.hookSpecificOutput.permissionDecision, "deny");
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /without valid command text/u);
});

test("The shared Claude/Codex shell hook retains native background and timeout settings", () => {
  for (const settings of [
    { run_in_background: true, timeout: 7200000, description: "Run the reference server" },
    { run_in_background: false, timeout: 5000, description: "Read server status" }
  ]) {
    const input = { command: "printf '%s' 'reference server'", ...settings };
    const output = runHook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: input });
    const { command, ...retained } = output.hookSpecificOutput.updatedInput;
    assert.equal(output.hookSpecificOutput.permissionDecision, "allow");
    assert.deepEqual(retained, settings);
    assert.match(command, /^"\$VIBE64_WRAPPER" /u);
  }
});
