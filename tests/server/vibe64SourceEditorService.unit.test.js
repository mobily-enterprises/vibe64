import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { watch } from "node:fs";
import { chmod, lstat, mkdtemp, mkdir, open, readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { __testables, sourceEditorPathExcluded } from "../../packages/vibe64-source-editor/src/server/filePolicy.js";
import { createService } from "../../packages/vibe64-source-editor/src/server/service.js";
import { indexedSymbolSelection } from "../../packages/vibe64-source-editor/src/server/explanations.js";
import { createSourceEditorExplanationCache } from "../../packages/vibe64-source-editor/src/server/explanationCache.js";
import { cleanupSourceEditorExplanations } from "../../packages/vibe64-source-editor/src/server/explanationCleanup.js";
import {
  shouldCleanupSourceEditorExplanationRecord,
  sourceEditorExplanationMemoryKey,
  upsertSourceEditorExplanationCleanupRecord
} from "../../packages/vibe64-source-editor/src/server/explanationRecords.js";
import { sourceEditorExplanationFollowupMessage, sourceEditorExplanationPromptCode } from "../../packages/vibe64-source-editor/src/server/explanationText.js";
import { sourceEditorLanguageForPath } from "../../packages/vibe64-source-editor/src/server/sourceEditorLanguage.js";
import { readSourceInterpretations } from "../../packages/vibe64-source-editor/src/server/sourceInterpretations.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "@local/vibe64-core/server/sessionSourcePath";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import {
  VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT,
  VIBE64_SOURCE_EDITOR_SYNC_ERROR_EVENT,
  VIBE64_SOURCE_EDITOR_SYNC_READY_EVENT
} from "@local/vibe64-core/server/sourceEditorRealtimeEvents";

const { pathMatchesPolicyPattern } = __testables;

const RIPGREP_AVAILABLE = spawnSync("rg", ["--version"], {
  encoding: "utf8"
}).status === 0;
// Skipped only where the capability is absent: a test machine's public server run (`npm run verify:public`, whose
// `test:full` runs this file) has ripgrep, so a skip printed there means that machine lacks it. To run these tests anywhere
// else, install ripgrep (`rg`) and run this file with `npm test -- tests/server/vibe64SourceEditorService.unit.test.js`.
const RIPGREP_SKIP_REASON = "ripgrep (rg) is not installed here; a test machine's public server run covers this test";
// A root process reads any folder whatever its permissions, so a locked folder cannot be made here; the test
// machines' public server run is not root and covers it.
const ROOT_SKIP_REASON = "this run is root, which reads a locked folder; a test machine's non-root public server run covers this test";

function resolvedSourceExplanationProfile() {
  return {
    limits: {
      maxInputCharacters: 80_000,
      maxOutputCharacters: 32_000,
      timeoutMs: 180_000
    },
    model: "gpt-5.6-luna",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId: "source_explanation"
  };
}

function sourceRoutingDecision(engineId = "codex", connectionIdentity = "codex-account-fixture-v1") {
  return { available: true, effectiveSelection: { engineId, modelId: "gpt-5.6-luna",
    modelProviderId: "openai", agentId: "build", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}`,
    schema: "vibe64.assistant-selection.v1" }, connectionIdentity };
}

function structuredExplanation(answer = "") {
  return JSON.stringify({ answer });
}

// A stream whose events nobody reads.
const unreadStream = Object.freeze({ emit() {}, isClosed: () => false });

// Runs one explanation stream and returns its final result in response form:
// { ok: true, explanation, events } or the streamed error response.
async function streamResult(run) {
  const events = [];
  await run({ emit: (event) => events.push(event), isClosed: () => false });
  const error = events.find((event) => event.type === "source-explanation.error");
  if (error) {
    const { type: _type, ...response } = error;
    return { ...response, events };
  }
  const finished = events.findLast((event) => event.type.endsWith(".finished"));
  return { ok: true, explanation: finished?.explanation, events };
}

// The source text a Helper turn was asked to explain.
function promptCode(prompt = "") {
  return prompt.match(/\n(?:Selected code|File contents|File excerpt):\n```\n([\s\S]*?)\n```\n/u)?.[1];
}

function explainSource(service, input) {
  return streamResult((stream) => service.streamExplanation(input, stream));
}

function followUpSource(service, input) {
  return streamResult((stream) => service.streamExplanationFollowup(input, stream));
}

// What a fixture generator's answer may hold: the fields the fixture's Helper turn reads.
const FIXTURE_HELPER_ANSWER_FIELDS = new Set(["agentThreadId", "agentTurnId", "body", "executionProfile"]);

function sourceMetadata(sourceRoot) {
  return {
    source_kind: "session_clone",
    source_path: sourceRoot,
    source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
  };
}

// Closes the service first (it owns the filename and content indexes, whose refresh may still be writing), then
// removes the root; closing twice is safe.
async function removeSourceEditorFixture({ root, service }) {
  await service.close();
  await rm(root, { recursive: true, force: true });
}

async function createSourceEditorFixture({
  agentAccountIdentitySignature = "codex-account-fixture-v1",
  agentProviderId = "",
  explanationCacheNow = Date.now,
  explanationFollowupGenerator = null,
  explanationGenerator = null,
  extraFiles = [],
  logger = undefined,
  sessionState = null,
  sourceFileObserver = undefined,
  terminals = null,
  writeExclusive = null
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-source-editor-"));
  const sessionId = "session-1";
  const temporaryRoot = path.join(root, "runtime-temp");
  const sourceEditorTempRoot = path.join(
    temporaryRoot,
    "vibe64-source-editor",
    crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 24)
  );
  const sourceRoot = path.join(root, "managed-source", "sessions", "active", sessionId, "source");
  await mkdir(temporaryRoot, {
    recursive: true
  });
  await mkdir(path.join(sourceRoot, "src"), {
    recursive: true
  });
  await mkdir(path.join(sourceRoot, "src", "index"), {
    recursive: true
  });
  await mkdir(path.join(sourceRoot, "src", "pages", "admin"), {
    recursive: true
  });
  await mkdir(path.join(sourceRoot, "node_modules", "pkg"), {
    recursive: true
  });
  await mkdir(path.join(sourceRoot, "dist"), {
    recursive: true
  });
  await writeFile(path.join(sourceRoot, "src", "app.js"), "console.log('one');\n");
  await writeFile(path.join(sourceRoot, "src", "index", "pages.jsx"), "export default null;\n");
  await writeFile(path.join(sourceRoot, "src", "pages", "admin", "index.jsx"), "export default null;\n");
  await writeFile(path.join(sourceRoot, "src", "pages", "dashboard.jsx"), "export default null;\n");
  await writeFile(path.join(sourceRoot, "src", "pages-index.jsx"), "export default null;\n");
  await writeFile(
    path.join(sourceRoot, "src", "search-target-with-a-long-file-name.js"),
    "export const visibleNeedle = 'source editor visible needle';\n"
  );
  await writeFile(path.join(sourceRoot, "node_modules", "pkg", "index.js"), "module.exports = 'source editor hidden needle';\n");
  await writeFile(path.join(sourceRoot, "dist", "bundle.js"), "source editor hidden needle\n");
  for (const file of extraFiles) {
    const relativePath = String(file?.path || "").replaceAll("\\", "/");
    if (!relativePath) {
      continue;
    }
    const absolutePath = path.join(sourceRoot, relativePath);
    await mkdir(path.dirname(absolutePath), {
      recursive: true
    });
    await writeFile(absolutePath, String(file?.text ?? ""));
  }

  const helperScopes = [];
  const fixtureTerminalService = {
    async resolveAssistantPurpose() {
      const providerId = typeof agentProviderId === "function" ? agentProviderId() : agentProviderId;
      const connectionIdentity = typeof agentAccountIdentitySignature === "function"
        ? agentAccountIdentitySignature() : agentAccountIdentitySignature;
      return sourceRoutingDecision(providerId || "codex", connectionIdentity);
    },
    resolveEphemeralAgentExecutionProfile() {
      const providerId = typeof agentProviderId === "function" ? agentProviderId() : agentProviderId;
      return { ...resolvedSourceExplanationProfile(), providerId: providerId || "codex" };
    },
    async deleteEphemeralAgentConversation(_scope, input) {
      return input.conversationId ? { ok: false, error: "No native cleanup mock supplied." } : { ok: true };
    },
    ...(terminals || {})
  };
  // Shorthand for cache, admission and identity tests: answer each Helper turn
  // from a generator given the turn input (its prompt holds the code and the
  // question) and returning its answer text, or { body, executionProfile,
  // agentThreadId, agentTurnId }. Follow-up turns continue an existing
  // conversation and use the follow-up generator.
  if (!fixtureTerminalService.runEphemeralAgentChatTurn && (explanationGenerator || explanationFollowupGenerator)) {
    fixtureTerminalService.runEphemeralAgentChatTurn = async (_scope, input, options) => {
      const generator = input.threadId ? explanationFollowupGenerator : explanationGenerator;
      const answer = await generator(input, options);
      if (answer && typeof answer === "object") {
        // A field the Helper turn never carries would only look checked.
        assert.deepEqual(Object.keys(answer).filter((key) => !FIXTURE_HELPER_ANSWER_FIELDS.has(key)), [],
          "a fixture generator returns only what a Helper turn carries");
      }
      return {
        ok: true,
        executionProfile: answer?.executionProfile || resolvedSourceExplanationProfile(),
        text: structuredExplanation(answer?.body ?? answer),
        threadId: answer?.agentThreadId || "",
        turnId: answer?.agentTurnId || ""
      };
    };
  }
  for (const method of ["resolveEphemeralAgentExecutionProfile", "runEphemeralAgentChatTurn", "deleteEphemeralAgentConversation", "stopEphemeralAgentConversation"]) {
    const operation = fixtureTerminalService[method];
    if (typeof operation !== "function") continue;
    fixtureTerminalService[method] = async (scope, input, options = {}) => {
      assert.match(scope.id, /^source_[a-f0-9-]+$/u);
      assert.equal(scope.workdir, path.join(root, "state/assistant-helpers", scope.id, "workdir"));
      assert.deepEqual(scope.environment, {});
      assert.equal(options.session, undefined);
      assert.equal(options.runtime, undefined);
      assert.equal(options.assistantSelection.engineId.length > 0, true);
      helperScopes.push(scope);
      if (method !== "runEphemeralAgentChatTurn") return operation(scope, input, options);
      // This test boundary stands in for the manager: AbortSignal stops the exact
      // observed native turn and settlement waits for its acknowledgement.
      let conversationId = input.threadId || "";
      let runId = "";
      let stopping;
      const abort = () => {
        if (conversationId && runId) {
          stopping = fixtureTerminalService.stopEphemeralAgentConversation(scope, {
            conversationId, runId, executionProfile: input.executionProfile
          }, options);
          void stopping.catch(() => {});
        }
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      try {
        return await operation(scope, input, { ...options, async onEvent(event) {
          if (event.type === "thread") conversationId = event.threadId;
          if (event.type === "turn") runId = event.turnId;
          await options.onEvent?.(event);
        } });
      } finally {
        options.signal?.removeEventListener("abort", abort);
        await stopping;
        options.signal?.throwIfAborted();
      }
    };
  }
  const serviceOptions = {
    explanationCacheNow,
    logger: logger || console,
    project: {
      async createRuntime() {
        return {
          stateRoot: path.join(root, "state"),
          get adapter() {
            throw new Error("The neutral source editor must not inspect a legacy adapter.");
          },
          async getSession(sessionId = "") {
            const providerId = typeof agentProviderId === "function"
              ? agentProviderId()
              : agentProviderId;
            const currentSessionState = typeof sessionState === "function"
              ? sessionState()
              : (sessionState || {});
            return {
              ...currentSessionState,
              metadata: {
                assistant_selection: JSON.stringify({ ...sourceRoutingDecision(providerId || "codex").effectiveSelection, modelId: "gpt-6-astra" }),
                ...sourceMetadata(path.join(path.dirname(path.dirname(sourceRoot)), sessionId, "source")),
                ...(providerId ? { agent_identity_provider: providerId } : {}),
                ...(currentSessionState.metadata || {})
              },
              sessionId,
              sourceReady: true
            };
          },
          getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: {
            runSessionExclusive: typeof writeExclusive === "function"
              ? writeExclusive
              : async (_sessionId, _operationName, operation) => ({ acquired: true, value: await operation() })
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    sourceFileObserver,
    terminals: fixtureTerminalService,
    temporaryRoot
  };
  const service = createService(serviceOptions);

  return {
    root,
    service,
    helperScopes,
    restartService: () => createService(serviceOptions),
    sourceEditorTempRoot,
    sourceRoot
  };
}

test("interface explanations separate Description and Steps caches and reject changed symbol source", async t => {
  const prompts = [];
  const fixture = await createSourceEditorFixture({ terminals: {
    async runEphemeralAgentChatTurn(_sessionId, input) {
      prompts.push(input.prompt);
      return { ok: true, executionProfile: resolvedSourceExplanationProfile(), text: structuredExplanation(`Explanation ${prompts.length}.`), threadId: `interface-thread-${prompts.length}`, turnId: `interface-turn-${prompts.length}` };
    }
  } });
  t.after(() => removeSourceEditorFixture(fixture));
  const expectedHash = crypto.createHash("sha256").update("console.log('one');\n").digest("hex");
  async function run(presentation, id, hash = expectedHash) {
    const events = [];
    await fixture.service.streamExplanation({ path: "src/app.js", sessionId: "session-1", startLine: 1, startColumn: 1, endLine: 1, endColumn: 20, presentation, expectedHash: hash, explanationId: id }, { emit: event => events.push(event), isClosed: () => false });
    return events;
  }
  const description = await run("description", "exp_interface_description");
  const steps = await run("steps", "exp_interface_steps");
  const cached = await run("description", "exp_interface_cached");
  assert.equal(description.find(event => event.type === "source-explanation.finished").explanation.sourceRange.presentation, "description");
  assert.equal(steps.find(event => event.type === "source-explanation.finished").explanation.sourceRange.presentation, "steps");
  assert.match(description.find(event => event.type === "source-explanation.finished").explanation.promptVersion, /:description:.*:overview-v6$/u);
  assert.match(steps.find(event => event.type === "source-explanation.finished").explanation.promptVersion, /:steps:.*:pseudocode-v6$/u);
  assert.equal(cached.find(event => event.type === "source-explanation.finished").explanation.engine, "agent-cache");
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Do not emit pseudocode or pseudo-variables/u);
  assert.match(prompts[1], /numbered steps in English as pseudocode/u);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /Include \*\*Inputs\*\* and \*\*Outputs and use\*\* only when/u);
  assert.match(prompts[1], /\*\*Steps\*\* with at most 12 concise numbered steps/u);
  for (const prompt of prompts) {
    // Genesis supplies the bounded-context rule and the opening overview sentence once.
    assert.equal(prompt.match(/Do not use tools/gu)?.length, 1);
    assert.doesNotMatch(prompt, /Use only the bounded source context supplied below/u);
    assert.doesNotMatch(prompt, /Start with (a short purpose statement|one purpose sentence)/u);
    assert.match(prompt, /Start with one concrete overview sentence/u);
  }
  await writeFile(path.join(fixture.sourceRoot, "src/app.js"), "console.log('two');\n");
  const stale = await explainSource(fixture.service, { path: "src/app.js", sessionId: "session-1", startLine: 1, endLine: 1, presentation: "description", expectedHash });
  assert.equal(stale.ok, false);
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.errors[0].code, "vibe64_source_explanation_source_changed");
  assert.equal(prompts.length, 2);
});

test("symbol explanations use the server-indexed declaration, ignore forged browser ranges and retain identity through cache and restart", async t => {
  const declarations = ["export const first = '😀';", "export function second() { return first; }"];
  const text = declarations.join("\r\n") + "\r\n";
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  const generated = [];
  const fixture = await createSourceEditorFixture({
    extraFiles: [{ path: "src/app.js", text }],
    explanationGenerator(input) {
      generated.push(promptCode(input.prompt));
      return { body: "Returns the first value.", executionProfile: resolvedSourceExplanationProfile() };
    }
  });
  t.after(() => removeSourceEditorFixture(fixture));
  const symbols = declarations.map((declaration, index) => ({ id: `symbol:${index}`, fileId: "file:src/app.js", path: "src/app.js", name: index ? "second" : "first", visibility: "public", parameters: index ? [] : undefined, rangeAvailable: true, start: { line: index + 1, column: 1 }, end: { line: index + 1, column: declaration.length + 1 } }));
  const architecture = {
    schema: "genesis.architecture.v1", snapshotId: "source-test",
    subsystems: [{ id: "directory:src", root: "src", fileIds: ["file:src/app.js"], parentId: null }],
    files: [{ id: "file:src/app.js", path: "src/app.js", hash: `sha256:${hash}`, subsystemId: "directory:src", lines: 3 }],
    symbols, relations: [], capabilities: { symbols: "partial", dependencies: "partial", pages: "unconfigured", runtimeCalls: "unsupported" }, diagnostics: []
  };
  const artifact = path.join(fixture.sourceRoot, ".genesis/machine-city.json");
  await mkdir(path.dirname(artifact));
  await writeFile(artifact, JSON.stringify({ architecture }));
  const input = { sessionId: "session-1", path: "src/app.js", symbolId: symbols[1].id, expectedHash: hash, presentation: "steps", scope: "file", startLine: 1, endLine: 1, startColumn: 2, endColumn: 3 };
  const result = await explainSource(fixture.service, input);
  assert.equal(result.ok, true);
  assert.deepEqual(generated, [declarations[1]]);
  assert.equal(result.explanation.sourceRange.symbolId, symbols[1].id);
  assert.equal(result.explanation.sourceRange.scope, "selection");
  assert.equal(result.explanation.sourceRange.startLine, 2);
  assert.equal(result.explanation.sourceRange.endColumn, declarations[1].length + 1);
  const cached = await explainSource(fixture.service, input);
  assert.equal(cached.ok, true);
  assert.equal(cached.explanation.engine, "agent-cache");
  assert.equal(cached.explanation.sourceRange.symbolId, symbols[1].id);
  assert.equal(generated.length, 1);
  const restored = await explainSource(fixture.restartService(), input);
  assert.equal(restored.ok, true);
  assert.equal(restored.explanation.sourceRange.symbolId, symbols[1].id);
  assert.deepEqual(generated, [declarations[1]], 'durable interpretations survive service restart');
  const saved = await fixture.service.readFile({ sessionId: 'session-1', path: 'src/app.js' });
  assert.equal(saved.interpretations.records[0].status, 'current');
  assert.equal(saved.interpretations.records[0].symbolId, symbols[1].id);
  const unknown = await explainSource(fixture.service, { ...input, symbolId: "missing-symbol" });
  assert.equal(unknown.statusCode, 409);
  const otherFile = await explainSource(fixture.service, { ...input, path: "src/index/pages.jsx", expectedHash: undefined });
  assert.equal(otherFile.statusCode, 409);
  await writeFile(path.join(fixture.sourceRoot, "src/app.js"), text.replace("return first", "return 'changed'"));
  const stale = await explainSource(fixture.service, { ...input, expectedHash: undefined });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.errors[0].code, "vibe64_source_explanation_symbol_changed");
  assert.equal(generated.length, 1);
});

test("symbol explanations read an unchanged analysis once, however many are asked, and again once it changes", async t => {
  const fixture = await createSourceEditorFixture({
    explanationGenerator: () => ({ body: "Returns one.", executionProfile: resolvedSourceExplanationProfile() })
  });
  t.after(() => removeSourceEditorFixture(fixture));
  await writeCallableAnalysis(fixture);
  const artifact = path.join(fixture.sourceRoot, ".genesis/machine-city.json");
  const analysis = await readFile(artifact, "utf8");
  // Parsing the analysis is the cost that grows with the project: count each time its text is parsed.
  const parse = JSON.parse;
  let parsed = 0;
  t.mock.method(JSON, "parse", function countAnalysisParses(text, ...rest) {
    if (typeof text === "string" && text.includes('"genesis.architecture.v1"')) parsed += 1;
    return parse.call(this, text, ...rest);
  });
  const input = { sessionId: "session-1", path: "src/app.js", scope: "selection", presentation: "steps", symbolId: "symbol:app", startLine: 1, endLine: 1 };
  assert.equal((await explainSource(fixture.service, input)).ok, true);
  assert.equal(parsed, 1);
  for (let asked = 0; asked < 3; asked += 1) {
    assert.equal((await explainSource(fixture.service, { ...input, explanationId: `exp_again_${asked}` })).explanation.engine, "agent-cache");
  }
  assert.equal(parsed, 1, "explanations of an unchanged analysis reuse its one reading");
  await writeFile(artifact, analysis.replace("function-cache", "function-cache-2"));
  assert.equal((await explainSource(fixture.service, input)).ok, true);
  assert.equal(parsed, 2, "a changed analysis is read again");
});

// Each parsed analysis (up to 128 MiB of JSON, several times that once parsed) used to stay held for the editor's
// lifetime, one per version of the file, so one busy session's re-scans pushed out every other session's.
test("a symbol analysis is kept once per session's analysis file, and released once nobody explains from it for a while", async t => {
  const fixtures = [];
  for (let index = 0; index < 2; index += 1) {
    const fixture = await createSourceEditorFixture({
      explanationGenerator: () => ({ body: "Returns one.", executionProfile: resolvedSourceExplanationProfile() })
    });
    t.after(() => removeSourceEditorFixture(fixture));
    await writeCallableAnalysis(fixture);
    fixtures.push(fixture);
  }
  const [quiet, busy] = fixtures;
  const parse = JSON.parse;
  let parsed = 0;
  t.mock.method(JSON, "parse", function countAnalysisParses(text, ...rest) {
    if (typeof text === "string" && text.includes('"genesis.architecture.v1"')) parsed += 1;
    return parse.call(this, text, ...rest);
  });
  const input = { sessionId: "session-1", path: "src/app.js", scope: "selection", presentation: "steps", symbolId: "symbol:app", startLine: 1, endLine: 1 };
  let asked = 0;
  const explain = async (fixture) => assert.equal((await explainSource(fixture.service, { ...input, explanationId: `exp_kept_${asked += 1}` })).ok, true);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await explain(quiet);
  assert.equal(parsed, 1);
  const artifact = path.join(busy.sourceRoot, ".genesis/machine-city.json");
  const analysis = await readFile(artifact, "utf8");
  await explain(busy);
  for (let scan = 1; scan <= 4; scan += 1) {
    await writeFile(artifact, analysis.replace("function-cache", `function-cache-${"x".repeat(scan)}`));
    await explain(busy);
  }
  assert.equal(parsed, 6, "each new version of the busy session's analysis is read once");
  await explain(quiet);
  assert.equal(parsed, 6, "the busy session's re-scans replace its own analysis, never the quiet session's");
  t.mock.timers.tick(60 * 1000);
  await explain(quiet);
  assert.equal(parsed, 6, "a minute later it is still kept");
  t.mock.timers.tick(10 * 60 * 1000);
  await explain(quiet);
  assert.equal(parsed, 7, "once nobody explained from it for a while, it was released and is read again");
});

test("symbol explanations keep the four analyses read last and read an older one again", async t => {
  const fixtures = [];
  t.after(() => Promise.all(fixtures.map(removeSourceEditorFixture)));
  for (let project = 0; project < 5; project += 1) {
    const fixture = await createSourceEditorFixture({
      explanationGenerator: () => ({ body: "Returns one.", executionProfile: resolvedSourceExplanationProfile() })
    });
    fixtures.push(fixture);
    await writeCallableAnalysis(fixture);
  }
  const parse = JSON.parse;
  let parsed = 0;
  t.mock.method(JSON, "parse", function countAnalysisParses(text, ...rest) {
    if (typeof text === "string" && text.includes('"genesis.architecture.v1"')) parsed += 1;
    return parse.call(this, text, ...rest);
  });
  const input = { sessionId: "session-1", path: "src/app.js", scope: "selection", presentation: "steps", symbolId: "symbol:app", startLine: 1, endLine: 1 };
  // How many analysis readings explaining a symbol of each project, in turn, adds.
  const readingsFor = async (...projects) => {
    const before = parsed;
    for (const project of projects) assert.equal((await explainSource(fixtures[project].service, input)).ok, true);
    return parsed - before;
  };
  assert.equal(await readingsFor(0, 1, 2, 3, 4), 5);
  assert.equal(await readingsFor(4, 3, 2, 1), 0, "the four analyses read last are kept");
  assert.equal(await readingsFor(0), 1, "an older analysis is read again");
  // Project 4's analysis was the least recently used of the four, so reading project 0's again dropped it.
  assert.equal(await readingsFor(1), 0, "a recently used analysis is kept");
  assert.equal(await readingsFor(4), 1, "the least recently used analysis was dropped");
});

test("symbol explanations reject missing, malformed, impossible, symlinked and oversized analysis without running the generator", async t => {
  let generated = 0;
  const fixture = await createSourceEditorFixture({ explanationGenerator() { generated++; throw new Error("Rejected input must not generate."); } });
  t.after(() => removeSourceEditorFixture(fixture));
  const input = { sessionId: "session-1", path: "src/app.js", symbolId: "symbol:app", startLine: 1, endLine: 1 };
  const artifact = path.join(fixture.sourceRoot, ".genesis/machine-city.json");
  assert.equal((await explainSource(fixture.service, input)).statusCode, 409);
  await mkdir(path.dirname(artifact));
  await writeFile(artifact, "not JSON");
  assert.equal((await explainSource(fixture.service, input)).statusCode, 409);
  const hash = crypto.createHash("sha256").update("console.log('one');\n").digest("hex");
  const architecture = { schema: "genesis.architecture.v1", snapshotId: "bad-range",
    subsystems: [{ id: "directory:src", root: "src", parentId: null, fileIds: ["file:src/app.js"] }],
    files: [{ id: "file:src/app.js", path: "src/app.js", hash: `sha256:${hash}`, subsystemId: "directory:src", lines: 2 }],
    symbols: [{ id: "symbol:app", fileId: "file:src/app.js", path: "src/app.js", name: "app", visibility: "public", rangeAvailable: true, start: { line: 1, column: 1 }, end: { line: 1, column: 500 } }],
    relations: [], capabilities: { symbols: "partial", dependencies: "partial", pages: "unconfigured", runtimeCalls: "unsupported" }, diagnostics: [] };
  await writeFile(artifact, JSON.stringify({ architecture }));
  assert.equal((await explainSource(fixture.service, input)).errors[0].code, "vibe64_source_explanation_symbol_range_invalid");
  await rm(artifact);
  await symlink(path.join(fixture.sourceRoot, "src/app.js"), artifact);
  assert.equal((await explainSource(fixture.service, input)).statusCode, 403);
  await rm(artifact);
  const handle = await open(artifact, "w");
  try { await handle.truncate(128 * 1024 * 1024 + 1); } finally { await handle.close(); }
  assert.equal((await explainSource(fixture.service, input)).statusCode, 413);
  assert.equal((await explainSource(fixture.service, { ...input, symbolId: "" })).statusCode, 400);
  assert.equal(generated, 0);
});

async function writeCallableAnalysis(fixture, text = 'export function app() { return 1; }\n') {
  await writeFile(path.join(fixture.sourceRoot, 'src/app.js'), text);
  const hash = crypto.createHash('sha256').update(text).digest('hex');
  const architecture = { schema: 'genesis.architecture.v1', snapshotId: 'function-cache',
    subsystems: [{ id: 'directory:src', root: 'src', parentId: null, fileIds: ['file:src/app.js'] }],
    files: [{ id: 'file:src/app.js', path: 'src/app.js', hash: `sha256:${hash}`, subsystemId: 'directory:src', lines: 2 }],
    symbols: [{ id: 'symbol:app', fileId: 'file:src/app.js', path: 'src/app.js', name: 'app', visibility: 'public', parameters: [], rangeAvailable: true, start: { line: 1, column: 1 }, end: { line: 1, column: text.trimEnd().length + 1 } }],
    relations: [], capabilities: { symbols: 'partial', dependencies: 'partial', pages: 'unconfigured', runtimeCalls: 'unsupported' }, diagnostics: [] };
  const artifact = path.join(fixture.sourceRoot, '.genesis/machine-city.json');
  await mkdir(path.dirname(artifact), { recursive: true });
  await writeFile(artifact, JSON.stringify({ architecture }));
}

test("explanation requests refuse a bad presentation, symbol id or selection, and ask nothing of the generator", async t => {
  let generated = 0;
  const lines = Array.from({ length: 300 }, (_, index) => `const value${index} = ${index};`);
  const wide = `${"a".repeat(40_000)}\n${"b".repeat(40_000)}\n`;
  const fixture = await createSourceEditorFixture({
    explanationGenerator() { generated++; return { body: "Explained.", executionProfile: resolvedSourceExplanationProfile() }; },
    extraFiles: [
      { path: "src/long.js", text: `${lines.join("\n")}\n` },
      { path: "src/wide.js", text: wide },
      { path: "src/blank.js", text: "const a = 1;\n\n\nconst b = 2;\n" }
    ]
  });
  t.after(() => removeSourceEditorFixture(fixture));
  const refused = async (input, statusCode, code, details = {}) => {
    const before = generated;
    const result = await explainSource(fixture.service, { sessionId: "session-1", ...input });
    assert.deepEqual([result.ok, result.statusCode, result.errors[0].code], [false, statusCode, code], JSON.stringify(result));
    assert.deepEqual(Object.fromEntries(Object.keys(details).map((key) => [key, result.details[key]])), details);
    assert.equal(generated, before, `${code} reached the generator`);
  };
  await refused({ path: "src/app.js", startLine: 1, endLine: 1, presentation: "detailed" }, 400, "vibe64_source_explanation_presentation_invalid");
  for (const symbolId of ["   ", 7, "s".repeat(4097)]) {
    await refused({ path: "src/app.js", startLine: 1, endLine: 1, symbolId }, 400, "vibe64_source_explanation_symbol_invalid");
  }
  await refused({ path: "src/blank.js", startLine: 2, endLine: 3 }, 400, "vibe64_source_explanation_empty_selection");
  // 240 lines is the most one selection may hold.
  assert.equal((await explainSource(fixture.service, { sessionId: "session-1", path: "src/long.js", startLine: 1, endLine: 240 })).ok, true);
  await refused({ path: "src/long.js", startLine: 1, endLine: 241 }, 413, "vibe64_source_explanation_selection_too_large", { maxLines: 240, selectedLineCount: 241 });
  await refused({ path: "src/wide.js", startLine: 1, endLine: 2 }, 413, "vibe64_source_explanation_selection_too_large", { maxChars: 60_000 });
});

test("a function explanation of a declaration with no parameters list, and an analysis that is missing or too large, are refused with their own codes", async t => {
  let generated = 0;
  const fixture = await createSourceEditorFixture({ explanationGenerator() { generated++; throw new Error("Rejected input must not generate."); } });
  t.after(() => removeSourceEditorFixture(fixture));
  const input = { sessionId: "session-1", path: "src/app.js", scope: "selection", presentation: "steps", symbolId: "symbol:app", startLine: 1, endLine: 1 };
  const expectRefused = async (statusCode, code) => {
    const result = await explainSource(fixture.service, input);
    assert.deepEqual([result.ok, result.statusCode, result.errors[0].code], [false, statusCode, code], JSON.stringify(result));
  };
  await expectRefused(409, "vibe64_source_explanation_index_unavailable");
  await writeCallableAnalysis(fixture);
  const artifact = path.join(fixture.sourceRoot, ".genesis/machine-city.json");
  const analysis = JSON.parse(await readFile(artifact, "utf8"));
  delete analysis.architecture.symbols[0].parameters;
  await writeFile(artifact, JSON.stringify(analysis));
  await expectRefused(400, "vibe64_source_explanation_not_callable");
  await rm(artifact);
  const handle = await open(artifact, "w");
  try { await handle.truncate(128 * 1024 * 1024 + 1); } finally { await handle.close(); }
  await expectRefused(413, "vibe64_source_explanation_index_too_large");
  assert.equal(generated, 0);
});

test("a follow-up question is trimmed, and an empty or over-long one is refused", () => {
  assert.equal(sourceEditorExplanationFollowupMessage("  Why?  "), "Why?");
  assert.equal(sourceEditorExplanationFollowupMessage(`${"q".repeat(2000)}  `), "q".repeat(2000));
  assert.throws(() => sourceEditorExplanationFollowupMessage(" \n\t "), { code: "vibe64_source_explanation_followup_empty", statusCode: 400 });
  assert.throws(() => sourceEditorExplanationFollowupMessage(""), { code: "vibe64_source_explanation_followup_empty" });
  assert.throws(() => sourceEditorExplanationFollowupMessage("q".repeat(2001)), (error) => {
    assert.equal(error.code, "vibe64_source_explanation_followup_too_large");
    assert.equal(error.statusCode, 413);
    assert.equal(error.details.maxLength, 2000);
    return true;
  });
});

test("the explanation cache keeps an answer for five minutes, holds at most 64 and refuses work once closed", async () => {
  let nowMs = 1_000_000;
  const cache = createSourceEditorExplanationCache({ now: () => nowMs });
  let generated = 0;
  const ask = (key) => cache.run(key, {
    completedCache: true,
    generate: async () => { generated += 1; return { id: "exp_cached", body: `Answer ${generated}.`, executionProfile: resolvedSourceExplanationProfile() }; },
    reuse: (template, flags) => ({ ...flags, body: template.body }),
    validateCompleted: async () => true
  });
  assert.equal((await ask("one")).body, "Answer 1.");
  nowMs += 5 * 60 * 1000 - 1;
  assert.deepEqual(await ask("one"), { cacheHit: true, coalesced: false, body: "Answer 1." });
  assert.equal(generated, 1, "an answer is kept until its five minutes are over");
  nowMs += 1;
  assert.equal((await ask("one")).body, "Answer 2.", "an answer five minutes old is asked for again");

  generated = 0;
  for (let index = 0; index < 65; index += 1) await ask(`key-${index}`);
  assert.equal(generated, 65);
  assert.equal((await ask("key-64")).cacheHit, true);
  assert.equal((await ask("key-1")).cacheHit, true);
  assert.equal(generated, 65, "the 64 newest answers are kept");
  assert.equal((await ask("key-0")).body, "Answer 66.", "the oldest answer was dropped to hold 64");
  assert.equal((await ask("key-1")).cacheHit, true, "an answer read just now is not the next to go");
  assert.equal((await ask("key-2")).body, "Answer 67.", "the answer unused the longest goes first");

  cache.close();
  await assert.rejects(ask("key-64"), (error) => {
    assert.equal(error.code, "vibe64_source_explanation_cache_closed");
    assert.equal(error.statusCode, 503);
    return true;
  });
});

test("an explanation that joined another request's generation makes its own when that generation fails", async () => {
  const cache = createSourceEditorExplanationCache({ now: Date.now });
  const failing = Promise.withResolvers();
  let ownGenerations = 0;
  const ask = (generate) => cache.run("shared-key", {
    completedCache: true,
    generate,
    reuse: (template, flags) => ({ ...flags, body: template.body }),
    validateCompleted: async () => true
  });
  // The first request's tab closes while it generates; the second joined it and did nothing wrong.
  const first = ask(async () => { await failing.promise; throw new Error("The first tab closed."); });
  const second = ask(async () => {
    ownGenerations += 1;
    return { id: "exp_second", body: "The second tab's own answer.", executionProfile: resolvedSourceExplanationProfile() };
  });
  failing.resolve();
  await assert.rejects(first, { message: "The first tab closed." });
  assert.equal((await second).body, "The second tab's own answer.");
  assert.equal(ownGenerations, 1);
  cache.close();
});

test("an explanation record is cleaned up when its owner asks, or after 30 minutes unless it is active", () => {
  const nowMs = Date.parse("2026-03-01T12:00:00.000Z");
  const minutesAgo = (minutes) => new Date(nowMs - minutes * 60_000).toISOString();
  const cleanup = (record, options = {}) => shouldCleanupSourceEditorExplanationRecord(record, { nowMs, ...options });
  assert.equal(cleanup({ id: "a", updatedAt: minutesAgo(30) }), true, "30 minutes old");
  assert.equal(cleanup({ id: "a", updatedAt: new Date(nowMs - 30 * 60_000 + 1).toISOString() }), false, "just under 30 minutes");
  assert.equal(cleanup({ id: "a", createdAt: minutesAgo(90), updatedAt: minutesAgo(1) }), false, "the last update counts, not the creation");
  assert.equal(cleanup({ id: "a", createdAt: minutesAgo(31) }), true, "creation counts when never updated");
  assert.equal(cleanup({ id: "a" }), true, "no time at all reads as old");
  assert.equal(cleanup({ id: "a", updatedAt: "yesterday" }), true, "an unreadable time reads as old");
  assert.equal(cleanup({ id: "a", updatedAt: minutesAgo(600) }, { activeIds: new Set(["a"]) }), false, "an active explanation is kept however old");
  assert.equal(cleanup({ id: "a", originId: "tab-1", updatedAt: minutesAgo(1) }, { originId: "tab-1" }), true, "its own tab asks for it");
  assert.equal(cleanup({ id: "a", originId: "tab-1", updatedAt: minutesAgo(1) }, { originId: "tab-2" }), false, "another tab's is left alone while it is fresh");
  assert.equal(cleanup({ id: "a", originId: "tab-1", updatedAt: minutesAgo(1) }, { originId: "tab-1", activeIds: new Set(["a"]) }), false, "active wins over the tab asking");
});

test("a streamed explanation rewrites its cleanup ledger when its record changes, not at every progress event", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-explanation-ledger-"));
  t.after(() => rm(tempRoot, { force: true, recursive: true }));
  const ledgerPath = path.join(tempRoot, "source-editor-explanation-cleanup.json");
  const context = { sessionId: "session-1", sourceEditorTempRoot: tempRoot };
  const createdAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const explanation = (patch = {}) => ({
    agentThreadId: `thread-${patch.id || "explain-1"}`,
    agentTurnId: "turn-1",
    createdAt,
    id: "explain-1",
    sourceRange: { path: "src/a.js" },
    status: "thinking",
    updatedAt: new Date().toISOString(),
    ...patch
  });
  // The ledger is written atomically, renamed into place: each rename onto it is one rewrite.
  const fsPromises = createRequire(import.meta.url)("node:fs/promises");
  const realRename = fsPromises.rename;
  let ledgerWrites = 0;
  fsPromises.rename = async (from, to, ...rest) => {
    if (to === ledgerPath) ledgerWrites += 1;
    return realRename(from, to, ...rest);
  };
  // Each streamed text event writes the explanation again with only a newer updatedAt.
  const progress = async (events) => {
    ledgerWrites = 0;
    for (let event = 0; event < events; event += 1) await upsertSourceEditorExplanationCleanupRecord(context, explanation());
    return ledgerWrites;
  };
  let few;
  let many;
  let refreshed;
  let failed;
  try {
    await upsertSourceEditorExplanationCleanupRecord(context, explanation());
    few = await progress(3);
    many = await progress(200);
    // A record last written over a minute ago is written again, so its age, which cleanup reads, stays current.
    await upsertSourceEditorExplanationCleanupRecord(context, explanation({ id: "explain-2", updatedAt: createdAt }));
    ledgerWrites = 0;
    await upsertSourceEditorExplanationCleanupRecord(context, explanation({ id: "explain-2" }));
    refreshed = ledgerWrites;
    ledgerWrites = 0;
    await upsertSourceEditorExplanationCleanupRecord(context, explanation({ status: "failed" }));
    failed = ledgerWrites;
  } finally {
    fsPromises.rename = realRename;
  }
  assert.equal(many, few, `ledger rewrites for 3 progress events: ${few}; for 200: ${many}`);
  assert.equal(refreshed, 1, "a record older than the refresh interval is written again");
  assert.equal(failed, 1, "a status change is written at once");
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  assert.deepEqual(ledger.records.map(({ id, status }) => ({ id, status })), [
    { id: "explain-1", status: "failed" },
    { id: "explain-2", status: "thinking" }
  ]);
});

test("a cleanup frees the person's old explanations kept only in memory, however many there are", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-explanation-memory-"));
  t.after(() => rm(tempRoot, { force: true, recursive: true }));
  const context = { agentAccountIdentity: "user:ada", sessionId: "session-1", sourceEditorTempRoot: tempRoot };
  const old = new Date(Date.now() - 31 * 60_000).toISOString();
  const fresh = new Date().toISOString();
  const kept = ["active", "fresh", "grace-old", "running"];
  const remainingAfterCleanup = async (count) => {
    const explanationChats = new Map();
    const explanationOwners = new Map();
    const remember = (sessionContext, id, owner, updatedAt) => {
      const key = sourceEditorExplanationMemoryKey(sessionContext, id);
      explanationChats.set(key, { createdAt: updatedAt, id, status: "complete", updatedAt });
      explanationOwners.set(key, owner);
      return key;
    };
    // Answered from the cache, with no helper conversation, so no ledger record names them.
    for (let index = 0; index < count; index += 1) remember(context, `cached-${index}`, "user:ada", old);
    remember(context, "active", "user:ada", old);
    remember(context, "fresh", "user:ada", fresh);
    remember(context, "grace-old", "user:grace", old);
    remember({ sessionId: "session-2" }, "other-session", "user:ada", old);
    const runningKey = remember(context, "running", "user:ada", old);
    const explanationTurns = new Map([[runningKey, {
      actorIdentity: "user:ada",
      controller: new AbortController(),
      id: "running",
      projectScope: "global",
      promise: Promise.resolve(),
      sessionId: "session-1",
      updatedAt: fresh
    }]]);
    await cleanupSourceEditorExplanations(context, { activeExplanationIds: ["active"] }, {
      explanationChats,
      explanationOwners,
      explanationTurns,
      terminals: {}
    });
    return [...explanationChats.values()].map((record) => record.id).sort();
  };
  const few = await remainingAfterCleanup(3);
  const many = await remainingAfterCleanup(200);
  assert.deepEqual(few, [...kept, "other-session"].sort(), "3 old explanations in memory");
  assert.deepEqual(many, few, "200 old explanations in memory");
});

test('function pseudocode survive restart, expose staleness and isolate people and projects', async t => {
  let generated = 0;
  const fixture = await createSourceEditorFixture({ explanationGenerator() { generated++; return { body: `Describes revision ${generated}.`, executionProfile: resolvedSourceExplanationProfile() }; } });
  const other = await createSourceEditorFixture();
  t.after(() => Promise.all([fixture, other].map(removeSourceEditorFixture)));
  await writeCallableAnalysis(fixture);
  const input = { sessionId: 'session-1', path: 'src/app.js', scope: 'selection', presentation: 'steps', symbolId: 'symbol:app', startLine: 1, endLine: 1, vibe64User: { uid: 1001, username: 'ada' } };
  assert.equal((await explainSource(fixture.service, input)).ok, true);
  const restarted = fixture.restartService();
  assert.equal((await explainSource(restarted, input)).explanation.engine, 'agent-cache');
  assert.equal(generated, 1);
  const current = await restarted.readFile(input);
  assert.equal(current.interpretations.records[0].status, 'current');
  assert.match(current.interpretations.records[0].body, /revision 1/);
  assert.deepEqual((await restarted.readFile({ ...input, vibe64User: { uid: 1002, username: 'bob' } })).interpretations.records, []);
  assert.deepEqual((await other.service.readFile(input)).interpretations.records, []);
  await writeFile(path.join(fixture.sourceRoot, input.path), 'export function app() { return 2; }\n');
  assert.equal((await restarted.readFile(input)).interpretations.records[0].status, 'stale');
  await writeCallableAnalysis(fixture, 'export function app() { return 2; }\n');
  assert.equal((await explainSource(restarted, input)).ok, true);
  assert.equal(generated, 2);
  assert.equal((await restarted.readFile(input)).interpretations.records[0].status, 'current');
  await explainSource(restarted, { ...input, force: true });
  assert.equal(generated, 3);
});

test('file overviews use the whole saved file without an index, survive restart and regenerate after changes', async t => {
  let generated = 0;
  const text = "export function load() { return 1; }\nexport const name = 'app';\n";
  const fixture = await createSourceEditorFixture({ extraFiles: [{ path: 'src/app.js', text }], explanationGenerator(input) {
    generated++;
    assert.match(input.prompt, /Target: whole file/u);
    assert.equal(promptCode(input.prompt), generated < 2 ? text : text.replace('return 1', 'return 2'));
    return { body: `File overview revision ${generated}.`, executionProfile: resolvedSourceExplanationProfile() };
  } });
  const other = await createSourceEditorFixture();
  t.after(() => Promise.all([fixture, other].map(removeSourceEditorFixture)));
  const expectedHash = crypto.createHash('sha256').update(text).digest('hex');
  // No .genesis index exists. Client range must not truncate a whole-file overview.
  const input = { sessionId: 'session-1', path: 'src/app.js', scope: 'file', presentation: 'description', startLine: 2, endLine: 2, startColumn: 2, endColumn: 4, expectedHash, vibe64User: { uid: 1001, username: 'ada' } };
  const first = await explainSource(fixture.service, input);
  assert.equal(first.ok, true);
  assert.equal(first.explanation.sourceRange.startLine, 1);
  assert.equal(first.explanation.sourceRange.endLine, 3);
  const restarted = fixture.restartService();
  assert.equal((await explainSource(restarted, input)).explanation.engine, 'agent-cache');
  assert.equal(generated, 1);
  const current = await restarted.readFile(input);
  assert.equal(current.interpretations.records[0].scope, 'file');
  assert.equal(current.interpretations.records[0].presentation, 'description');
  assert.equal(current.interpretations.records[0].status, 'current');
  assert.deepEqual((await restarted.readFile({ ...input, vibe64User: { uid: 1002, username: 'bob' } })).interpretations.records, []);
  assert.deepEqual((await other.service.readFile(input)).interpretations.records, []);
  await writeFile(path.join(fixture.sourceRoot, input.path), text.replace('return 1', 'return 2'));
  assert.equal((await restarted.readFile(input)).interpretations.records[0].status, 'stale');
  assert.equal((await explainSource(restarted, input)).statusCode, 409);
  assert.equal(generated, 1);
  const changedHash = (await restarted.readFile(input)).file.hash;
  assert.equal((await explainSource(restarted, { ...input, expectedHash: changedHash })).ok, true);
  assert.equal(generated, 2);
  assert.equal((await restarted.readFile(input)).interpretations.records[0].status, 'current');
  await explainSource(restarted, { ...input, expectedHash: changedHash, force: true });
  assert.equal(generated, 3);
});

test('file overviews describe manifests without function input/output contracts', async t => {
  const prompts = [];
  const fixture = await createSourceEditorFixture({ extraFiles: [{ path: 'package.json', text: '{"name":"example","exports":{".":"./src/app.js"}}' }], terminals: {
    async runEphemeralAgentChatTurn(_scope, input) {
      prompts.push(input.prompt);
      return { ok: true, text: structuredExplanation('Declares the package entry point.'), executionProfile: resolvedSourceExplanationProfile(), threadId: 'thread-manifest', turnId: 'turn-manifest' };
    }
  } });
  t.after(() => removeSourceEditorFixture(fixture));
  assert.equal((await explainSource(fixture.service, { sessionId: 'session-1', path: 'package.json', scope: 'file', presentation: 'description' })).ok, true);
  assert.match(prompts[0], /Explain its scope, responsibilities, main parts, behavior/u);
  assert.match(prompts[0], /Do not add Inputs or Outputs and use sections/u);
  assert.doesNotMatch(prompts[0], /state what is actually returned and how callers use it/u);
});

test('document explanations include every line within the byte budget and admit complete indexed long functions', async t => {
  const text = ['export function app() {', ...Array.from({ length: 300 }, (_, index) => `  observe(${index});`), '  return "middle-behavior";', '}'].join('\n');
  const prompts = [];
  const fixture = await createSourceEditorFixture({ extraFiles: [{ path: 'src/app.js', text }], terminals: {
    async runEphemeralAgentChatTurn(_scope, input) {
      prompts.push(input.prompt);
      return { ok: true, text: structuredExplanation('Observes the input and returns a result.'), executionProfile: resolvedSourceExplanationProfile(), threadId: 'thread-document', turnId: 'turn-document' };
    },
    async deleteEphemeralAgentConversation() { return { ok: true }; }
  } });
  t.after(() => removeSourceEditorFixture(fixture));
  const input = { sessionId: 'session-1', path: 'src/app.js', scope: 'file', presentation: 'description' };
  assert.equal((await explainSource(fixture.service, input)).ok, true);
  assert.ok(prompts[0].includes(text), 'file explanation receives the complete saved file, including its middle');
  assert.doesNotMatch(prompts[0], /File excerpt|lines omitted from the middle/u);
  assert.match(prompts[0], /Explain its scope, responsibilities, main parts, behavior/u);
  assert.match(prompts[0], /Do not add Inputs or Outputs and use sections, even when the file contains callable exports/u);
  assert.doesNotMatch(prompts[0], /Include \*\*Inputs\*\* and \*\*Outputs and use\*\* only when/u);
  await writeCallableAnalysis(fixture, text);
  const indexPath = path.join(fixture.sourceRoot, '.genesis/machine-city.json');
  const index = JSON.parse(await readFile(indexPath, 'utf8'));
  index.architecture.files[0].lines = text.split('\n').length;
  index.architecture.symbols[0].end = { line: text.split('\n').length, column: 2 };
  await writeFile(indexPath, JSON.stringify(index));
  assert.equal((await explainSource(fixture.service, { ...input, scope: 'selection', presentation: 'steps', symbolId: 'symbol:app' })).ok, true);
  assert.ok(prompts[1].includes(text), 'indexed function receives its entire server-validated declaration');
  assert.match(prompts[1], /Include \*\*Inputs\*\* and \*\*Outputs and use\*\* only when/u);
  assert.match(prompts[1], /absent sections must be omitted/u);
  assert.match(prompts[1], /name the parameters or runtime configuration callers supply/u);
  assert.match(prompts[1], /state what is actually returned and how callers use it/u);
  assert.match(prompts[1], /Name the useful returned fields and operations/u);
  assert.match(prompts[1], /Explain observable effects separately from returned data/u);
  assert.match(prompts[1], /state that briefly rather than guessing/u);
  const selection = await explainSource(fixture.service, { ...input, scope: 'selection', presentation: 'steps', startLine: 1, endLine: 302 });
  assert.equal(selection.statusCode, 413, 'ordinary unindexed selections retain their existing line limit');
  assert.equal(prompts.length, 2);
});

test('forced interpretation refresh cannot be overwritten by an older completed generation', async t => {
  let release;
  let announce;
  let generated = 0;
  const started = new Promise(resolve => { announce = resolve; });
  const fixture = await createSourceEditorFixture({ async explanationGenerator() {
    generated++;
    if (generated === 1) { announce(); await new Promise(resolve => { release = resolve; }); return { body: 'Old interpretation.', executionProfile: resolvedSourceExplanationProfile() }; }
    return { body: 'New interpretation.', executionProfile: resolvedSourceExplanationProfile() };
  } });
  t.after(() => removeSourceEditorFixture(fixture));
  await writeCallableAnalysis(fixture);
  const input = { sessionId: 'session-1', path: 'src/app.js', scope: 'selection', presentation: 'steps', symbolId: 'symbol:app', startLine: 1, endLine: 1 };
  const older = explainSource(fixture.service, input);
  await started;
  const newer = await explainSource(fixture.service, { ...input, force: true });
  assert.equal(newer.explanation.body, 'New interpretation.');
  release();
  await older;
  const saved = await fixture.restartService().readFile(input);
  assert.equal(saved.interpretations.records[0].body, 'New interpretation.');
});

test("starred files are durable, personal, project-scoped and shared across sessions", async (t) => {
  const fixture = await createSourceEditorFixture();
  const other = await createSourceEditorFixture();
  t.after(() => Promise.all([fixture, other].map(removeSourceEditorFixture)));
  const input = { sessionId: "session-1", vibe64User: { uid: 1001, username: "ada" } };
  const secondSource = path.join(path.dirname(path.dirname(fixture.sourceRoot)), "session-2/source/src");
  await mkdir(secondSource, { recursive: true });
  await writeFile(path.join(secondSource, "app.js"), "session two\n");
  assert.equal((await fixture.service.setStarredFile({ ...input, path: "src/app.js", starred: true })).ok, true);
  assert.deepEqual((await fixture.service.readStarredFiles({ ...input, sessionId: "session-2" })).files,
    [{ path: "src/app.js", available: true }]);
  assert.deepEqual((await fixture.service.readStarredFiles({ ...input, vibe64User: { uid: 1002, username: "bob" } })).files, []);
  assert.deepEqual((await other.service.readStarredFiles(input)).files, []);
  const records = await readdir(path.join(fixture.root, "state/source-editor/stars"));
  assert.equal(records.length, 1);
  const record = path.join(fixture.root, "state/source-editor/stars", records[0]);
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")).paths, ["src/app.js"]);
  assert.equal((await lstat(record)).mode & 0o777, 0o600);
  await rm(path.join(fixture.sourceRoot, "src/app.js"));
  assert.deepEqual((await fixture.service.readStarredFiles(input)).files,
    [{ path: "src/app.js", available: false, reason: "Not found in this session" }]);
  assert.deepEqual((await fixture.service.setStarredFile({ ...input, path: "src/app.js", starred: false })).paths, []);
});

test("concurrent stars do not lose updates and reject excluded paths and symlinks", async (t) => {
  const { root, sourceRoot, service } = await createSourceEditorFixture();
  t.after(() => removeSourceEditorFixture({ root, service }));
  const input = { sessionId: "session-1", vibe64User: { username: "ada" }, starred: true };
  const results = await Promise.all(["src/app.js", "src/pages-index.jsx"].map((filePath) => service.setStarredFile({ ...input, path: filePath })));
  assert.ok(results.every((result) => result.ok));
  assert.equal((await service.readStarredFiles(input)).files.length, 2);
  await symlink(path.join(sourceRoot, "src/app.js"), path.join(sourceRoot, "link.js"));
  for (const filePath of ["../secret", ".git/config", "link.js", "src", "missing.js"]) {
    assert.equal((await service.setStarredFile({ ...input, path: filePath })).ok, false, filePath);
    assert.equal((await service.downloadFile({ ...input, path: filePath })).ok, false, filePath);
  }
  assert.equal((await service.setStarredFile({ ...input, path: "src/app.js", starred: "yes" })).ok, false);
});

test("starred files keep the order they were starred in", async (t) => {
  const { root, service } = await createSourceEditorFixture();
  t.after(() => removeSourceEditorFixture({ root, service }));
  const input = { sessionId: "session-1", vibe64User: { username: "ada" }, starred: true };
  for (const filePath of ["src/pages-index.jsx", "src/app.js", "src/pages/dashboard.jsx", "src/pages-index.jsx"]) {
    assert.equal((await service.setStarredFile({ ...input, path: filePath })).ok, true, filePath);
  }
  assert.deepEqual((await service.readStarredFiles(input)).files.map((file) => file.path),
    ["src/pages-index.jsx", "src/app.js", "src/pages/dashboard.jsx"], "starring a starred file again keeps its place");
});

test("a starred file the policy excludes stays listed as unavailable until unstarred", async (t) => {
  const { root, service } = await createSourceEditorFixture({ extraFiles: [{ path: ".git/config", text: "[core]\n" }] });
  t.after(() => removeSourceEditorFixture({ root, service }));
  const input = { sessionId: "session-1", vibe64User: { username: "ada" } };
  // A star saved before the policy excluded its path.
  const stars = path.join(root, "state/source-editor/stars");
  await mkdir(stars, { recursive: true });
  await writeFile(path.join(stars, `${crypto.createHash("sha256").update("ada").digest("hex")}.json`),
    JSON.stringify({ paths: [".git/config", "src/app.js"] }));
  assert.deepEqual((await service.readStarredFiles(input)).files, [
    { path: ".git/config", available: false, reason: "Unavailable in this session" },
    { path: "src/app.js", available: true }
  ]);
  assert.deepEqual((await service.setStarredFile({ ...input, path: ".git/config", starred: false })).paths, ["src/app.js"]);
  assert.deepEqual((await service.readStarredFiles(input)).files, [{ path: "src/app.js", available: true }]);
});

test("a star beyond the per-project limit is a coded refusal that keeps the saved stars", async (t) => {
  const { root, service } = await createSourceEditorFixture();
  t.after(() => removeSourceEditorFixture({ root, service }));
  const stars = path.join(root, "state/source-editor/stars");
  const record = path.join(stars, `${crypto.createHash("sha256").update("ada").digest("hex")}.json`);
  const paths = Array.from({ length: 100 }, (_, index) => `src/starred-${index}.js`);
  await mkdir(stars, { recursive: true });
  await writeFile(record, JSON.stringify({ paths }));
  const input = { sessionId: "session-1", vibe64User: { username: "ada" }, path: "src/app.js", starred: true };
  const refused = await service.setStarredFile(input);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "vibe64_source_editor_star_limit");
  assert.equal(refused.error, "You can star up to 100 files per project.");
  assert.equal(refused.statusCode, 400);
  assert.deepEqual(refused.params, { limit: 100 });
  assert.deepEqual(JSON.parse(await readFile(record, "utf8")).paths, paths);
});

test("downloads preserve binary bytes and allow files larger than the text editor limit", async (t) => {
  const { root, sourceRoot, service } = await createSourceEditorFixture();
  t.after(() => removeSourceEditorFixture({ root, service }));
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x82);
  bytes[0] = 0;
  await writeFile(path.join(sourceRoot, "résumé.bin"), bytes);
  const input = { sessionId: "session-1", path: "résumé.bin" };
  assert.equal((await service.readFile(input)).ok, false);
  const download = await service.downloadFile(input);
  assert.equal(download.ok, true);
  assert.equal(download.name, "résumé.bin");
  const chunks = [];
  for await (const chunk of download.fileHandle.createReadStream({ autoClose: true })) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.equal(download.fileHandle.fd, -1);
  assert.equal((await service.setStarredFile({ ...input, starred: true })).ok, true);
});

test("source editor pattern matching handles directory excludes", () => {
  assert.equal(pathMatchesPolicyPattern("node_modules/pkg/index.js", "node_modules"), true);
  assert.equal(pathMatchesPolicyPattern("packages/app/dist/index.js", "dist"), true);
  assert.equal(pathMatchesPolicyPattern("cmake-build-debug/main.o", "cmake-build-*"), true);
  assert.equal(pathMatchesPolicyPattern("src/app.js", "node_modules"), false);
});

test("a path check compiles each exclude pattern once, however many paths it checks", () => {
  const policy = { exclude: [".git", ".git/**", "cmake-build-*", "build/**/out", "logs/*.log"] };
  const NativeRegExp = globalThis.RegExp;
  let compiled = 0;
  globalThis.RegExp = new Proxy(NativeRegExp, {
    construct(target, args) {
      compiled += 1;
      return Reflect.construct(target, args);
    }
  });
  const check = (count) => {
    compiled = 0;
    let excluded = 0;
    for (let index = 0; index < count; index += 1) {
      if (sourceEditorPathExcluded(policy, `src/module-${index}/file-${index}.js`)) excluded += 1;
      if (sourceEditorPathExcluded(policy, `logs/run-${index}.log`)) excluded += 1;
    }
    return { compiled, excluded };
  };
  let few;
  let many;
  try {
    few = check(10);
    many = check(1000);
  } finally {
    globalThis.RegExp = NativeRegExp;
  }
  assert.equal(few.excluded, 10);
  assert.equal(many.excluded, 1000);
  assert.ok(many.compiled <= few.compiled, `patterns compiled for 20 paths: ${few.compiled}; for 2,000: ${many.compiled}`);
});

test("source editor reports language groups for supported file types", () => {
  assert.equal(sourceEditorLanguageForPath("src/app.jsx"), "javascript");
  assert.equal(sourceEditorLanguageForPath("config/settings.json"), "json");
  assert.equal(sourceEditorLanguageForPath("src/main.cpp"), "cpp");
  assert.equal(sourceEditorLanguageForPath("scripts/deploy.sh"), "shell");
  assert.equal(sourceEditorLanguageForPath("TODO"), "markdown");
  assert.equal(sourceEditorLanguageForPath("README.txt"), "text");
});

test("source editor tree uses a neutral policy and excludes VCS internals", async () => {
  const fixture = await createSourceEditorFixture({
    extraFiles: [{
      path: ".git/config",
      text: "[core]\n"
    }]
  });
  try {
    const response = await fixture.service.readTree({
      sessionId: "session-1"
    });
    assert.equal(response.ok, true);
    const childNames = response.tree.children.map((child) => child.name);
    assert.deepEqual(childNames, ["dist", "node_modules", "src"]);
    assert.equal(childNames.includes(".git"), false);
    assert.deepEqual(Object.keys(response.policy).sort(), ["exclude", "maxFileBytes", "maxTreeDepth", "maxTreeEntries"]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor observes only an explicitly opened, policy-approved file", async () => {
  let closeStream = null;
  let observed = null;
  let observerListener = null;
  let unsubscribed = false;
  let markObserverSubscribed;
  const observerSubscribed = new Promise((resolve) => {
    markObserverSubscribed = resolve;
  });
  const sourceFileObserver = {
    close() {},
    subscribe(options, listener) {
      observed = options;
      observerListener = listener;
      markObserverSubscribed();
      return () => {
        unsubscribed = true;
      };
    }
  };
  const fixture = await createSourceEditorFixture({
    extraFiles: [{
      path: ".git/config",
      text: "[core]\n"
    }],
    sourceFileObserver
  });
  try {
    const emitted = [];
    const streaming = fixture.service.streamFileChanges({
      path: "src/app.js",
      sessionId: "session-1"
    }, {
      emit(event, payload) {
        emitted.push({
          event,
          payload
        });
      },
      isClosed: () => false,
      onClose(handler) {
        closeStream = handler;
      }
    });
    await observerSubscribed;

    assert.deepEqual(observed, {
      relativePath: "src/app.js",
      sourceRoot: fixture.sourceRoot
    });
    observerListener({
      kind: "ready"
    });
    observerListener({
      kind: "change",
      updatedAt: "2026-08-13T00:00:00.000Z"
    });
    assert.equal(emitted[0].event, VIBE64_SOURCE_EDITOR_SYNC_READY_EVENT);
    assert.deepEqual(emitted[1], {
      event: VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT,
      payload: {
        originId: "filesystem",
        path: "src/app.js",
        sessionId: "session-1",
        updatedAt: "2026-08-13T00:00:00.000Z"
      }
    });

    closeStream();
    await streaming;
    assert.equal(unsubscribed, true);

    for (const excludedPath of [".git/config"]) {
      await assert.rejects(() => fixture.service.streamFileChanges({
        path: excludedPath,
        sessionId: "session-1"
      }, {
        emit() {},
        isClosed: () => false,
        onClose() {}
      }), /excluded from source editing/u);
    }
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor reports a failed file watch to the editor and ends its stream", async () => {
  let observerListener = null;
  let unsubscribeCount = 0;
  let markObserverSubscribed;
  const observerSubscribed = new Promise((resolve) => {
    markObserverSubscribed = resolve;
  });
  const sourceFileObserver = {
    close() {},
    subscribe(_options, listener) {
      observerListener = listener;
      markObserverSubscribed();
      return () => {
        unsubscribeCount += 1;
      };
    }
  };
  const fixture = await createSourceEditorFixture({
    sourceFileObserver
  });
  try {
    const emitted = [];
    const streaming = fixture.service.streamFileChanges({
      path: "src/app.js",
      sessionId: "session-1"
    }, {
      emit(event, payload) {
        emitted.push({
          event,
          payload
        });
      },
      isClosed: () => false,
      onClose() {}
    });
    await observerSubscribed;

    observerListener({
      kind: "ready"
    });
    observerListener({
      error: "gone",
      kind: "error"
    });
    const streamState = await Promise.race([
      streaming.then(() => "ended"),
      new Promise((resolve) => {
        setImmediate(() => resolve("still open"));
      })
    ]);

    assert.equal(streamState, "ended");
    assert.deepEqual(emitted.at(-1), {
      event: VIBE64_SOURCE_EDITOR_SYNC_ERROR_EVENT,
      payload: {
        error: "gone",
        fatal: false,
        path: "src/app.js",
        sessionId: "session-1"
      }
    });
    assert.equal(unsubscribeCount, 1);

    observerListener({
      kind: "change",
      updatedAt: "2026-08-13T00:00:00.000Z"
    });
    assert.equal(emitted.length, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor publishes no preload directories and loads subdirectories lazily", async () => {
  const fixture = await createSourceEditorFixture();
  try {
    const response = await fixture.service.readTree({
      sessionId: "session-1"
    });
    assert.equal(response.ok, true);
    assert.deepEqual(Object.keys(response.policy).sort(), ["exclude", "maxFileBytes", "maxTreeDepth", "maxTreeEntries"]);
    const srcNode = response.tree.children.find((child) => child.path === "src");
    assert.equal(srcNode?.loaded, false);
    assert.deepEqual(srcNode?.children, []);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor root pages preserve neutral metadata for query-style inputs", async () => {
  const fixture = await createSourceEditorFixture({
    extraFiles: [{ path: "a-root.txt", text: "Root file\n" }]
  });
  try {
    for (const page of [
      { offset: "0", nextOffset: 2, hasMore: true, paths: ["dist", "node_modules"] },
      { offset: "2", nextOffset: 4, hasMore: false, paths: ["src", "a-root.txt"] }
    ]) {
      const response = await fixture.service.readTree({
        limit: "2",
        offset: page.offset,
        path: ".",
        sessionId: "session-1"
      });
      assert.equal(response.ok, true);
      assert.equal(response.root, "");
      assert.deepEqual(Object.keys(response.policy).sort(), ["exclude", "maxFileBytes", "maxTreeDepth", "maxTreeEntries"]);
      const { children, ...metadata } = response.tree;
      assert.deepEqual(metadata, {
        hasMore: page.hasMore,
        limit: 2,
        loaded: true,
        name: "",
        nextOffset: page.nextOffset,
        offset: Number(page.offset),
        path: "",
        total: 4,
        truncated: false,
        type: "directory"
      });
      assert.deepEqual(children.map((child) => child.path), page.paths);
      for (const child of children) {
        if (child.path === "a-root.txt") {
          assert.equal(child.type, "file");
        } else {
          assert.equal(child.type, "directory");
          assert.equal(child.loaded, false);
          assert.deepEqual(child.children, []);
        }
      }
    }

    const acceptedPath = await fixture.service.readTree({
      limit: "2",
      offset: "0",
      path: "./ src",
      sessionId: "session-1"
    });
    assert.equal(acceptedPath.ok, true);
    assert.equal(acceptedPath.tree.path, "src");
    assert.deepEqual(acceptedPath.tree.children.map((child) => child.path), ["src/index", "src/pages"]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor tree reads one directory page at a time", async () => {
  const fixture = await createSourceEditorFixture();
  try {
    const manyRoot = path.join(fixture.sourceRoot, "many");
    await mkdir(manyRoot, {
      recursive: true
    });
    for (let index = 0; index < 25; index += 1) {
      await writeFile(path.join(manyRoot, `file-${String(index).padStart(2, "0")}.txt`), `${index}\n`);
    }

    const firstPage = await fixture.service.readTree({
      path: "many",
      sessionId: "session-1"
    });
    assert.equal(firstPage.ok, true);
    assert.equal(firstPage.tree.path, "many");
    assert.equal(firstPage.tree.children.length, 20);
    assert.equal(firstPage.tree.hasMore, true);
    assert.equal(firstPage.tree.nextOffset, 20);
    assert.equal(firstPage.tree.total, 25);
    assert.equal(firstPage.tree.children[0].path, "many/file-00.txt");

    const secondPage = await fixture.service.readTree({
      offset: 20,
      path: "many",
      sessionId: "session-1"
    });
    assert.equal(secondPage.ok, true);
    assert.equal(secondPage.tree.children.length, 5);
    assert.equal(secondPage.tree.hasMore, false);
    assert.equal(secondPage.tree.nextOffset, 25);
    assert.equal(secondPage.tree.children[0].path, "many/file-20.txt");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("a source tree page leaves out a file removed while the page is read, and the next page skips no file", async (t) => {
  const fixture = await createSourceEditorFixture();
  t.after(() => removeSourceEditorFixture(fixture));
  const busy = path.join(fixture.sourceRoot, "busy");
  await mkdir(busy);
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) await writeFile(path.join(busy, name), name);
  // A build or an agent turn removes busy/b.txt right after the folder is listed, before the page reads its size:
  // node:fs/promises's readdir, which the listing imports, removes it as it returns that listing.
  const fsPromises = createRequire(import.meta.url)("node:fs/promises");
  const realReaddir = fsPromises.readdir;
  let removedAfterListing = 0;
  fsPromises.readdir = async (...args) => {
    const entries = await realReaddir(...args);
    if (!removedAfterListing && entries.some((entry) => (entry.name ?? entry) === "b.txt")) {
      removedAfterListing += 1;
      await rm(path.join(busy, "b.txt"));
    }
    return entries;
  };
  syncBuiltinESMExports();
  let page;
  try {
    page = await fixture.service.readTree({ limit: 2, path: "busy", sessionId: "session-1" });
  } finally {
    fsPromises.readdir = realReaddir;
    syncBuiltinESMExports();
  }
  assert.equal(removedAfterListing, 1, "the file was removed between listing and reading");
  assert.equal(page.ok, true, page.errors?.[0]?.code || page.error);
  const paging = ({ tree }) => ({
    children: tree.children.map((entry) => entry.name),
    hasMore: tree.hasMore,
    nextOffset: tree.nextOffset,
    total: tree.total
  });
  // The folder now holds a.txt, c.txt and d.txt: the next page starts after the one file this page showed.
  assert.deepEqual(paging(page), { children: ["a.txt"], hasMore: true, nextOffset: 1, total: 3 });
  const nextPage = await fixture.service.readTree({ limit: 2, offset: page.tree.nextOffset, path: "busy", sessionId: "session-1" });
  assert.equal(nextPage.ok, true, nextPage.errors?.[0]?.code || nextPage.error);
  assert.deepEqual(paging(nextPage), { children: ["c.txt", "d.txt"], hasMore: false, nextOffset: 3, total: 3 });
});

test("the file finder keeps every readable file when ripgrep cannot read part of the source", async (t) => {
  if (!RIPGREP_AVAILABLE) return t.skip(RIPGREP_SKIP_REASON);
  if (process.getuid?.() === 0) return t.skip(ROOT_SKIP_REASON);
  const fixture = await createSourceEditorFixture({ extraFiles: [{ path: "tests/ENOENT.test.js", text: "named like an error\n" }] });
  const locked = path.join(fixture.sourceRoot, "volume");
  await mkdir(locked);
  await writeFile(path.join(locked, "inside.txt"), "x");
  await chmod(locked, 0o000);
  t.after(async () => {
    await chmod(locked, 0o755);
    await removeSourceEditorFixture(fixture);
  });
  const found = await fixture.service.listFiles({ query: "", sessionId: "session-1" });
  assert.equal(found.ok, true, JSON.stringify(found).slice(0, 400));
  const listed = found.files.map((file) => file.path);
  assert.ok(listed.includes("tests/ENOENT.test.js"), listed.join(", "));
  assert.ok(listed.includes("src/app.js"), listed.join(", "));
  assert.ok(!listed.some((file) => file.startsWith("volume/")), listed.join(", "));
});

test("source editor reads and saves files with hash conflict protection", async () => {
  const fixture = await createSourceEditorFixture();
  try {
    const readResponse = await fixture.service.readFile({
      path: "src/app.js",
      sessionId: "session-1"
    });
    assert.equal(readResponse.ok, true);
    assert.equal(readResponse.file.text, "console.log('one');\n");
    const nestedReadResponse = await fixture.service.readFile({
      path: "src/pages/admin/index.jsx",
      sessionId: "session-1"
    });
    assert.equal(nestedReadResponse.ok, true);
    assert.equal(nestedReadResponse.revealTree.children[0].path, "src");
    assert.equal(nestedReadResponse.revealTree.children[0].children[0].path, "src/pages");
    assert.equal(nestedReadResponse.revealTree.children[0].children[0].children[0].path, "src/pages/admin");
    assert.equal(
      nestedReadResponse.revealTree.children[0].children[0].children[0].children[0].path,
      "src/pages/admin/index.jsx"
    );

    const saveResponse = await fixture.service.saveFile({
      baseHash: readResponse.file.hash,
      originId: "tab-1",
      path: "src/app.js",
      projectSlug: "shop",
      sessionId: "session-1",
      text: "console.log('two');\n"
    });
    assert.equal(saveResponse.ok, true);
    assert.equal(saveResponse.fileChange.hash, saveResponse.file.hash);
    assert.equal(saveResponse.fileChange.originId, "tab-1");
    assert.equal(saveResponse.fileChange.path, "src/app.js");
    assert.equal(saveResponse.fileChange.projectSlug, "shop");
    assert.equal(saveResponse.fileChange.sessionId, "session-1");
    assert.equal(saveResponse.fileChange.size, saveResponse.file.size);
    assert.match(saveResponse.fileChange.updatedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(await readFile(path.join(fixture.sourceRoot, "src", "app.js"), "utf8"), "console.log('two');\n");
    assert.deepEqual(
      (await readdir(path.join(fixture.sourceRoot, "src"))).filter((entry) => entry.startsWith(".vibe64-write-")),
      []
    );

    const conflictResponse = await fixture.service.saveFile({
      baseHash: readResponse.file.hash,
      path: "src/app.js",
      sessionId: "session-1",
      text: "console.log('three');\n"
    });
    assert.equal(conflictResponse.ok, false);
    assert.equal(conflictResponse.statusCode, 409);
    assert.equal(conflictResponse.errors[0].code, "vibe64_source_editor_conflict");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor creates and saves a file whole, so a reader never sees it empty or half-written", async () => {
  const fixture = await createSourceEditorFixture();
  const directory = path.join(fixture.sourceRoot, "src");
  const scriptPath = path.join(directory, "app.js");
  await chmod(scriptPath, 0o750);
  const events = [];
  let sentinelSeen;
  const sentinel = new Promise((resolve) => { sentinelSeen = resolve; });
  const watcher = watch(directory, (type, name) => {
    events.push(`${type}:${name}`);
    if (name === "sentinel") sentinelSeen();
  });
  const earlierReader = await open(scriptPath, "r");
  try {
    const read = await fixture.service.readFile({ path: "src/app.js", sessionId: "session-1" });
    const created = await fixture.service.createFile({ path: "src/whole.json", sessionId: "session-1", text: "{\"whole\":true}\n" });
    const saved = await fixture.service.saveFile({ baseHash: read.file.hash, path: "src/app.js", sessionId: "session-1", text: "console.log('two');\n" });
    assert.equal(created.ok, true);
    assert.equal(saved.ok, true);
    await writeFile(path.join(directory, "sentinel"), "");
    await sentinel;

    // Each file appears once, already whole: no write ever lands on the path a reader opens.
    assert.deepEqual(events.filter((event) => !event.includes(".vibe64-write-") && !event.endsWith(":sentinel")), ["rename:whole.json", "rename:app.js"]);
    assert.equal(await earlierReader.readFile("utf8"), "console.log('one');\n");
    assert.equal(await readFile(scriptPath, "utf8"), "console.log('two');\n");
    assert.equal((await lstat(scriptPath)).mode & 0o777, 0o750);
    assert.deepEqual((await readdir(directory)).filter((entry) => entry.startsWith(".vibe64-write-")), []);
  } finally {
    watcher.close();
    await earlierReader.close();
    await removeSourceEditorFixture(fixture);
  }
});

test("a temporary file a killed editor write leaves is never committed, and the next write in its folder removes it once stale", async () => {
  const fixture = await createSourceEditorFixture();
  const directory = path.join(fixture.sourceRoot, "src");
  const git = (...args) => spawnSync("git", ["-C", fixture.sourceRoot, ...args], { encoding: "utf8" });
  try {
    assert.equal(git("init", "-q").status, 0);
    const stale = path.join(directory, ".vibe64-write-11111111-1111-4111-8111-111111111111.tmp");
    const live = path.join(directory, ".vibe64-write-22222222-2222-4222-8222-222222222222.tmp");
    const nested = path.join(fixture.sourceRoot, "docs", ".vibe64-write-33333333-3333-4333-8333-333333333333.tmp");
    const unrelated = path.join(directory, ".vibe64-write-notes.txt");
    await mkdir(path.dirname(nested), { recursive: true });
    for (const file of [stale, live, nested, unrelated]) await writeFile(file, "partial");
    const minutesAgo = new Date(Date.now() - 2 * 60_000);
    await utimes(stale, minutesAgo, minutesAgo);
    await utimes(nested, minutesAgo, minutesAgo);

    const read = await fixture.service.readFile({ path: "src/app.js", sessionId: "session-1" });
    const saved = await fixture.service.saveFile({ baseHash: read.file.hash, path: "src/app.js", sessionId: "session-1", text: "console.log('two');\n" });
    assert.equal(saved.ok, true, JSON.stringify(saved));

    // Save stages with Git, which ignores the editor's temporary files anywhere in the source, and nothing else.
    const staged = git("add", "-A", "--dry-run", "--", ".").stdout;
    assert.doesNotMatch(staged, /\.vibe64-write-[^\n]*\.tmp/u, staged);
    assert.match(staged, /src\/\.vibe64-write-notes\.txt/u, staged);
    assert.match(staged, /src\/app\.js/u, staged);
    // The write removed the stale one in its own folder; one a live write may still hold, another folder's and an
    // unrelated name stay.
    await assert.rejects(lstat(stale), { code: "ENOENT" });
    for (const file of [live, nested, unrelated]) assert.ok(await lstat(file));
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor creates new files without overwriting existing or excluded paths", async () => {
  const fixture = await createSourceEditorFixture();
  try {
    const createResponse = await fixture.service.createFile({
      originId: "tab-1",
      path: "src/features/new-view.ts",
      projectSlug: "shop",
      sessionId: "session-1"
    });
    assert.equal(createResponse.ok, true);
    assert.equal(createResponse.file.path, "src/features/new-view.ts");
    assert.equal(createResponse.file.text, "");
    assert.equal(createResponse.fileChange.hash, createResponse.file.hash);
    assert.equal(createResponse.fileChange.originId, "tab-1");
    assert.equal(createResponse.fileChange.path, "src/features/new-view.ts");
    assert.equal(createResponse.fileChange.projectSlug, "shop");
    assert.equal(createResponse.fileChange.sessionId, "session-1");
    assert.equal(createResponse.revealTree.children[0].path, "src");
    assert.equal(createResponse.revealTree.children[0].children[0].path, "src/features");
    assert.equal(
      await readFile(path.join(fixture.sourceRoot, "src", "features", "new-view.ts"), "utf8"),
      ""
    );

    const existingResponse = await fixture.service.createFile({
      path: "src/features/new-view.ts",
      sessionId: "session-1"
    });
    assert.equal(existingResponse.ok, false);
    assert.equal(existingResponse.statusCode, 409);
    assert.equal(existingResponse.errors[0].code, "vibe64_source_editor_file_exists");

    const excludedResponse = await fixture.service.createFile({
      path: ".git/generated.js",
      sessionId: "session-1"
    });
    assert.equal(excludedResponse.ok, false);
    assert.equal(excludedResponse.statusCode, 403);
    assert.equal(excludedResponse.errors[0].code, "vibe64_source_editor_file_excluded");

    const traversalResponse = await fixture.service.createFile({
      path: "src/../other.js",
      sessionId: "session-1"
    });
    assert.equal(traversalResponse.ok, false);
    assert.equal(traversalResponse.errors[0].code, "vibe64_invalid_source_editor_path_segment");

    const text = '{"version":1,"actors":[]}\n';
    const initialized = await fixture.service.createFile({ path: "data-overview.json", sessionId: "session-1", text });
    assert.equal(initialized.ok, true);
    assert.equal(initialized.file.text, text);
    assert.equal(await readFile(path.join(fixture.sourceRoot, "data-overview.json"), "utf8"), text);
    const binary = await fixture.service.createFile({ path: "src\\invalid.json", sessionId: "session-1", text: "a\u0000b" });
    assert.equal(binary.ok, false);
    assert.equal(binary.statusCode, 415);
    assert.equal(binary.errors[0].code, "vibe64_source_editor_binary_file");
    assert.equal(binary.details.path, "src/invalid.json");
    const oversized = await fixture.service.createFile({ path: "large.txt", sessionId: "session-1", text: "x".repeat(1024 * 1024 + 1) });
    assert.equal(oversized.statusCode, 413);
    assert.equal(oversized.errors[0].code, "vibe64_source_editor_file_too_large");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor serializes writes with session renewal and keeps quiesced source read-only", async () => {
  const lockCalls = [];
  let quiesced = false;
  const fixture = await createSourceEditorFixture({
    async writeExclusive(sessionId, operationName, operation) {
      lockCalls.push({ operationName, sessionId });
      if (quiesced) {
        const error = new Error("Session renewal is in progress.");
        error.code = "vibe64_session_renewal_quiesced";
        error.statusCode = 409;
        throw error;
      }
      return {
        acquired: true,
        value: await operation()
      };
    }
  });
  try {
    const read = await fixture.service.readFile({
      path: "src/app.js",
      sessionId: "session-1"
    });
    const saved = await fixture.service.saveFile({
      baseHash: read.file.hash,
      path: "src/app.js",
      sessionId: "session-1",
      text: "console.log('before renewal');\n"
    });
    assert.equal(saved.ok, true);
    quiesced = true;

    const blockedSave = await fixture.service.saveFile({
      baseHash: saved.file.hash,
      path: "src/app.js",
      sessionId: "session-1",
      text: "console.log('after renewal');\n"
    });
    const blockedCreate = await fixture.service.createFile({
      path: "src/created-during-renewal.js",
      sessionId: "session-1"
    });

    assert.equal(blockedSave.ok, false);
    assert.equal(blockedSave.statusCode, 409);
    assert.equal(blockedSave.errors[0].code, "vibe64_session_renewal_quiesced");
    assert.equal(blockedCreate.ok, false);
    assert.equal(blockedCreate.errors[0].code, "vibe64_session_renewal_quiesced");
    assert.equal(
      await readFile(path.join(fixture.sourceRoot, "src", "app.js"), "utf8"),
      "console.log('before renewal');\n"
    );
    await assert.rejects(
      readFile(path.join(fixture.sourceRoot, "src", "created-during-renewal.js")),
      { code: "ENOENT" }
    );
    assert.deepEqual(lockCalls, [
      { operationName: "agent-write-mode", sessionId: "session-1" },
      { operationName: "agent-write-mode", sessionId: "session-1" },
      { operationName: "agent-write-mode", sessionId: "session-1" }
    ]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor rejects assistant-backed explanations before inspecting a quiesced provider", async () => {
  let providerInspections = 0;
  const fixture = await createSourceEditorFixture({
    sessionState: {
      status: "renewal_quiesced"
    },
    terminals: {
      resolveAssistantPurpose() {
        providerInspections += 1;
        throw new Error("The provider must not be inspected after renewal quiescence.");
      }
    }
  });
  try {
    const blocked = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(blocked.ok, false);
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.errors[0].code, "vibe64_session_renewal_quiesced");
    assert.equal(providerInspections, 0);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor rejects explanation admission before provider inspection or ledger writes", async () => {
  let providerInspections = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      resolveAssistantPurpose() {
        providerInspections += 1;
        throw new Error("Provider inspection must stay behind session admission.");
      }
    },
    async writeExclusive() {
      return {
        acquired: false,
        value: {
          code: "vibe64_session_renewal_quiesced",
          error: "Session renewal is in progress.",
          ok: false,
          retryable: true
        }
      };
    }
  });
  try {
    const blocked = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(blocked.ok, false);
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.errors[0].code, "vibe64_source_explanation_session_busy");
    assert.equal(providerInspections, 0);
    await assert.rejects(
      readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor keeps provider failure cleanup ownership inside its conversation admission", async () => {
  let fixture = null;
  let lockHeld = false;
  let lockReleased = false;
  const providerStages = [];
  fixture = await createSourceEditorFixture({
    terminals: {
      resolveAssistantPurpose() {
        assert.equal(lockHeld, true);
        providerStages.push("describe");
        return sourceRoutingDecision("codex", "codex-account-fixture-v1");
      },
      async deleteEphemeralAgentConversation(_sessionId, input = {}) {
        assert.equal(lockHeld, true);
        providerStages.push("cleanup");
        return {
          code: "unit_cleanup_failed",
          error: "Unit cleanup failed.",
          ok: false,
          threadId: input.conversationId
        };
      },
      resolveEphemeralAgentExecutionProfile() {
        assert.equal(lockHeld, true);
        providerStages.push("profile");
        return resolvedSourceExplanationProfile();
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        assert.equal(lockHeld, true);
        providerStages.push("turn");
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-admission-failure",
          type: "thread"
        });
        await options.onEvent({
          threadId: "agent-thread-admission-failure",
          turnId: "agent-turn-admission-failure",
          type: "turn"
        });
        const error = new Error("Unit detached turn failed.");
        error.code = "unit_detached_turn_failed";
        error.statusCode = 502;
        throw error;
      }
    },
    async writeExclusive(_sessionId, operationName, operation) {
      assert.match(operationName, /^source-explanation-/u);
      assert.equal(lockHeld, false);
      lockHeld = true;
      try {
        return {
          acquired: true,
          value: await operation()
        };
      } catch (error) {
        const ledger = JSON.parse(await readFile(path.join(
          fixture.sourceEditorTempRoot,
          "source-editor-explanation-cleanup.json"
        ), "utf8"));
        assert.equal(ledger.records.length, 1);
        assert.equal(ledger.records[0].agentThreadId, "agent-thread-admission-failure");
        throw error;
      } finally {
        lockHeld = false;
        lockReleased = true;
      }
    }
  });
  try {
    const failed = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(failed.ok, false);
    assert.equal(failed.code, "unit_detached_turn_failed");
    assert.equal(lockReleased, true);
    assert.deepEqual(providerStages, ["describe", "profile", "turn", "cleanup"]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("explanations overlap source work and exclude only a second turn in the same conversation", async (t) => {
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let store;
  const fixture = await createSourceEditorFixture({
    writeExclusive(...args) {
      return store.runSessionExclusive(...args);
    },
    terminals: {
      async runEphemeralAgentChatTurn(_sessionId, _input, options) {
        await options.onEvent({ threadId: "thread-concurrent", type: "thread" });
        await options.onEvent({ threadId: "thread-concurrent", turnId: "turn-concurrent", type: "turn" });
        entered.resolve();
        await finish.promise;
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("This logs one."),
          threadId: "thread-concurrent",
          turnId: "turn-concurrent"
        };
      }
    }
  });
  t.after(async () => {
    finish.resolve();
    await removeSourceEditorFixture(fixture);
  });
  store = createVibe64SessionStore({
    projectContextRoot: fixture.sourceRoot,
    projectRuntimeRoot: path.join(fixture.root, "session-runtime")
  });
  await store.createSession({ sessionId: "session-1" });
  const input = {
    explanationId: "exp_concurrent",
    path: "src/app.js",
    scope: "file",
    sessionId: "session-1"
  };
  let explaining;
  const foreground = await store.runSessionExclusive("session-1", "agent-write-mode", async () => {
    explaining = fixture.service.streamExplanation(input, unreadStream);
    await entered.promise;
    return "foreground completed while explanation was answering";
  });
  assert.equal(foreground.acquired, true);
  const duplicate = await followUpSource(fixture.service, {
    explanationId: input.explanationId,
    message: "Another question",
    sessionId: input.sessionId
  });
  assert.equal(duplicate.code, "vibe64_source_explanation_busy");
  const current = await fixture.service.readFile(input);
  const saved = await fixture.service.saveFile({
    ...input,
    baseHash: current.file.hash,
    text: "console.log('two');\n"
  });
  assert.equal(saved.ok, true);
  finish.resolve();
  await explaining;
});

test("source editor resolves relative import targets inside the session source", async () => {
  const fixture = await createSourceEditorFixture({
    extraFiles: [
      {
        path: "src/client/App.vue",
        text: "import { startServer } from '../server';\n"
      },
      {
        path: "src/server.ts",
        text: "export function startServer() {}\n"
      },
      {
        path: "src/lib/index.js",
        text: "export const lib = true;\n"
      }
    ]
  });
  try {
    const extensionResponse = await fixture.service.resolvePath({
      fromPath: "src/client/App.vue",
      sessionId: "session-1",
      target: "../server"
    });
    const indexResponse = await fixture.service.resolvePath({
      fromPath: "src/client/App.vue",
      sessionId: "session-1",
      target: "../lib"
    });

    assert.equal(extensionResponse.ok, true);
    assert.equal(extensionResponse.resolved, true);
    assert.equal(extensionResponse.path, "src/server.ts");
    assert.equal(indexResponse.ok, true);
    assert.equal(indexResponse.resolved, true);
    assert.equal(indexResponse.path, "src/lib/index.js");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor does not resolve import targets into VCS internals", async () => {
  const fixture = await createSourceEditorFixture({
    extraFiles: [{
      path: ".git/config",
      text: "[core]\n"
    }]
  });
  try {
    const response = await fixture.service.resolvePath({
      fromPath: "src/app.js",
      sessionId: "session-1",
      target: "../.git/config"
    });

    assert.equal(response.ok, true);
    assert.equal(response.resolved, false);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor runs temporary explanation chats, follow-ups, stale state, and cleanup", async () => {
  const generatorCalls = [];
  const deletedThreads = [];
  const followupPrompts = [];
  const fixture = await createSourceEditorFixture({
    explanationFollowupGenerator(input) {
      followupPrompts.push(input.prompt);
      const message = input.prompt.split("User follow-up:\n").at(-1);
      const file = input.prompt.match(/^File: (.*)$/mu)[1];
      const line = input.prompt.match(/^Target: lines (\d+)/mu)[1];
      return `Answered ${message} for ${file}:${line}.`;
    },
    explanationGenerator(input) {
      generatorCalls.push(promptCode(input.prompt));
      return {
        agentThreadId: `thread-${generatorCalls.length}`,
        body: `Generated explanation for:\n${generatorCalls.at(-1)}`
      };
    },
    terminals: {
      async deleteEphemeralAgentConversation(sessionId, input = {}) {
        // Helpers that never opened a conversation (cache hits) are released too.
        if (input.conversationId) deletedThreads.push({
          threadId: input.conversationId
        });
        return {
          ok: true,
          status: "deleted",
          threadId: input.conversationId
        };
      }
    }
  });
  try {
    const createResponse = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(createResponse.ok, true);
    assert.equal(createResponse.explanation.title, "app.js line 1");
    assert.ok(createResponse.explanation.messages.some((message) => message.text === "Explain src/app.js:1."), "one line is not a range");
    assert.equal(createResponse.explanation.model, resolvedSourceExplanationProfile().model);
    assert.equal(createResponse.explanation.agentThreadId, "thread-1");
    assert.equal(createResponse.explanation.stale, false);
    assert.equal(generatorCalls.length, 1);

    const repeatedResponse = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(repeatedResponse.ok, true);
    assert.notEqual(repeatedResponse.explanation.id, createResponse.explanation.id);
    assert.equal(repeatedResponse.explanation.engine, "agent-cache");
    assert.equal(generatorCalls.length, 1);

    const partialResponse = await explainSource(fixture.service, {
      endColumn: 8,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(partialResponse.ok, true);
    assert.notEqual(partialResponse.explanation.id, createResponse.explanation.id);
    assert.equal(generatorCalls.length, 2);
    assert.equal(generatorCalls[1], "console");

    const followupResponse = await followUpSource(fixture.service, {
      explanationId: createResponse.explanation.id,
      message: "why?",
      sessionId: "session-1"
    });
    assert.equal(followupResponse.ok, true);
    assert.deepEqual(followupResponse.explanation.followups.map((entry) => entry.role), [
      "user",
      "assistant"
    ]);
    assert.match(followupResponse.explanation.followups[1].text, /Answered why\?/u);
    // A follow-up's answer joins the chat; the explanation it asks about stays the explanation.
    assert.equal(followupResponse.explanation.body, createResponse.explanation.body);
    assert.equal(followupResponse.explanation.summary, createResponse.explanation.summary);
    assert.match(followupResponse.explanation.messages.at(-1).text, /Answered why\?/u);

    await writeFile(path.join(fixture.sourceRoot, "src", "app.js"), "console.log('changed');\n");
    const staleResponse = await followUpSource(fixture.service, {
      explanationId: createResponse.explanation.id,
      message: "still current?",
      sessionId: "session-1"
    });
    assert.equal(staleResponse.ok, true);
    assert.equal(staleResponse.explanation.stale, true);
    assert.match(staleResponse.explanation.staleReason, /changed/u);
    const explained = followupPrompts.at(-1).split("Current explanation body:\n")[1].split("\n\nUser follow-up:")[0];
    assert.equal(explained, createResponse.explanation.body, "the next follow-up asks about the explanation, not the last answer");

    const deleteResponse = await fixture.service.deleteExplanation({
      explanationId: createResponse.explanation.id,
      sessionId: "session-1"
    });
    assert.equal(deleteResponse.ok, true);
    assert.equal(deleteResponse.deleted, true);
    assert.deepEqual(deletedThreads, [{
      threadId: "thread-1"
    }]);

    const deletedFollowupResponse = await followUpSource(fixture.service, {
      explanationId: createResponse.explanation.id,
      message: "after close?",
      sessionId: "session-1"
    });
    assert.equal(deletedFollowupResponse.ok, false);
    assert.equal(deletedFollowupResponse.code, "vibe64_source_explanation_not_found");
    assert.equal(deletedFollowupResponse.error, "Source explanation was not found. Explain the code again to start a new one.");

    // The helper ledger keeps the explanations still open and forgets the deleted one.
    const ledger = JSON.parse(await readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"));
    const ledgerIds = ledger.records.map((record) => record.id);
    assert.ok(ledgerIds.includes(partialResponse.explanation.id), "an explanation still open stays in the ledger");
    assert.equal(ledgerIds.includes(createResponse.explanation.id), false, "a deleted explanation leaves no ledger record");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

// A selection past the prompt's size was once described to the model as "the whole file", with the selection's own
// line and character counts.
test("an over-long selection is described as an excerpt of the selection, and a long file as one of the file", () => {
  const selectedText = Array.from({ length: 4_000 }, (_, index) => `const value${index} = ${index};`).join("\n");
  const selection = sourceEditorExplanationPromptCode({ range: { scope: "selection" }, selectedText });
  assert.equal(selection.label, "Selected code excerpt");
  assert.doesNotMatch(selection.note, /file/u);
  assert.match(selection.note, /The whole selection has 4000 lines/u);
  const file = sourceEditorExplanationPromptCode({ range: { scope: "file" }, selectedText });
  assert.equal(file.label, "File excerpt");
  assert.match(file.note, /The whole file has 4000 lines/u);
});

test("source editor streams explanation chat events through the agent service", async () => {
  const events = [];
  const streamCalls = [];
  const fixture = await createSourceEditorFixture({
    terminals: {
      async runEphemeralAgentChatTurn(sessionId, input = {}, options = {}) {
        streamCalls.push({ ...input, expectedConnectionIdentity: options.expectedConnectionIdentity });
        if (input.promptLabel === "Source code explanation follow-up") {
          assert.equal(input.threadId, "agent-thread-1");
          await options.onEvent({
            status: "inProgress",
            threadId: "agent-thread-1",
            turnId: "agent-turn-followup",
            type: "turn"
          });
          return {
            executionProfile: resolvedSourceExplanationProfile(),
            ok: true,
            text: structuredExplanation("Follow-up complete."),
            threadId: "agent-thread-1",
            turnId: "agent-turn-followup"
          };
        }
        assert.equal(input.promptLabel, "Source code explanation");
        assert.match(input.prompt, /role in the system/u);
        await options.onEvent({
          threadId: "agent-thread-1",
          type: "thread"
        });
        await options.onEvent({
          status: "inProgress",
          threadId: "agent-thread-1",
          turnId: "agent-turn-1",
          type: "turn"
        });
        await options.onEvent({
          classification: {
            kind: "live_progress",
            text: "## Role\nStreaming"
          },
          threadId: "agent-thread-1",
          turnId: "agent-turn-1",
          type: "notification"
        });
        assert.equal(events.find(event => event.type === 'source-explanation.message')?.text, '## Role\nStreaming', 'progress must reach the reader before the turn finishes');
        assert.equal(events.some(event => event.type === 'source-explanation.finished'), false);
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("## Role\nStreaming complete"),
          threadId: "agent-thread-1",
          turnId: "agent-turn-1"
        };
      }
    }
  });
  try {
    await fixture.service.streamExplanation({
      assistantMessageId: "msg_assistant",
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_stream",
      path: "src/app.js",
      scope: "selection",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      userMessageId: "msg_user"
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    assert.equal(events.find((event) => event.type === "source-explanation.error"), undefined, JSON.stringify(events));
    assert.deepEqual(events.map((event) => event.type), [
      "source-explanation.started",
      "source-explanation.thread",
      "source-explanation.turn",
      "source-explanation.message",
      "source-explanation.execution-profile",
      "source-explanation.message",
      "source-explanation.finished"
    ]);
    assert.equal(events[0].explanation.status, "running");
    assert.equal(events[3].text, "## Role\nStreaming");
    assert.deepEqual(events[4].executionProfile, resolvedSourceExplanationProfile());
    assert.equal(events[5].text, "## Role\nStreaming complete");
    assert.equal(events[6].explanation.agentThreadId, "agent-thread-1");
    assert.equal(events[6].explanation.agentTurnId, "agent-turn-1");
    assert.equal(events[6].explanation.model, "gpt-5.6-luna");
    assert.equal(events[6].explanation.agentSettings, null);
    assert.deepEqual(events[6].explanation.executionProfile, resolvedSourceExplanationProfile());
    assert.equal(events[6].explanation.messages.at(-1).text, "## Role\nStreaming complete");
    assert.equal(streamCalls[0].agentSettings, undefined);
    assert.deepEqual(streamCalls[0].executionProfile, resolvedSourceExplanationProfile());
    assert.equal(
      streamCalls[0].expectedConnectionIdentity,
      "codex-account-fixture-v1"
    );
    assert.deepEqual(streamCalls[0].outputSchema.required, ["answer"]);
    assert.equal(streamCalls[0].outputSchema.properties.answer.maxLength, 5_000);
    assert.match(streamCalls[0].prompt, /5,000 characters/u);
    assert.match(streamCalls[0].prompt, /Use only the bounded source context/u);
    assert.doesNotMatch(streamCalls[0].prompt, /inspect the repository read-only/iu);

    const followupEvents = [];
    await fixture.service.streamExplanationFollowup({
      assistantMessageId: "msg_followup_assistant",
      explanationId: "exp_stream",
      message: "Can you go deeper?",
      sessionId: "session-1",
      userMessageId: "msg_followup_user"
    }, {
      emit(event) {
        followupEvents.push(event);
      },
      isClosed() {
        return false;
      }
    });
    const followupFinished = followupEvents.find((event) => event.type === "source-explanation.finished");
    assert.equal(streamCalls[1].agentSettings, undefined);
    assert.equal(streamCalls[1].outputSchema.properties.answer.maxLength, 4_000);
    assert.match(streamCalls[1].prompt, /4,000 characters/u);
    assert.equal(
      streamCalls[1].expectedConnectionIdentity,
      "codex-account-fixture-v1"
    );
    assert.deepEqual(streamCalls[1].executionProfile, resolvedSourceExplanationProfile());
    assert.equal(followupFinished.explanation.model, "gpt-5.6-luna");
    assert.equal(followupFinished.explanation.agentSettings, null);
    assert.deepEqual(followupFinished.explanation.executionProfile, resolvedSourceExplanationProfile());
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor persists the resolved profile while running and through an interrupted failure", async () => {
  const events = [];
  let cleanupAttempts = 0;
  let markTurnReady = () => {};
  let releaseTurn = () => {};
  const turnReady = new Promise((resolve) => {
    markTurnReady = resolve;
  });
  const turnReleased = new Promise((resolve) => {
    releaseTurn = resolve;
  });
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation() {
        cleanupAttempts += 1;
        return { ok: true };
      },
      async stopEphemeralAgentConversation(_sessionId, input = {}) {
        assert.deepEqual(input.executionProfile, resolvedSourceExplanationProfile());
        releaseTurn();
        return {
          ok: true,
          status: "interrupted"
        };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-audited-stop",
          type: "thread"
        });
        await options.onEvent({
          status: "inProgress",
          threadId: "agent-thread-audited-stop",
          turnId: "agent-turn-audited-stop",
          type: "turn"
        });
        markTurnReady();
        await turnReleased;
        return {
          code: "vibe64_codex_turn_interrupted",
          error: "The source explanation was interrupted.",
          executionProfile: resolvedSourceExplanationProfile(),
          ok: false,
          threadId: "agent-thread-audited-stop",
          turnId: "agent-turn-audited-stop"
        };
      }
    }
  });
  try {
    const streaming = fixture.service.streamExplanation({
      assistantMessageId: "msg_audited_stop_assistant",
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_audited_stop",
      path: "src/app.js",
      scope: "selection",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      userMessageId: "msg_audited_stop_user"
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    await turnReady;
    const profileEvent = events.find((event) => event.type === "source-explanation.execution-profile");
    assert.deepEqual(profileEvent.explanation.executionProfile, resolvedSourceExplanationProfile());
    assert.equal(profileEvent.explanation.status, "running");

    const stopped = await fixture.service.stopExplanation({
      explanationId: "exp_audited_stop",
      sessionId: "session-1"
    });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.explanation.status, "stopped");
    assert.deepEqual(stopped.explanation.executionProfile, resolvedSourceExplanationProfile());

    releaseTurn();
    await streaming;
    const finished = events.filter((event) => event.type === "source-explanation.finished").at(-1);
    assert.equal(finished.explanation.status, "stopped");
    assert.deepEqual(finished.explanation.executionProfile, resolvedSourceExplanationProfile());
    assert.equal(cleanupAttempts, 0);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor deletes announced streaming threads when the resulting explanation is unusable", async (t) => {
  const outcomes = [
    "throws",
    "rejected",
    "missing-profile",
    "wrong-profile",
    "invalid-output"
  ];
  for (const outcome of outcomes) {
    await t.test(outcome, async () => {
      const deletedThreads = [];
      const threadId = `agent-thread-stream-${outcome}`;
      const turnId = `agent-turn-stream-${outcome}`;
      const fixture = await createSourceEditorFixture({
        terminals: {
          async deleteEphemeralAgentConversation(sessionId, input = {}) {
            deletedThreads.push({
              executionProfile: input.executionProfile,
              threadId: input.conversationId
            });
            return { ok: true };
          },
          async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
            await options.onEvent({
              executionProfile: resolvedSourceExplanationProfile(),
              type: "execution-profile"
            });
            await options.onEvent({
              threadId,
              type: "thread"
            });
            await options.onEvent({
              threadId,
              turnId,
              type: "turn"
            });
            if (outcome === "throws") {
              const error = new Error("Unit streaming turn threw.");
              error.code = "unit_stream_threw";
              throw Object.freeze(error);
            }
            if (outcome === "rejected") {
              return {
                code: "unit_stream_rejected",
                error: "Unit streaming turn was rejected.",
                executionProfile: resolvedSourceExplanationProfile(),
                ok: false,
                threadId,
                turnId
              };
            }
            const result = {
              ok: true,
              text: structuredExplanation("A structurally valid streaming answer."),
              threadId,
              turnId
            };
            if (outcome !== "missing-profile") {
              result.executionProfile = outcome === "wrong-profile"
                ? {
                    ...resolvedSourceExplanationProfile(),
                    workloadId: "commit_title"
                  }
                : resolvedSourceExplanationProfile();
            }
            if (outcome === "invalid-output") {
              result.text = "not-json";
            }
            return result;
          }
        }
      });
      const events = [];
      try {
        await fixture.service.streamExplanation({
          assistantMessageId: `msg_assistant_${outcome}`,
          endColumn: 20,
          endLine: 1,
          explanationId: `exp_stream_${outcome}`,
          path: "src/app.js",
          sessionId: "session-1",
          startColumn: 1,
          startLine: 1,
          userMessageId: `msg_user_${outcome}`
        }, {
          emit(event) {
            events.push(event);
          },
          isClosed() {
            return false;
          }
        });

        assert.deepEqual(deletedThreads, [{
          executionProfile: resolvedSourceExplanationProfile(),
          threadId
        }]);
        const failed = events.find((event) => event.type === "source-explanation.failed");
        assert.equal(failed.explanation.status, "failed");
        assert.equal(failed.explanation.agentThreadId, "");
        assert.equal(failed.explanation.agentTurnId, "");
        assert.deepEqual(
          failed.explanation.executionProfile,
          resolvedSourceExplanationProfile()
        );
        await assert.rejects(
          readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"),
          { code: "ENOENT" }
        );
      } finally {
        await removeSourceEditorFixture(fixture);
      }
    });
  }
});

test("source editor retains streaming ownership unless cleanup explicitly succeeds", async () => {
  let cleanupAttempts = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation() {
        cleanupAttempts += 1;
        return cleanupAttempts === 1 ? undefined : { ok: true };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-stream-retry",
          type: "thread"
        });
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: "not-json",
          threadId: "agent-thread-stream-retry",
          turnId: "agent-turn-stream-retry"
        };
      }
    }
  });
  const events = [];
  try {
    await fixture.service.streamExplanation({
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_stream_retry",
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    const failed = events.find((event) => event.type === "source-explanation.failed");
    assert.equal(failed.explanation.status, "failed");
    assert.equal(failed.explanation.agentThreadId, "agent-thread-stream-retry");
    const ledgerPath = path.join(
      fixture.sourceEditorTempRoot,
      "source-editor-explanation-cleanup.json"
    );
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(ledger.records[0].agentThreadId, "agent-thread-stream-retry");

    const retry = await fixture.service.deleteExplanation({
      explanationId: "exp_stream_retry",
      sessionId: "session-1"
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.deleted, true);
    assert.equal(cleanupAttempts, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor immediately cleans a result missing its final audit profile", async () => {
  const deletedThreads = [];
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(sessionId, input = {}) {
        deletedThreads.push({
          threadId: input.conversationId
        });
        return {
          ok: true,
          status: "deleted"
        };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-invalid-cleaned",
          type: "thread"
        });
        return {
          ok: true,
          text: structuredExplanation("This answer lacks a final audit profile."),
          threadId: "agent-thread-invalid-cleaned",
          turnId: "agent-turn-invalid-cleaned"
        };
      }
    }
  });
  try {
    const response = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      originId: "tab:invalid-cleaned",
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(response.ok, false);
    assert.equal(response.code, "vibe64_source_explanation_execution_profile_missing");
    assert.deepEqual(deletedThreads, [{
      threadId: "agent-thread-invalid-cleaned"
    }]);
    await assert.rejects(
      readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor isolates helper execution while retaining the selected connection and user", async () => {
  const operationOptions = [];
  const vibe64User = {
    email: "ada@example.test",
    username: "ada"
  };
  const fixture = await createSourceEditorFixture({
    agentAccountIdentitySignature: "codex-account-ada-v1",
    agentProviderId: "codex",
    terminals: {
      resolveAssistantPurpose(_input, options = {}) {
        assert.equal(options.session.metadata.agent_identity_provider, "codex");
        assert.deepEqual(options.vibe64User, vibe64User);
        assert.equal(typeof options.runtime.getSession, "function");
        return sourceRoutingDecision("codex", "codex-account-ada-v1");
      },
      async deleteEphemeralAgentConversation(_sessionId, input, options = {}) {
        assert.deepEqual(input.executionProfile, resolvedSourceExplanationProfile());
        operationOptions.push(options);
        return {
          ok: true,
          status: "deleted"
        };
      },
      async runEphemeralAgentChatTurn(_sessionId, input, options = {}) {
        assert.equal(options.expectedConnectionIdentity, "codex-account-ada-v1");
        operationOptions.push(options);
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-provider-context",
          type: "thread"
        });
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("Provider context answer."),
          threadId: "agent-thread-provider-context",
          turnId: "agent-turn-provider-context"
        };
      }
    }
  });
  try {
    const created = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      vibe64User
    });
    assert.equal(created.ok, true);
    const deleted = await fixture.service.deleteExplanation({
      explanationId: created.explanation.id,
      sessionId: "session-1",
      vibe64User
    });
    assert.equal(deleted.ok, true);
    assert.equal(operationOptions.length, 2);
    for (const options of operationOptions) {
      assert.equal(options.assistantSelection.engineId, "codex");
      assert.equal(options.session, undefined);
      assert.equal(options.runtime, undefined);
      assert.deepEqual(options.vibe64User, vibe64User);
    }
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor cleans a rejected agent result after its thread is announced", async () => {
  const deletedThreads = [];
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(sessionId, input = {}) {
        deletedThreads.push({
          executionProfile: input.executionProfile,
          threadId: input.conversationId
        });
        return {
          ok: true,
          status: "deleted"
        };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-rejected-cleaned",
          type: "thread"
        });
        return {
          code: "unit_agent_rejected",
          error: "Unit agent rejected the explanation.",
          executionProfile: resolvedSourceExplanationProfile(),
          ok: false,
          threadId: "agent-thread-rejected-cleaned",
          turnId: "agent-turn-rejected-cleaned"
        };
      }
    }
  });
  try {
    const response = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(response.ok, false);
    assert.equal(response.code, "unit_agent_rejected");
    assert.deepEqual(deletedThreads, [{
      executionProfile: resolvedSourceExplanationProfile(),
      threadId: "agent-thread-rejected-cleaned"
    }]);
    await assert.rejects(
      readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor retains cleanup ownership when an agent throws after announcing a thread", async () => {
  let cleanupAttempts = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(_sessionId, input = {}) {
        cleanupAttempts += 1;
        return cleanupAttempts === 1
          ? {
              code: "unit_cleanup_failed",
              error: "Unit cleanup failed.",
              ok: false,
              threadId: input.conversationId
            }
          : {
              ok: true,
              status: "deleted",
              threadId: input.conversationId
            };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-thrown-retry",
          type: "thread"
        });
        await options.onEvent({
          threadId: "agent-thread-thrown-retry",
          turnId: "agent-turn-thrown-retry",
          type: "turn"
        });
        const error = new Error("Unit detached turn failed.");
        error.code = "unit_detached_turn_failed";
        error.statusCode = 502;
        throw Object.freeze(error);
      }
    }
  });
  try {
    const response = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_thrown_retry",
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(response.ok, false);
    assert.equal(response.code, "unit_detached_turn_failed");
    assert.equal(cleanupAttempts, 1);
    const ledger = JSON.parse(await readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"));
    assert.deepEqual(ledger.records.map((record) => [record.id, record.agentThreadId]), [["exp_thrown_retry", "agent-thread-thrown-retry"]]);
    const retry = await fixture.service.deleteExplanation({
      explanationId: "exp_thrown_retry",
      sessionId: "session-1"
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.deleted, true);
    assert.equal(cleanupAttempts, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor does not accept a missing cleanup acknowledgement for an invalid result", async () => {
  let cleanupAttempts = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(_sessionId, input = {}) {
        cleanupAttempts += 1;
        return cleanupAttempts === 1
          ? undefined
          : {
              ok: true,
              status: "deleted",
              threadId: input.conversationId
            };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-invalid-retry",
          type: "thread"
        });
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: "not-json",
          threadId: "agent-thread-invalid-retry",
          turnId: "agent-turn-invalid-retry"
        };
      }
    }
  });
  try {
    const cleanupExplanationId = "exp_invalid_retry";
    const response = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      explanationId: cleanupExplanationId,
      originId: "tab:invalid-retry",
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(response.ok, false);
    assert.equal(response.code, "vibe64_source_explanation_agent_invalid");
    assert.equal(response.error, "The assistant's answer could not be used. Try again, or regenerate the explanation.");
    assert.equal(cleanupAttempts, 1);
    const ledgerPath = path.join(
      fixture.sourceEditorTempRoot,
      "source-editor-explanation-cleanup.json"
    );
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(ledger.records.length, 1);
    assert.equal(ledger.records[0].id, cleanupExplanationId);
    assert.equal(ledger.records[0].status, "failed");
    assert.equal(ledger.records[0].agentThreadId, "agent-thread-invalid-retry");
    assert.equal(ledger.records[0].agentTurnId, "agent-turn-invalid-retry");

    const retry = await fixture.service.deleteExplanation({
      explanationId: cleanupExplanationId,
      sessionId: "session-1"
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.deleted, true);
    assert.equal(cleanupAttempts, 2);
    await assert.rejects(readFile(ledgerPath, "utf8"), { code: "ENOENT" });
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor cache invalidates on source or provider changes and force bypasses", async () => {
  let initialCalls = 0;
  let followupCalls = 0;
  let accountIdentitySignature = "codex-account-ada-v1";
  let providerId = "codex";
  let vibe64User = {
    username: "ada"
  };
  const fixture = await createSourceEditorFixture({
    agentProviderId: () => providerId,
    terminals: {
      resolveAssistantPurpose(_input, options = {}) {
        assert.equal(options.session.metadata.agent_identity_provider, providerId);
        assert.deepEqual(options.vibe64User, vibe64User);
        assert.equal(typeof options.runtime.getSession, "function");
        return sourceRoutingDecision(providerId, accountIdentitySignature);
      },
      async runEphemeralAgentChatTurn(_sessionId, input = {}, options = {}) {
        assert.equal(options.assistantSelection.engineId, providerId);
        assert.deepEqual(options.vibe64User, vibe64User);
        if (input.promptLabel === "Source code explanation follow-up") {
          followupCalls += 1;
          assert.equal(input.threadId, "");
          await options.onEvent({
            executionProfile: resolvedSourceExplanationProfile(),
            type: "execution-profile"
          });
          await options.onEvent({
            threadId: "agent-thread-cache-followup",
            type: "thread"
          });
          return {
            executionProfile: resolvedSourceExplanationProfile(),
            ok: true,
            text: structuredExplanation("Cached explanation follow-up."),
            threadId: "agent-thread-cache-followup",
            turnId: "agent-turn-cache-followup"
          };
        }
        initialCalls += 1;
        const threadId = `agent-thread-cache-${initialCalls}`;
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId,
          type: "thread"
        });
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation(`Cached answer ${initialCalls}.`),
          threadId,
          turnId: `agent-turn-cache-${initialCalls}`
        };
      }
    }
  });
  const explanationRequest = (explanationId, force = false) => ({
    assistantMessageId: `${explanationId}_assistant`,
    endColumn: 20,
    endLine: 1,
    explanationId,
    force,
    path: "src/app.js",
    scope: "selection",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1,
    userMessageId: `${explanationId}_user`,
    vibe64User
  });
  const streamEvents = async (request) => {
    const events = [];
    await fixture.service.streamExplanation(request, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });
    return events;
  };
  try {
    const firstEvents = await streamEvents(explanationRequest("exp_cache_first"));
    const cachedEvents = await streamEvents(explanationRequest("exp_cache_second"));
    const cachedFinished = cachedEvents.find((event) => event.type === "source-explanation.finished");
    assert.equal(initialCalls, 1);
    assert.equal(cachedFinished.cacheHit, true);
    assert.equal(cachedFinished.coalesced, false);
    assert.equal(cachedFinished.explanation.engine, "agent-cache");
    assert.equal(cachedFinished.explanation.agentThreadId, "");
    assert.deepEqual(cachedFinished.explanation.executionProfile, resolvedSourceExplanationProfile());
    assert.equal(
      firstEvents.find((event) => event.type === "source-explanation.finished").explanation.engine,
      "agent-chat"
    );

    const followupEvents = [];
    await fixture.service.streamExplanationFollowup({
      explanationId: cachedFinished.explanation.id,
      message: "Continue from the cached context.",
      sessionId: "session-1",
      vibe64User
    }, {
      emit(event) {
        followupEvents.push(event);
      },
      isClosed() {
        return false;
      }
    });
    assert.equal(followupCalls, 1);
    assert.equal(
      followupEvents.find((event) => event.type === "source-explanation.finished").explanation.agentThreadId,
      "agent-thread-cache-followup"
    );

    await streamEvents({
      ...explanationRequest("exp_cache_different_range"),
      endColumn: 8
    });
    assert.equal(initialCalls, 2);

    await writeFile(path.join(fixture.sourceRoot, "src", "app.js"), "console.log('changed cache key');\n");
    await streamEvents(explanationRequest("exp_cache_changed"));
    assert.equal(initialCalls, 3);

    await streamEvents(explanationRequest("exp_cache_forced", true));
    assert.equal(initialCalls, 4);

    vibe64User = {
      username: "grace"
    };
    await streamEvents(explanationRequest("exp_cache_account_changed"));
    assert.equal(initialCalls, 5);
    await streamEvents(explanationRequest("exp_cache_account_cached"));
    assert.equal(initialCalls, 5);

    accountIdentitySignature = "codex-account-grace-v2";
    await streamEvents(explanationRequest("exp_cache_provider_account_changed"));
    assert.equal(initialCalls, 6);

    providerId = "opencode";
    await streamEvents(explanationRequest("exp_cache_provider_changed"));
    assert.equal(initialCalls, 7);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor cache identity follows the resolved helper profile revision and model", async () => {
  let agentCalls = 0;
  let executionProfile = resolvedSourceExplanationProfile();
  const fixture = await createSourceEditorFixture({
    explanationGenerator(input) {
      agentCalls += 1;
      const resolvedProfile = input.executionProfile;
      return {
        agentThreadId: `agent-thread-profile-cache-${agentCalls}`,
        agentTurnId: `agent-turn-profile-cache-${agentCalls}`,
        body: `Profile cache answer ${agentCalls}.`,
        executionProfile: resolvedProfile
      };
    },
    terminals: {
      resolveAssistantPurpose() {
        return sourceRoutingDecision("codex", "codex-account-profile-cache");
      },
      resolveEphemeralAgentExecutionProfile() {
        return executionProfile;
      }
    }
  });
  const explain = (explanationId) => explainSource(fixture.service, {
    endColumn: 20,
    endLine: 1,
    explanationId,
    path: "src/app.js",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1
  });
  try {
    const initial = await explain("exp_profile_cache_initial");
    executionProfile = {
      ...executionProfile,
      revision: "codex-helper-v2"
    };
    const revised = await explain("exp_profile_cache_revised");
    executionProfile = {
      ...executionProfile,
      model: "gpt-5.4-nano",
      revision: "codex-helper-v3"
    };
    const replacedModel = await explain("exp_profile_cache_replaced_model");
    const cachedReplacement = await explain("exp_profile_cache_replaced_model_cached");

    assert.equal(agentCalls, 3);
    assert.equal(initial.explanation.executionProfile.revision, "codex-helper-v1");
    assert.equal(revised.explanation.executionProfile.revision, "codex-helper-v2");
    assert.equal(replacedModel.explanation.executionProfile.model, "gpt-5.4-nano");
    assert.equal(replacedModel.explanation.engine, "agent-chat");
    assert.equal(cachedReplacement.explanation.engine, "agent-cache");
    assert.equal(cachedReplacement.explanation.executionProfile.model, "gpt-5.4-nano");
    assert.equal(cachedReplacement.explanation.executionProfile.revision, "codex-helper-v3");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source explanation access denial precedes provider inspection, cache reuse, regeneration, streaming, and follow-ups", async () => {
  let restricted = false;
  let accessCalls = 0;
  let providerCalls = 0;
  let profileCalls = 0;
  let generationCalls = 0;
  let followupCalls = 0;
  const fixture = await createSourceEditorFixture({
    explanationFollowupGenerator() {
      followupCalls += 1;
      return "This follow-up must not run.";
    },
    explanationGenerator(input) {
      generationCalls += 1;
      return {
        agentThreadId: `thread-restricted-${generationCalls}`,
        agentTurnId: `turn-restricted-${generationCalls}`,
        body: "Authorized explanation.",
        executionProfile: input.executionProfile
      };
    },
    terminals: {
      resolveAssistantPurpose(input, options) {
        accessCalls += 1;
        assert.equal(input.purpose, "source_explanation");
        assert.equal(options.vibe64User.username, "member");
        if (restricted) return { available: false, reasonCode: "vibe64_assistant_owner_required",
          message: "Only the workspace owner can use this personal AI connection." };
        providerCalls += 1;
        return sourceRoutingDecision("codex", "codex-account-restricted-cache");
      },
      resolveEphemeralAgentExecutionProfile() {
        profileCalls += 1;
        return resolvedSourceExplanationProfile();
      }
    }
  });
  const request = (explanationId, extra = {}) => ({
    endColumn: 20,
    endLine: 1,
    explanationId,
    path: "src/app.js",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1,
    vibe64User: { username: "member" },
    ...extra
  });
  try {
    const created = await explainSource(fixture.service, request("exp_restricted_initial"));
    assert.equal(created.ok, true);
    assert.equal(generationCalls, 1);
    assert.equal(providerCalls > 0, true);
    assert.equal(profileCalls > 0, true);
    const authorizedProviderCalls = providerCalls;
    const authorizedProfileCalls = profileCalls;

    restricted = true;
    const cached = await explainSource(fixture.service, request("exp_restricted_cached"));
    const regenerated = await explainSource(fixture.service, request(
      "exp_restricted_regenerated",
      { force: true }
    ));
    assert.equal(cached.ok, false);
    assert.equal(cached.code, "vibe64_assistant_owner_required");
    assert.equal(regenerated.ok, false);
    assert.equal(regenerated.code, "vibe64_assistant_owner_required");

    const explanationEvents = [];
    await fixture.service.streamExplanation(request("exp_restricted_stream"), {
      emit(event) {
        explanationEvents.push(event);
      },
      isClosed: () => false
    });
    assert.equal(explanationEvents.at(-1).code, "vibe64_assistant_owner_required");

    const followup = await followUpSource(fixture.service, {
      explanationId: created.explanation.id,
      message: "Why?",
      sessionId: "session-1",
      vibe64User: { username: "member" }
    });
    assert.equal(followup.ok, false);
    assert.equal(followup.code, "vibe64_assistant_owner_required");

    const followupEvents = [];
    await fixture.service.streamExplanationFollowup({
      explanationId: created.explanation.id,
      message: "Why?",
      sessionId: "session-1",
      vibe64User: { username: "member" }
    }, {
      emit(event) {
        followupEvents.push(event);
      },
      isClosed: () => false
    });
    assert.equal(followupEvents.at(-1).code, "vibe64_assistant_owner_required");

    assert.equal(accessCalls, authorizedProviderCalls + 5);
    assert.equal(providerCalls, authorizedProviderCalls);
    assert.equal(profileCalls, authorizedProfileCalls);
    assert.equal(generationCalls, 1);
    assert.equal(followupCalls, 0);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor never coalesces an in-flight explanation across resolved profile identity", async () => {
  let agentCalls = 0;
  let executionProfile = resolvedSourceExplanationProfile();
  let markFirstStarted = () => {};
  let releaseFirst = () => {};
  const firstStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  const firstReleased = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const fixture = await createSourceEditorFixture({
    async explanationGenerator(input) {
      agentCalls += 1;
      const call = agentCalls;
      const resolvedProfile = input.executionProfile;
      if (call === 1) {
        markFirstStarted();
        await firstReleased;
      }
      return {
        agentThreadId: `agent-thread-profile-flight-${call}`,
        agentTurnId: `agent-turn-profile-flight-${call}`,
        body: `Profile flight answer ${call}.`,
        executionProfile: resolvedProfile
      };
    },
    terminals: {
      resolveAssistantPurpose() {
        return sourceRoutingDecision("codex", "codex-account-profile-flight");
      },
      resolveEphemeralAgentExecutionProfile() {
        return executionProfile;
      }
    }
  });
  const explain = (explanationId) => explainSource(fixture.service, {
    endColumn: 20,
    endLine: 1,
    explanationId,
    path: "src/app.js",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1
  });
  try {
    const first = explain("exp_profile_flight_first");
    await firstStarted;
    executionProfile = {
      ...executionProfile,
      model: "gpt-5.4-nano",
      revision: "codex-helper-v2"
    };
    const second = await explain("exp_profile_flight_second");
    assert.equal(agentCalls, 2);
    releaseFirst();
    const initial = await first;
    const cachedSecond = await explain("exp_profile_flight_second_cached");

    assert.equal(agentCalls, 2);
    assert.equal(initial.explanation.executionProfile.model, "gpt-5.6-luna");
    assert.equal(second.explanation.executionProfile.model, "gpt-5.4-nano");
    assert.equal(second.explanation.engine, "agent-chat");
    assert.equal(cachedSecond.explanation.engine, "agent-cache");
    assert.equal(cachedSecond.explanation.executionProfile.revision, "codex-helper-v2");
  } finally {
    releaseFirst();
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor does not cache output across an account switch during generation", async () => {
  let accountIdentitySignature = "codex-account-a";
  const expectedAccountIdentitySignatures = [];
  let generationCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      resolveAssistantPurpose() {
        return sourceRoutingDecision("codex", accountIdentitySignature);
      },
      async runEphemeralAgentChatTurn(_sessionId, input, options = {}) {
        generationCalls += 1;
        expectedAccountIdentitySignatures.push(options.expectedConnectionIdentity);
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: `agent-thread-account-race-${generationCalls}`,
          type: "thread"
        });
        if (generationCalls === 1) {
          accountIdentitySignature = "codex-account-b";
        }
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation(`Account-race answer ${generationCalls}.`),
          threadId: `agent-thread-account-race-${generationCalls}`,
          turnId: `agent-turn-account-race-${generationCalls}`
        };
      }
    }
  });
  const request = (explanationId) => ({
    endColumn: 20,
    endLine: 1,
    explanationId,
    path: "src/app.js",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1,
    vibe64User: {
      username: "ada"
    }
  });
  const run = async (explanationId) => {
    const events = [];
    await fixture.service.streamExplanation(request(explanationId), {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });
    return events.find((event) => event.type === "source-explanation.finished");
  };
  try {
    const switchedDuringGeneration = await run("exp_account_race_a");
    const generatedForCurrentAccount = await run("exp_account_race_b");
    const cachedForCurrentAccount = await run("exp_account_race_b_cached");

    assert.equal(switchedDuringGeneration.explanation.engine, "agent-chat");
    assert.equal(generatedForCurrentAccount.explanation.engine, "agent-chat");
    assert.equal(cachedForCurrentAccount.explanation.engine, "agent-cache");
    assert.equal(generationCalls, 2);
    assert.deepEqual(expectedAccountIdentitySignatures, [
      "codex-account-a",
      "codex-account-b"
    ]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor rechecks the account before serving a completed cache entry", async () => {
  let accountIdentitySignature = "codex-account-a";
  let descriptionCalls = 0;
  let generationCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      resolveAssistantPurpose() {
        descriptionCalls += 1;
        const description = sourceRoutingDecision("codex", accountIdentitySignature);
        if (descriptionCalls === 3) {
          accountIdentitySignature = "codex-account-b";
        }
        return description;
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        generationCalls += 1;
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: `agent-thread-cache-race-${generationCalls}`,
          type: "thread"
        });
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation(`Cache-race answer ${generationCalls}.`),
          threadId: `agent-thread-cache-race-${generationCalls}`,
          turnId: `agent-turn-cache-race-${generationCalls}`
        };
      }
    }
  });
  const run = async (explanationId) => {
    const events = [];
    await fixture.service.streamExplanation({
      endColumn: 20,
      endLine: 1,
      explanationId,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      vibe64User: {
        username: "ada"
      }
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });
    return events.find((event) => event.type === "source-explanation.finished");
  };
  try {
    const first = await run("exp_cache_race_a");
    const switchedBeforeReuse = await run("exp_cache_race_b");

    assert.equal(first.explanation.engine, "agent-chat");
    assert.equal(switchedBeforeReuse.explanation.engine, "agent-chat");
    assert.equal(generationCalls, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor explanation cache expires entries using its bounded TTL", async () => {
  let agentCalls = 0;
  let nowMs = 10_000;
  const fixture = await createSourceEditorFixture({
    explanationCacheNow: () => nowMs,
    explanationGenerator() {
      agentCalls += 1;
      return {
        agentThreadId: `agent-thread-ttl-${agentCalls}`,
        agentTurnId: `agent-turn-ttl-${agentCalls}`,
        body: `TTL answer ${agentCalls}.`,
        executionProfile: resolvedSourceExplanationProfile()
      };
    }
  });
  const request = (explanationId) => ({
    endColumn: 20,
    endLine: 1,
    explanationId,
    path: "src/app.js",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1
  });
  try {
    const first = await explainSource(fixture.service, request("exp_ttl_first"));
    const cached = await explainSource(fixture.service, request("exp_ttl_cached"));
    assert.equal(first.ok, true);
    assert.equal(cached.ok, true);
    assert.equal(cached.explanation.engine, "agent-cache");
    assert.equal(agentCalls, 1);

    nowMs += 5 * 60 * 1000;
    const expired = await explainSource(fixture.service, request("exp_ttl_expired"));
    assert.equal(expired.ok, true);
    assert.equal(expired.explanation.engine, "agent-chat");
    assert.equal(agentCalls, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor never reuses a completed explanation without an authoritative account signature", async () => {
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    agentAccountIdentitySignature: "",
    explanationGenerator() {
      agentCalls += 1;
      return {
        agentThreadId: `agent-thread-unsigned-${agentCalls}`,
        agentTurnId: `agent-turn-unsigned-${agentCalls}`,
        body: `Unsigned answer ${agentCalls}.`,
        executionProfile: resolvedSourceExplanationProfile()
      };
    }
  });
  const request = (explanationId) => ({
    endColumn: 20,
    endLine: 1,
    explanationId,
    path: "src/app.js",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1,
    vibe64User: {
      username: "ada"
    }
  });
  try {
    const first = await explainSource(fixture.service, request("exp_unsigned_first"));
    const second = await explainSource(fixture.service, request("exp_unsigned_second"));
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.explanation.engine, "agent-chat");
    assert.equal(second.explanation.engine, "agent-chat");
    assert.equal(agentCalls, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor coalesces concurrent identical explanation requests", async () => {
  let agentCalls = 0;
  let markStarted = () => {};
  let releaseAgent = () => {};
  let releaseOnCacheArrival = false;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const released = new Promise((resolve) => {
    releaseAgent = resolve;
  });
  const fixture = await createSourceEditorFixture({
    agentAccountIdentitySignature: "",
    // The second request prepares its session, helper and file before it
    // reaches the explanation cache, and only there joins the generation in
    // flight. The cache reads its clock as a request arrives and joins in that
    // same step, so the agent answers only once the second request is waiting
    // on it: released any earlier, the first generation could finish first and
    // the second, finding nothing in flight, would rightly generate again.
    explanationCacheNow() {
      if (releaseOnCacheArrival) {
        releaseOnCacheArrival = false;
        releaseAgent();
      }
      return Date.now();
    },
    terminals: {
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        agentCalls += 1;
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-coalesced",
          type: "thread"
        });
        markStarted();
        await released;
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("One shared generation."),
          threadId: "agent-thread-coalesced",
          turnId: "agent-turn-coalesced"
        };
      }
    }
  });
  const request = (suffix) => ({
    assistantMessageId: `msg_${suffix}_assistant`,
    endColumn: 20,
    endLine: 1,
    explanationId: `exp_${suffix}`,
    path: "src/app.js",
    scope: "selection",
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1,
    userMessageId: `msg_${suffix}_user`
  });
  const eventsA = [];
  const eventsB = [];
  try {
    const first = fixture.service.streamExplanation(request("coalesce_a"), {
      emit(event) {
        eventsA.push(event);
      },
      isClosed() {
        return false;
      }
    });
    await started;
    releaseOnCacheArrival = true;
    const second = fixture.service.streamExplanation(request("coalesce_b"), {
      emit(event) {
        eventsB.push(event);
      },
      isClosed() {
        return false;
      }
    });
    // A second request that ends before reaching the cache releases the agent
    // too, so the assertions below report it instead of the test hanging.
    await Promise.all([first, second.finally(releaseAgent)]);

    assert.equal(agentCalls, 1);
    const firstFinished = eventsA.find((event) => event.type === "source-explanation.finished");
    const secondFinished = eventsB.find((event) => event.type === "source-explanation.finished");
    assert.equal(firstFinished.explanation.engine, "agent-chat");
    assert.equal(secondFinished.explanation.engine, "agent-cache");
    assert.equal(secondFinished.cacheHit, true);
    assert.equal(secondFinished.coalesced, true);
    assert.equal(secondFinished.explanation.agentThreadId, "");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor explanation cache evicts its least-recently-used entry at the fixed bound", async () => {
  const cacheFileCount = 65;
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    extraFiles: Array.from({ length: cacheFileCount }, (_, index) => ({
      path: `src/cache-${index}.js`,
      text: `export const cachedValue${index} = ${index};\n`
    })),
    terminals: {
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        agentCalls += 1;
        const threadId = `agent-thread-cache-bound-${agentCalls}`;
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId,
          type: "thread"
        });
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation(`Bounded cache answer ${agentCalls}.`),
          threadId,
          turnId: `agent-turn-cache-bound-${agentCalls}`
        };
      }
    }
  });
  const explainFile = (index) => explainSource(fixture.service, {
    endColumn: 32,
    endLine: 1,
    path: `src/cache-${index}.js`,
    sessionId: "session-1",
    startColumn: 1,
    startLine: 1
  });
  const engineOf = async (index) => {
    const response = await explainFile(index);
    assert.equal(response.ok, true);
    return response.explanation.engine;
  };
  try {
    // The bound holds 64 answers: entries 0-63 fill it, and each is still cached.
    for (let index = 0; index < cacheFileCount - 1; index += 1) {
      assert.equal(await engineOf(index), "agent-chat");
    }
    assert.equal(await engineOf(0), "agent-cache", "a full cache still holds its oldest entry");
    // Reading entry 0 made entry 1 the least recently used, so the 65th answer evicts entry 1, not entry 0.
    assert.equal(await engineOf(cacheFileCount - 1), "agent-chat");
    assert.equal(agentCalls, cacheFileCount);
    assert.equal(await engineOf(0), "agent-cache", "a recently read entry outlives older ones");
    assert.equal(await engineOf(cacheFileCount - 1), "agent-cache");
    assert.equal(await engineOf(1), "agent-chat", "the least recently used entry was evicted");
    assert.equal(agentCalls, cacheFileCount + 1);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor preserves failed explanation details for recovery", async () => {
  const events = [];
  const fixture = await createSourceEditorFixture({
    terminals: {
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          type: "execution-profile"
        });
        await options.onEvent({
          threadId: "agent-thread-failed",
          type: "thread"
        });
        await options.onEvent({
          status: "failed",
          threadId: "agent-thread-failed",
          turnId: "agent-turn-failed",
          type: "turn"
        });
        return {
          code: "invalid_value",
          error: "Invalid value: 'max'. Use 'medium'.",
          executionProfile: resolvedSourceExplanationProfile(),
          ok: false,
          statusCode: 400,
          threadId: "agent-thread-failed",
          turnId: "agent-turn-failed"
        };
      }
    }
  });
  try {
    await fixture.service.streamExplanation({
      assistantMessageId: "msg_assistant_failed",
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_failed",
      path: "src/app.js",
      scope: "selection",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      userMessageId: "msg_user_failed"
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    const failed = events.find((event) => event.type === "source-explanation.failed");
    const terminalError = events.find((event) => event.type === "source-explanation.error");
    assert.equal(failed.error, "Invalid value: 'max'. Use 'medium'.");
    assert.equal(failed.explanation.error, "Invalid value: 'max'. Use 'medium'.");
    assert.equal(failed.explanation.status, "failed");
    assert.equal(failed.explanation.agentThreadId, "agent-thread-failed");
    assert.equal(failed.explanation.agentTurnId, "agent-turn-failed");
    assert.equal(failed.explanation.model, "gpt-5.6-luna");
    assert.deepEqual(failed.explanation.executionProfile, resolvedSourceExplanationProfile());
    assert.equal(failed.explanation.messages.at(-1).status, "failed");
    assert.equal(failed.explanation.messages.at(-1).text, "Invalid value: 'max'. Use 'medium'.");
    assert.equal(terminalError.error, "Invalid value: 'max'. Use 'medium'.");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor fails closed when the helper profile observation is missing", async () => {
  const events = [];
  const fixture = await createSourceEditorFixture({
    terminals: {
      async runEphemeralAgentChatTurn() {
        return {
          ok: true,
          text: structuredExplanation("Unverified explanation."),
          threadId: "agent-thread-unverified",
          turnId: "agent-turn-unverified"
        };
      }
    }
  });
  try {
    await fixture.service.streamExplanation({
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      scope: "selection",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    const failure = events.find((event) => event.type === "source-explanation.failed");
    assert.equal(failure.code, "vibe64_source_explanation_execution_profile_missing");
    assert.match(failure.error, /low-cost assistant required/u);
    assert.equal(events.some((event) => event.type === "source-explanation.finished"), false);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor fails closed before generation when helper profile resolution returns no profile", async () => {
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async resolveEphemeralAgentExecutionProfile() {
        return null;
      },
      async runEphemeralAgentChatTurn() {
        agentCalls += 1;
        return { ok: true };
      }
    }
  });
  try {
    const response = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });

    assert.equal(response.ok, false);
    assert.equal(response.code, "vibe64_source_explanation_execution_profile_missing");
    assert.match(response.error, /did not provide a verified execution profile/u);
    assert.equal(agentCalls, 0);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor blocks required explanations when the selected assistant account is unauthenticated", async () => {
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async resolveAssistantPurpose() {
        const error = new Error("Codex authentication is required.");
        error.code = "vibe64_codex_auth_required";
        error.statusCode = 401;
        throw error;
      },
      async runEphemeralAgentChatTurn() {
        agentCalls += 1;
        throw new Error("Unauthenticated source work must not start.");
      }
    }
  });
  try {
    const response = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      vibe64User: { username: "ada" }
    });

    assert.equal(response.ok, false);
    assert.equal(response.code, "vibe64_codex_auth_required");
    assert.equal(response.statusCode, 401);
    assert.match(response.error, /Codex authentication is required/u);
    assert.equal(agentCalls, 0);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor surfaces helper availability blockers without an interactive fallback", async (t) => {
  for (const outcome of [
    {
      code: "vibe64_agent_execution_profile_model_unavailable",
      error: "The provider helper model is unavailable. Retry after refreshing the model catalog.",
      name: "model-unavailable",
      statusCode: 503
    },
    {
      code: "vibe64_agent_rate_limited",
      error: "The selected assistant account is rate limited. Wait and retry this explanation.",
      name: "rate-limited",
      statusCode: 429
    }
  ]) {
    await t.test(outcome.name, async () => {
      let agentCalls = 0;
      const fixture = await createSourceEditorFixture({
        terminals: {
          async runEphemeralAgentChatTurn(_sessionId, input = {}) {
            agentCalls += 1;
            assert.deepEqual(input.executionProfile, resolvedSourceExplanationProfile());
            assert.equal(input.agentSettings, undefined);
            return {
              code: outcome.code,
              error: outcome.error,
              ok: false,
              statusCode: outcome.statusCode
            };
          }
        }
      });
      try {
        const response = await explainSource(fixture.service, {
          endColumn: 20,
          endLine: 1,
          path: "src/app.js",
          sessionId: "session-1",
          startColumn: 1,
          startLine: 1
        });

        assert.equal(response.ok, false);
        assert.equal(response.code, outcome.code);
        assert.equal(response.statusCode, outcome.statusCode);
        assert.equal(response.error, outcome.error);
        assert.equal(agentCalls, 1);
      } finally {
        await removeSourceEditorFixture(fixture);
      }
    });
  }
});

test("source editor never reuses an unverified explanation thread for follow-ups", async () => {
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation() { return { ok: false, error: "Retained for the follow-up check." }; },
      async runEphemeralAgentChatTurn() {
        agentCalls += 1;
        if (agentCalls > 1) throw new Error("Unverified thread reached the provider.");
        // The answer arrives without a verified Helper execution profile.
        return { ok: true, text: structuredExplanation("Unverified explanation."), threadId: "interactive-thread", turnId: "interactive-turn" };
      }
    }
  });
  try {
    const created = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_unverified_thread",
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(created.code, "vibe64_source_explanation_execution_profile_missing");
    const events = [];
    await fixture.service.streamExplanationFollowup({
      explanationId: "exp_unverified_thread",
      message: "Continue this thread.",
      sessionId: "session-1"
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    assert.equal(agentCalls, 1);
    const failure = events.find((event) => event.type === "source-explanation.error");
    assert.equal(failure.code, "vibe64_source_explanation_agent_thread_failed");
    assert.match(failure.error, /Regenerate this explanation/u);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor asks for regeneration when a helper follow-up thread is unavailable", async () => {
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async runEphemeralAgentChatTurn() {
        agentCalls += 1;
        if (agentCalls > 1) {
          return {
            code: "vibe64_agent_execution_profile_policy_unenforceable",
            error: "The recorded helper thread is no longer available.",
            ok: false,
            statusCode: 409
          };
        }
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("Verified explanation."),
          threadId: "helper-thread",
          turnId: "helper-turn"
        };
      }
    }
  });
  try {
    const initialEvents = [];
    await fixture.service.streamExplanation({
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      scope: "selection",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    }, {
      emit(event) {
        initialEvents.push(event);
      },
      isClosed() {
        return false;
      }
    });
    const explanation = initialEvents.find((event) => event.type === "source-explanation.finished").explanation;
    const followupEvents = [];
    await fixture.service.streamExplanationFollowup({
      explanationId: explanation.id,
      message: "Continue.",
      sessionId: "session-1"
    }, {
      emit(event) {
        followupEvents.push(event);
      },
      isClosed() {
        return false;
      }
    });

    const failure = followupEvents.find((event) => event.type === "source-explanation.failed");
    assert.match(failure.error, /Regenerate this explanation/u);
    assert.equal(failure.code, "vibe64_agent_execution_profile_policy_unenforceable");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor retires a helper thread after an invalid follow-up", async () => {
  const deletedThreads = [];
  let agentCalls = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(sessionId, input = {}) {
        deletedThreads.push({
          executionProfile: input.executionProfile,
          threadId: input.conversationId
        });
        return {
          ok: true,
          status: "deleted",
          threadId: input.conversationId
        };
      },
      async runEphemeralAgentChatTurn() {
        agentCalls += 1;
        return agentCalls === 1
          ? {
              executionProfile: resolvedSourceExplanationProfile(),
              ok: true,
              text: structuredExplanation("Verified explanation."),
              threadId: "helper-followup-invalid",
              turnId: "helper-turn-initial"
            }
          : {
              executionProfile: resolvedSourceExplanationProfile(),
              ok: true,
              text: "not-json",
              threadId: "helper-followup-invalid",
              turnId: "helper-turn-invalid"
            };
      }
    }
  });
  try {
    const created = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(created.ok, true);

    const invalidFollowup = await followUpSource(fixture.service, {
      explanationId: created.explanation.id,
      message: "What happens next?",
      sessionId: "session-1"
    });
    assert.equal(invalidFollowup.ok, false);
    assert.equal(invalidFollowup.code, "vibe64_source_explanation_agent_invalid");
    assert.deepEqual(deletedThreads, [{
      executionProfile: resolvedSourceExplanationProfile(),
      threadId: "helper-followup-invalid"
    }]);

    const blockedFollowup = await followUpSource(fixture.service, {
      explanationId: created.explanation.id,
      message: "Try the same conversation again.",
      sessionId: "session-1"
    });
    assert.equal(blockedFollowup.ok, false);
    assert.equal(blockedFollowup.code, "vibe64_source_explanation_agent_thread_failed");
    assert.match(blockedFollowup.error, /will not reuse that conversation/u);
    assert.equal(agentCalls, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor preserves retryable ownership when a failed follow-up cannot retire its thread", async () => {
  let agentCalls = 0;
  let cleanupAttempts = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(_sessionId, input = {}) {
        cleanupAttempts += 1;
        return cleanupAttempts === 1
          ? undefined
          : {
              ok: true,
              status: "deleted",
              threadId: input.conversationId
            };
      },
      async runEphemeralAgentChatTurn(_sessionId, _input, options = {}) {
        agentCalls += 1;
        if (agentCalls === 1) {
          return {
            executionProfile: resolvedSourceExplanationProfile(),
            ok: true,
            text: structuredExplanation("Verified explanation."),
            threadId: "helper-followup-retry",
            turnId: "helper-turn-initial"
          };
        }
        await options.onEvent({
          executionProfile: resolvedSourceExplanationProfile(),
          threadId: "helper-followup-retry",
          turnId: "helper-turn-failed",
          type: "turn"
        });
        throw new Error("The follow-up transport failed.");
      }
    }
  });
  try {
    const created = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(created.ok, true);

    const failedFollowup = await followUpSource(fixture.service, {
      explanationId: created.explanation.id,
      message: "Trigger the failed turn.",
      sessionId: "session-1"
    });
    assert.equal(failedFollowup.ok, false);
    const ledger = JSON.parse(await readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"));
    assert.deepEqual(ledger.records.map((record) => [record.id, record.agentThreadId]), [[created.explanation.id, "helper-followup-retry"]]);

    const blockedFollowup = await followUpSource(fixture.service, {
      explanationId: created.explanation.id,
      message: "Do not reuse it.",
      sessionId: "session-1"
    });
    assert.equal(blockedFollowup.ok, false);
    assert.equal(blockedFollowup.code, "vibe64_source_explanation_agent_thread_failed");
    assert.equal(agentCalls, 2);

    const cleanup = await fixture.service.deleteExplanation({
      explanationId: created.explanation.id,
      sessionId: "session-1"
    });
    assert.equal(cleanup.ok, true);
    assert.equal(cleanup.deleted, true);
    assert.equal(cleanupAttempts, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor cleans abandoned explanation chats from its disk cleanup ledger", async () => {
  const deletedThreads = [];
  let streamCount = 0;
  const fixture = await createSourceEditorFixture({
    terminals: {
      async deleteEphemeralAgentConversation(sessionId, input = {}) {
        deletedThreads.push({
          threadId: input.conversationId
        });
        return {
          ok: true,
          status: "deleted",
          threadId: input.conversationId
        };
      },
      async runEphemeralAgentChatTurn() {
        streamCount += 1;
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation(`Explanation ${streamCount}.`),
          threadId: `agent-thread-${streamCount}`,
          turnId: `agent-turn-${streamCount}`
        };
      }
    }
  });
  try {
    for (const explanationId of ["exp_abandoned", "exp_active"]) {
      await fixture.service.streamExplanation({
        assistantMessageId: `${explanationId}_assistant`,
        endColumn: 20,
        endLine: 1,
        explanationId,
        force: true,
        originId: "tab:source-editor",
        path: "src/app.js",
        scope: "selection",
        sessionId: "session-1",
        startColumn: 1,
        startLine: 1,
        userMessageId: `${explanationId}_user`
      }, {
        emit() {},
        isClosed() {
          return false;
        }
      });
    }

    const ledgerPath = path.join(
      fixture.sourceEditorTempRoot,
      "source-editor-explanation-cleanup.json"
    );
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(ledger.records.map((record) => record.id), [
      "exp_abandoned",
      "exp_active"
    ]);
    for (const record of ledger.records) {
      assert.deepEqual(Object.keys(record).sort(), [
        "agentThreadId",
        "agentTurnId",
        "createdAt",
        "helper",
        "id",
        "originId",
        "sessionId",
        "sourcePath",
        "status",
        "updatedAt"
      ]);
      assert.equal(record.originId, "tab:source-editor");
      assert.equal(record.sourcePath, "src/app.js");
      assert.equal("body" in record, false);
      assert.equal("messages" in record, false);
      assert.equal("followups" in record, false);
      assert.equal("summary" in record, false);
      assert.equal("title" in record, false);
    }

    const cleanupResponse = await fixture.service.cleanupExplanations({
      activeExplanationIds: ["exp_active"],
      originId: "tab:source-editor",
      sessionId: "session-1"
    });
    assert.equal(cleanupResponse.ok, true);
    assert.deepEqual(cleanupResponse.cleaned.map((record) => record.id), ["exp_abandoned"]);
    assert.deepEqual(deletedThreads, [{
      threadId: "agent-thread-1"
    }]);

    const updatedLedger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(updatedLedger.records.map((record) => record.id), ["exp_active"]);

    updatedLedger.records[0].updatedAt = "2000-01-01T00:00:00.000Z";
    await writeFile(ledgerPath, `${JSON.stringify(updatedLedger, null, 2)}\n`);

    const staleCleanupResponse = await fixture.service.cleanupExplanations({
      activeExplanationIds: [],
      originId: "tab:other",
      sessionId: "session-1"
    });
    assert.equal(staleCleanupResponse.ok, true);
    assert.deepEqual(staleCleanupResponse.cleaned.map((record) => record.id), ["exp_active"]);
    assert.deepEqual(deletedThreads, [
      {
        threadId: "agent-thread-1"
      },
      {
        threadId: "agent-thread-2"
      }
    ]);
    await assert.rejects(
      readFile(ledgerPath, "utf8"),
      { code: "ENOENT" }
    );
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor stop is not overwritten by late streaming output", async () => {
  const events = [];
  const interruptedTurns = [];
  let releaseAgentTurn = () => {};
  let markTurnReady = () => {};
  const turnReady = new Promise((resolve) => {
    markTurnReady = resolve;
  });
  const releaseTurn = new Promise((resolve) => {
    releaseAgentTurn = resolve;
  });
  const fixture = await createSourceEditorFixture({
    terminals: {
      async stopEphemeralAgentConversation(sessionId, input = {}) {
        interruptedTurns.push({
          executionProfile: input.executionProfile,
          threadId: input.conversationId,
          turnId: input.runId
        });
        releaseAgentTurn();
        return {
          ok: true,
          status: "interrupted"
        };
      },
      async runEphemeralAgentChatTurn(_sessionId, input = {}, options = {}) {
        assert.equal(input.promptLabel, "Source code explanation");
        await options.onEvent({
          threadId: "agent-thread-stop",
          type: "thread"
        });
        await options.onEvent({
          status: "inProgress",
          threadId: "agent-thread-stop",
          turnId: "agent-turn-stop",
          type: "turn"
        });
        markTurnReady();
        await releaseTurn;
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("Late answer should not revive the stopped explanation."),
          threadId: "agent-thread-stop",
          turnId: "agent-turn-stop"
        };
      }
    }
  });
  try {
    const streamPromise = fixture.service.streamExplanation({
      assistantMessageId: "msg_assistant",
      endColumn: 20,
      endLine: 1,
      explanationId: "exp_stop",
      path: "src/app.js",
      scope: "selection",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1,
      userMessageId: "msg_user"
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });

    await turnReady;
    const stopResponse = await fixture.service.stopExplanation({
      explanationId: "exp_stop",
      sessionId: "session-1"
    });
    assert.equal(stopResponse.ok, true);
    assert.equal(stopResponse.explanation.status, "stopped");
    assert.deepEqual(interruptedTurns, [{
      executionProfile: resolvedSourceExplanationProfile(),
      threadId: "agent-thread-stop",
      turnId: "agent-turn-stop"
    }]);

    releaseAgentTurn();
    await streamPromise;
    const finished = events.filter((event) => event.type === "source-explanation.finished").at(-1);
    assert.equal(finished.explanation.status, "stopped");
    assert.deepEqual(finished.explanation.executionProfile, resolvedSourceExplanationProfile());
    assert.equal(finished.explanation.messages.at(-1).status, "stopped");
    assert.notEqual(finished.explanation.body, "Late answer should not revive the stopped explanation.");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

for (const stopBoundary of [
  "a newer same-ID follow-up",
  "a follow-up before its new provider turn",
  "a removed explanation",
  "the latest answer of the original turn"
]) {
  test(`source editor late stop acknowledgement preserves ${stopBoundary}`, async () => {
    const firstReady = Promise.withResolvers();
    const firstFinished = Promise.withResolvers();
    const secondReady = Promise.withResolvers();
    const secondFinished = Promise.withResolvers();
    const interruptReady = Promise.withResolvers();
    const interruptFinished = Promise.withResolvers();
    const interruptedTurns = [];
    const deletedThreads = [];
    const operations = [];
    let turnCount = 0;
    let store;
    const fixture = await createSourceEditorFixture({
      writeExclusive(...args) {
        return store.runSessionExclusive(...args);
      },
      terminals: {
        async deleteEphemeralAgentConversation(sessionId, input) {
          deletedThreads.push({ threadId: input.conversationId });
          return { ok: true };
        },
        async stopEphemeralAgentConversation(sessionId, input) {
          interruptedTurns.push({ ...input });
          interruptReady.resolve();
          await interruptFinished.promise;
          return { ok: true, status: "interrupted" };
        },
        async runEphemeralAgentChatTurn(_sessionId, input, options) {
          const turn = ["initial", "a", "b"][turnCount++];
          assert.ok(turn, "only the initial explanation and two follow-ups are generated");
          const threadId = "agent-thread-late-stop";
          const turnId = `agent-turn-${turn}`;
          await options.onEvent({ threadId, type: "thread" });
          if (turn === "b" && stopBoundary === "a follow-up before its new provider turn") {
            secondReady.resolve();
            await secondFinished.promise;
          }
          await options.onEvent({ status: "inProgress", threadId, turnId, type: "turn" });
          if (turn === "a") {
            assert.match(input.prompt, /Question A/u);
            firstReady.resolve();
            await firstFinished.promise;
          } else if (turn === "b") {
            assert.match(input.prompt, /Question B/u);
            secondReady.resolve();
            await secondFinished.promise;
          }
          return {
            executionProfile: resolvedSourceExplanationProfile(),
            ok: true,
            text: structuredExplanation(`Answer ${turn}.`),
            threadId,
            turnId
          };
        }
      }
    });
    try {
      store = createVibe64SessionStore({
        projectContextRoot: fixture.sourceRoot,
        projectRuntimeRoot: path.join(fixture.root, "session-runtime")
      });
      await store.createSession({ sessionId: "session-1" });
      await fixture.service.streamExplanation({
        assistantMessageId: "msg_initial_assistant",
        endColumn: 20,
        endLine: 1,
        explanationId: "exp_late_stop",
        path: "src/app.js",
        scope: "selection",
        sessionId: "session-1",
        startColumn: 1,
        startLine: 1,
        userMessageId: "msg_initial_user"
      }, unreadStream);

      const first = fixture.service.streamExplanationFollowup({
        assistantMessageId: "msg_a_assistant",
        explanationId: "exp_late_stop",
        message: "Question A",
        sessionId: "session-1",
        userMessageId: "msg_a_user"
      }, unreadStream);
      operations.push(first);
      await firstReady.promise;
      firstFinished.resolve();
      await first;
      const stopping = fixture.service.stopExplanation({
        explanationId: "exp_late_stop",
        sessionId: "session-1"
      });
      operations.push(stopping);
      await interruptReady.promise;
      assert.deepEqual(interruptedTurns, [{
        executionProfile: resolvedSourceExplanationProfile(),
        conversationId: "agent-thread-late-stop",
        runId: "agent-turn-a",
        cleanupExecutionId: ""
      }]);
      firstFinished.resolve();
      await first;

      if (stopBoundary === "a removed explanation") {
        const deleted = await fixture.service.deleteExplanation({
          explanationId: "exp_late_stop",
          sessionId: "session-1"
        });
        assert.equal(deleted.ok, true);
        assert.equal(deleted.deleted, true);
        interruptFinished.resolve();
        const stopped = await stopping;
        assert.equal(stopped.ok, false);
        assert.equal(stopped.code, "vibe64_source_explanation_not_found");
        const repeatedDelete = await fixture.service.deleteExplanation({
          explanationId: "exp_late_stop",
          sessionId: "session-1"
        });
        assert.equal(repeatedDelete.deleted, false);
        assert.deepEqual(deletedThreads, [{
          threadId: "agent-thread-late-stop"
        }]);
        await assert.rejects(readFile(
          path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json")
        ), { code: "ENOENT" });
        return;
      }

      if (stopBoundary === "the latest answer of the original turn") {
        interruptFinished.resolve();
        const stopped = await stopping;
        assert.equal(stopped.ok, true);
        assert.equal(stopped.explanation.status, "stopped");
        assert.equal(stopped.explanation.agentTurnId, "agent-turn-a");
        // A follow-up's answer joins the chat; the explanation itself stays the initial one.
        assert.equal(stopped.explanation.body, "Answer initial.");
        assert.equal(stopped.explanation.messages.at(-1).id, "msg_a_assistant");
        assert.equal(stopped.explanation.messages.at(-1).text, "Answer a.");
        return;
      }

      const secondEvents = [];
      const second = fixture.service.streamExplanationFollowup({
        assistantMessageId: "msg_b_assistant",
        explanationId: "exp_late_stop",
        message: "Question B",
        sessionId: "session-1",
        userMessageId: "msg_b_user"
      }, { emit: (event) => secondEvents.push(event), isClosed: () => false });
      operations.push(second);
      await secondReady.promise;
      interruptFinished.resolve();
      assert.equal((await stopping).ok, true);
      secondFinished.resolve();
      await second;

      const finished = secondEvents.findLast((event) => event.type === "source-explanation.finished");
      assert.equal(finished.explanation.agentTurnId, "agent-turn-b");
      assert.equal(finished.explanation.status, "ready");
      assert.equal(finished.explanation.body, "Answer initial.");
      assert.equal(finished.explanation.messages.find((message) => message.id === "msg_b_user")?.text, "Question B");
      assert.equal(finished.explanation.messages.at(-1).id, "msg_b_assistant");
      assert.equal(finished.explanation.messages.at(-1).text, "Answer b.");
      assert.deepEqual(finished.explanation.followups.map((message) => message.text), [
        "Question A", "Answer a.", "Question B", "Answer b."
      ]);
    } finally {
      firstFinished.resolve();
      secondFinished.resolve();
      interruptFinished.resolve();
      await Promise.allSettled(operations);
      await removeSourceEditorFixture(fixture);
    }
  });
}

test("source editor allows whole-file explanations for files larger than selected-range limits", async () => {
  const fixture = await createSourceEditorFixture({
    terminals: {
      async runEphemeralAgentChatTurn(_sessionId, input = {}) {
        assert.match(input.prompt, /Target: whole file/u);
        assert.match(input.prompt, /bounded excerpt may omit content/u);
        assert.doesNotMatch(input.prompt, /Inspect the repository file path/u);
        assert.ok(input.prompt.length < 75_000);
        return {
          executionProfile: resolvedSourceExplanationProfile(),
          ok: true,
          text: structuredExplanation("Whole file explained."),
          threadId: "agent-thread-large-file",
          turnId: "agent-turn-large-file"
        };
      }
    }
  });
  try {
    await writeFile(
      path.join(fixture.sourceRoot, "src", "app.js"),
      Array.from({ length: 260 }, (_, index) => `${index}: ${"x".repeat(500)}`).join("\n")
    );
    const events = [];
    await fixture.service.streamExplanation({
      endColumn: 8,
      endLine: 260,
      path: "src/app.js",
      scope: "file",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    }, {
      emit(event) {
        events.push(event);
      },
      isClosed() {
        return false;
      }
    });
    const finished = events.find((event) => event.type === "source-explanation.finished");
    assert.equal(finished.explanation.sourceRange.scope, "file");
    assert.equal(finished.explanation.body, "Whole file explained.");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor keeps temporary explanation chat retryable when agent cleanup fails", async () => {
  let cleanupAttempts = 0;
  const fixture = await createSourceEditorFixture({
    explanationFollowupGenerator(input) {
      return `Still available for ${input.prompt.split("User follow-up:\n").at(-1)}.`;
    },
    explanationGenerator(input) {
      return {
        agentThreadId: "thread-cleanup-retry",
        body: `Generated explanation for:\n${promptCode(input.prompt)}`
      };
    },
    terminals: {
      async deleteEphemeralAgentConversation(_sessionId, input = {}) {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) {
          return {
            code: "unit_cleanup_failed",
            error: "Unit cleanup failed.",
            ok: false,
            statusCode: 502,
            threadId: input.conversationId
          };
        }
        return {
          ok: true,
          status: "deleted",
          threadId: input.conversationId
        };
      }
    }
  });
  try {
    const createResponse = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(createResponse.ok, true);
    assert.match(createResponse.explanation.body, /Generated explanation for:\nconsole\.log\('one'\);/u);

    const failedDeleteResponse = await fixture.service.deleteExplanation({
      explanationId: createResponse.explanation.id,
      sessionId: "session-1"
    });
    assert.equal(failedDeleteResponse.ok, false);
    assert.equal(failedDeleteResponse.code, "unit_cleanup_failed");

    const followupResponse = await followUpSource(fixture.service, {
      explanationId: createResponse.explanation.id,
      message: "cleanup retry",
      sessionId: "session-1"
    });
    assert.equal(followupResponse.ok, true);
    assert.match(followupResponse.explanation.messages.at(-1).text, /Still available for cleanup retry\./u);
    assert.equal(followupResponse.explanation.body, createResponse.explanation.body);

    const retryDeleteResponse = await fixture.service.deleteExplanation({
      explanationId: createResponse.explanation.id,
      sessionId: "session-1"
    });
    assert.equal(retryDeleteResponse.ok, true);
    assert.equal(retryDeleteResponse.deleted, true);
    assert.equal(cleanupAttempts, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor keeps temporary explanation chat retryable when cleanup is not explicitly confirmed", async () => {
  let cleanupAttempts = 0;
  const fixture = await createSourceEditorFixture({
    explanationGenerator(input) {
      return {
        agentThreadId: "thread-cleanup-unconfirmed",
        body: `Generated explanation for:\n${promptCode(input.prompt)}`
      };
    },
    terminals: {
      async deleteEphemeralAgentConversation(_sessionId, input = {}) {
        cleanupAttempts += 1;
        return cleanupAttempts === 1
          ? undefined
          : {
              ok: true,
              status: "deleted",
              threadId: input.conversationId
            };
      }
    }
  });
  try {
    const createResponse = await explainSource(fixture.service, {
      endColumn: 20,
      endLine: 1,
      path: "src/app.js",
      sessionId: "session-1",
      startColumn: 1,
      startLine: 1
    });
    assert.equal(createResponse.ok, true);
    assert.match(createResponse.explanation.body, /Generated explanation for:\nconsole\.log\('one'\);/u);

    const failedDeleteResponse = await fixture.service.deleteExplanation({
      explanationId: createResponse.explanation.id,
      sessionId: "session-1"
    });
    assert.equal(failedDeleteResponse.ok, false);
    assert.equal(
      failedDeleteResponse.code,
      "vibe64_source_explanation_agent_cleanup_unconfirmed"
    );

    const retryDeleteResponse = await fixture.service.deleteExplanation({
      explanationId: createResponse.explanation.id,
      sessionId: "session-1"
    });
    assert.equal(retryDeleteResponse.ok, true);
    assert.equal(retryDeleteResponse.deleted, true);
    assert.equal(cleanupAttempts, 2);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor file matcher uses ripgrep with the neutral policy", async (t) => {
  if (!RIPGREP_AVAILABLE) {
    t.skip(RIPGREP_SKIP_REASON);
    return;
  }

  const fixture = await createSourceEditorFixture();
  try {
    const response = await fixture.service.listFiles({
      query: "search-target",
      sessionId: "session-1"
    });
    assert.equal(response.ok, true);
    assert.equal(response.truncated, false);
    assert.deepEqual(response.files.map((file) => file.path), [
      "src/search-target-with-a-long-file-name.js"
    ]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor filename index discovers editor creates and explicit tree refreshes", async (t) => {
  if (!RIPGREP_AVAILABLE) return t.skip(RIPGREP_SKIP_REASON);
  const fixture = await createSourceEditorFixture({
    extraFiles: [{ path: ".gitignore", text: "dist/\n" }]
  });
  t.after(async () => {
    await removeSourceEditorFixture(fixture);
  });
  const search = () => fixture.service.listFiles({ query: "indexed-check", sessionId: "session-1" });
  assert.deepEqual((await search()).files, []);
  const created = await fixture.service.createFile({ path: "dist/indexed-check.txt", sessionId: "session-1" });
  assert.equal(created.ok, true);
  assert.deepEqual((await search()).files.map((file) => file.path), ["dist/indexed-check.txt"]);

  await rm(path.join(fixture.sourceRoot, "dist/indexed-check.txt"));
  await writeFile(path.join(fixture.sourceRoot, "src/indexed-check.txt"), "External edit\n");
  await fixture.service.readTree({ sessionId: "session-1" });
  assert.deepEqual((await search()).files.map((file) => file.path), ["src/indexed-check.txt"]);
});

test("source editor file matcher ranks ordered path tokens first", async (t) => {
  if (!RIPGREP_AVAILABLE) {
    t.skip(RIPGREP_SKIP_REASON);
    return;
  }

  const fixture = await createSourceEditorFixture();
  try {
    const response = await fixture.service.listFiles({
      query: "pages index",
      sessionId: "session-1"
    });
    assert.equal(response.ok, true);
    assert.equal(response.truncated, false);
    assert.deepEqual(response.files.map((file) => file.path).slice(0, 2), [
      "src/pages-index.jsx",
      "src/pages/admin/index.jsx"
    ]);
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor file matcher finds basename plus unordered path tokens", async (t) => {
  if (!RIPGREP_AVAILABLE) {
    t.skip(RIPGREP_SKIP_REASON);
    return;
  }

  const fixture = await createSourceEditorFixture({
    extraFiles: [
      {
        path: "packages/allowed-login-email-policy/src/server/service.js",
        text: "export function allowedLoginEmailPolicy() {}\n"
      }
    ]
  });
  try {
    const allowResponse = await fixture.service.listFiles({
      query: "service allow",
      sessionId: "session-1"
    });
    const loginResponse = await fixture.service.listFiles({
      query: "service login",
      sessionId: "session-1"
    });

    assert.equal(allowResponse.ok, true);
    assert.equal(loginResponse.ok, true);
    assert.equal(allowResponse.files[0]?.path, "packages/allowed-login-email-policy/src/server/service.js");
    assert.equal(loginResponse.files[0]?.path, "packages/allowed-login-email-policy/src/server/service.js");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor content index includes ignored files and excludes VCS internals and the source contract", async () => {

  const fixture = await createSourceEditorFixture({
    extraFiles: [{
      path: ".git/hidden.txt",
      text: "source editor VCS needle\n"
    }, {
      path: ".vibe64/preview-identity",
      text: "source editor contract needle\n"
    }]
  });
  let reopened = null;
  try {
    const building = await fixture.service.search({ query: "source editor", sessionId: "session-1" });
    assert.equal(building.ok, true);
    assert.equal(building.index.state, "building");
    // Closing the service waits for the refresh that search started, and a service opened next searches the index
    // it wrote.
    await fixture.service.close();
    reopened = fixture.restartService();
    const response = await reopened.search({ query: "source editor", sessionId: "session-1" });
    assert.equal(response.ok, true);
    assert.equal(response.index.state, "ready", response.index.error);
    assert.equal(response.ok, true);
    assert.equal(response.truncated, false);
    assert.deepEqual(response.results.map((result) => result.path), [
      "dist/bundle.js",
      "node_modules/pkg/index.js",
      "src/search-target-with-a-long-file-name.js"
    ]);
    const sourceResult = response.results.find((result) => (
      result.path === "src/search-target-with-a-long-file-name.js"
    ));
    assert.equal(sourceResult?.line, 1);
    assert.match(sourceResult?.preview || "", /visible needle/u);
  } finally {
    await (reopened || fixture.service).close();
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor reports unavailable when its source root is missing or not a directory", async () => {
  const fixture = await createSourceEditorFixture();
  try {
    await rename(fixture.sourceRoot, path.join(fixture.root, "original-source"));
    const missing = await fixture.service.readTree({ sessionId: "session-1" });
    assert.equal(missing.ok, false);
    assert.equal(missing.statusCode, 409);
    assert.equal(missing.errors[0].code, "vibe64_source_editor_source_unavailable");

    await writeFile(fixture.sourceRoot, "This is not a source directory.\n");
    const notDirectory = await fixture.service.listFiles({ sessionId: "session-1" });
    assert.equal(notDirectory.ok, false);
    assert.equal(notDirectory.statusCode, 409);
    assert.equal(notDirectory.errors[0].code, "vibe64_source_editor_source_unavailable");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor rejects a symbolic link as the session source root", async (t) => {
  const fixture = await createSourceEditorFixture();
  const outsideRoot = path.join(fixture.root, "outside");
  try {
    await mkdir(outsideRoot);
    await writeFile(path.join(outsideRoot, "outside-file.js"), "export const outsideNeedle = true;\n");
    await rename(fixture.sourceRoot, path.join(fixture.root, "original-source"));
    await symlink(outsideRoot, fixture.sourceRoot, "dir");

    await t.test("does not list files through a linked source root", async () => {
      const result = await fixture.service.listFiles({
        query: "outside-file",
        sessionId: "session-1"
      });
      assert.equal(result.ok, false);
      assert.equal(result.errors[0].code, "vibe64_source_editor_symlink");
      assert.equal(result.files, undefined);
    });

    await t.test("does not search files through a linked source root", async () => {
      const result = await fixture.service.search({
        query: "outsideNeedle",
        sessionId: "session-1"
      });
      assert.equal(result.ok, false);
      assert.equal(result.errors[0].code, "vibe64_source_editor_symlink");
      assert.equal(result.results, undefined);
    });
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor rejects symbolic links in ancestor directories", async (t) => {
  let observedFiles = 0;
  const fixture = await createSourceEditorFixture({
    sourceFileObserver: {
      close() {},
      subscribe() {
        observedFiles += 1;
        throw new Error("A linked source path must not reach file observation.");
      }
    }
  });
  const outsideRoot = path.join(fixture.root, "outside");
  const originalText = "export const linked = 'original';\n";
  try {
    for (const target of [
      { name: "outside", root: outsideRoot },
      { name: "inside", root: path.join(fixture.sourceRoot, "ordinary") }
    ]) {
      await mkdir(path.join(target.root, "nested"), { recursive: true });
      const targetFile = path.join(target.root, "nested", "linked.js");
      await writeFile(targetFile, originalText);
      const linkPath = `linked-${target.name}`;
      await symlink(target.root, path.join(fixture.sourceRoot, linkPath), "dir");
      const linkedFile = `${linkPath}/nested/linked.js`;
      const input = { path: linkedFile, sessionId: "session-1" };

      await t.test(`rejects reading through a link to ${target.name} source`, async () => {
        const result = await fixture.service.readFile(input);
        assert.equal(result.ok, false);
        assert.equal(result.errors[0].code, "vibe64_source_editor_symlink");
      });

      await t.test(`rejects browsing beneath a link to ${target.name} source`, async () => {
        const result = await fixture.service.readTree({
          ...input,
          path: `${linkPath}/nested`
        });
        assert.equal(result.ok, false);
        assert.equal(result.errors[0].code, "vibe64_source_editor_symlink");
      });

      await t.test(`does not resolve a file through a link to ${target.name} source`, async () => {
        const result = await fixture.service.resolvePath({
          fromPath: "src/app.js",
          sessionId: "session-1",
          target: `../${linkedFile}`
        });
        assert.equal(result.ok, true);
        assert.equal(result.resolved, false);
      });

      await t.test(`does not save through a link to ${target.name} source`, async () => {
        const result = await fixture.service.saveFile({
          ...input,
          baseHash: crypto.createHash("sha256").update(originalText).digest("hex"),
          text: "export const linked = 'overwritten';\n"
        });
        assert.deepEqual({
          code: result.errors?.[0]?.code,
          ok: result.ok,
          text: await readFile(targetFile, "utf8")
        }, {
          code: "vibe64_source_editor_symlink",
          ok: false,
          text: originalText
        });
      });

      await t.test(`does not create files through a link to ${target.name} source`, async () => {
        const result = await fixture.service.createFile({
          ...input,
          path: `${linkPath}/nested/created.js`
        });
        assert.equal(result.ok, false);
        assert.equal(result.errors[0].code, "vibe64_source_editor_symlink_write");
        await assert.rejects(readFile(path.join(target.root, "nested", "created.js")), { code: "ENOENT" });
      });

      await t.test(`does not observe files through a link to ${target.name} source`, async () => {
        await assert.rejects(fixture.service.streamFileChanges(input, {
          emit() {},
          isClosed: () => false,
          onClose() {}
        }), { code: "vibe64_source_editor_symlink" });
        assert.equal(observedFiles, 0);
      });
    }
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source editor rejects path traversal outside the session source", async () => {
  const fixture = await createSourceEditorFixture();
  try {
    const response = await fixture.service.readFile({
      path: "../outside.js",
      sessionId: "session-1"
    });
    assert.equal(response.ok, false);
    assert.equal(response.errors[0].code, "vibe64_invalid_source_editor_path");
  } finally {
    await removeSourceEditorFixture(fixture);
  }
});

test("source explanations use a member's shared Helper without the personal working conversation", async (t) => {
  const member = { role: "member", username: "ada" };
  const selection = { ...sourceRoutingDecision("opencode").effectiveSelection,
    modelProviderId: "deepseek", modelId: "deepseek-chat" };
  const profile = { ...resolvedSourceExplanationProfile(), providerId: "opencode", model: "deepseek-chat" };
  const nativeScopes = [];
  const deleted = [];
  const fixture = await createSourceEditorFixture({
    terminals: {
      requireAssistantAccess() { throw new Error("The working conversation must not authorize this helper."); },
      resolveAssistantPurpose(input, options) {
        assert.equal(input.purpose, "source_explanation");
        assert.deepEqual(options.vibe64User, member);
        assert.equal(JSON.parse(options.session.metadata.assistant_selection).modelId, "gpt-6-astra");
        return { available: true, effectiveSelection: selection, connectionIdentity: "workspace-deepseek" };
      },
      resolveEphemeralAgentExecutionProfile(_scope, input, options) {
        assert.equal(input.workloadId, "source_explanation");
        assert.deepEqual(options.assistantSelection, selection);
        assert.equal(options.expectedConnectionIdentity, "workspace-deepseek");
        return profile;
      },
      async runEphemeralAgentChatTurn(scope, input, options) {
        nativeScopes.push(scope.id);
        assert.equal(input.executionProfile, profile, "the manager's profile provenance survives until execution");
        assert.deepEqual(options.assistantSelection, selection);
        assert.deepEqual(options.vibe64User, member);
        await options.onEvent({ type: "thread", threadId: "member-explanation" });
        await options.onEvent({ type: "turn", turnId: `turn-${nativeScopes.length}` });
        return { ok: true, text: structuredExplanation("Only bounded source context."), executionProfile: profile,
          threadId: "member-explanation", turnId: `turn-${nativeScopes.length}` };
      },
      async deleteEphemeralAgentConversation(scope, input, options) {
        deleted.push({ scope: scope.id, conversation: input.conversationId });
        assert.deepEqual(options.assistantSelection, selection);
        return { ok: true };
      }
    }
  });
  t.after(async () => { await removeSourceEditorFixture(fixture); });
  const input = { sessionId: "session-1", explanationId: "exp_member_shared", path: "src/app.js", scope: "file", vibe64User: member };
  const initial = await explainSource(fixture.service, input);
  assert.equal(initial.ok, true, JSON.stringify(initial));
  const followup = await followUpSource(fixture.service, { ...input, message: "Why does it log?" });
  assert.equal(followup.ok, true, JSON.stringify(followup));
  assert.equal(followup.explanation.model, "deepseek-chat");
  assert.equal(nativeScopes.length, 2);
  assert.equal(nativeScopes[0], nativeScopes[1]);
  assert.doesNotMatch(JSON.stringify(followup), /workspace-deepseek|assistant-helpers|actorIdentity|runtimeRoot/);
  const ledgerPath = path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json");
  const ledgerText = await readFile(ledgerPath, "utf8");
  assert.doesNotMatch(ledgerText, /Why does it log|Only bounded source context|console\.log/);
  const record = JSON.parse(ledgerText).records[0];
  assert.equal(record.helper.selection.modelId, "deepseek-chat");
  assert.equal((await fixture.service.deleteExplanation(input)).ok, true);
  assert.deepEqual(deleted, [{ scope: nativeScopes[0], conversation: "member-explanation" }]);
  await assert.rejects(lstat(path.dirname(record.helper.scope.runtimeRoot)), { code: "ENOENT" });
  await assert.rejects(readFile(ledgerPath), { code: "ENOENT" });
});

for (const changed of ["connection", "model", "actor"]) {
  test(`source follow-ups cannot reuse a native conversation after its ${changed} changes`, async (t) => {
    let connectionIdentity = "connection-a";
    let model = "gpt-5.6-luna";
    let actor = { role: "member", username: "ada" };
    let runs = 0;
    const deleted = [];
    const fixture = await createSourceEditorFixture({ terminals: {
      resolveAssistantPurpose() {
        const decision = sourceRoutingDecision("codex", connectionIdentity);
        return { ...decision, effectiveSelection: { ...decision.effectiveSelection, modelId: model } };
      },
      resolveEphemeralAgentExecutionProfile() { return { ...resolvedSourceExplanationProfile(), model }; },
      async runEphemeralAgentChatTurn(scope, _input, options) {
        runs += 1;
        await options.onEvent({ type: "thread", threadId: `thread-${runs}` });
        return { ok: true, text: structuredExplanation("Explanation."), threadId: `thread-${runs}`,
          executionProfile: { ...resolvedSourceExplanationProfile(), model } };
      },
      async deleteEphemeralAgentConversation(scope, input) {
        deleted.push({ scope: scope.id, thread: input.conversationId });
        return { ok: true };
      }
    } });
    t.after(async () => { await removeSourceEditorFixture(fixture); });
    const input = { sessionId: "session-1", explanationId: `exp_changed_${changed}`, path: "src/app.js", scope: "file" };
    assert.equal((await explainSource(fixture.service, { ...input, vibe64User: actor })).ok, true);
    const firstScope = fixture.helperScopes[0].id;
    if (changed === "connection") connectionIdentity = "connection-b";
    if (changed === "model") model = "gpt-5.4-nano";
    if (changed === "actor") actor = { role: "member", username: "grace" };
    const blocked = await followUpSource(fixture.service, { ...input, vibe64User: actor, message: "Continue" });
    // Another person's explanation is not theirs to continue or regenerate: it is not found.
    assert.equal(blocked.code, changed === "actor"
      ? "vibe64_source_explanation_not_found" : "vibe64_source_explanation_destination_changed");
    assert.equal(runs, 1);
    assert.deepEqual(deleted, []);
    const regenerated = await explainSource(fixture.service, { ...input, vibe64User: actor, force: true });
    if (changed === "actor") {
      assert.equal(regenerated.code, "vibe64_source_explanation_not_found");
      assert.equal(runs, 1);
      assert.deepEqual(deleted, []);
      return;
    }
    assert.equal(regenerated.ok, true, JSON.stringify(regenerated));
    assert.equal(runs, 2);
    assert.deepEqual(deleted, [{ scope: firstScope, thread: "thread-1" }]);
    assert.notEqual(fixture.helperScopes.at(-1).id, firstScope);
  });
}

test("another member cannot stop, close, clean up or take over a person's source explanation", async (t) => {
  const ada = { role: "member", username: "ada" };
  const grace = { role: "member", username: "grace" };
  const answering = Promise.withResolvers();
  const release = Promise.withResolvers();
  let runs = 0;
  let aborted = false;
  const deleted = [];
  const fixture = await createSourceEditorFixture({ terminals: {
    resolveAssistantPurpose() { return sourceRoutingDecision(); },
    resolveEphemeralAgentExecutionProfile() { return resolvedSourceExplanationProfile(); },
    async runEphemeralAgentChatTurn(_scope, _input, options) {
      runs += 1;
      await options.onEvent({ type: "thread", threadId: "ada-thread" });
      await options.onEvent({ type: "turn", turnId: "ada-turn" });
      options.signal?.addEventListener("abort", () => { aborted = true; release.resolve(); });
      answering.resolve();
      await release.promise;
      return { ok: true, text: structuredExplanation("Ada's explanation."), threadId: "ada-thread", turnId: "ada-turn",
        executionProfile: resolvedSourceExplanationProfile() };
    },
    async stopEphemeralAgentConversation() { throw new Error("Another member must not stop Ada's helper."); },
    async deleteEphemeralAgentConversation(scope, input) {
      deleted.push({ scope: scope.id, thread: input.conversationId });
      return { ok: true };
    }
  } });
  t.after(async () => { release.resolve(); await fixture.service.close(); await rm(fixture.root, { recursive: true, force: true }); });
  const ledgerPath = path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json");
  const adaInput = { sessionId: "session-1", explanationId: "exp_ada_owned", originId: "tab:ada", path: "src/app.js",
    scope: "file", vibe64User: ada };
  const graceInput = { sessionId: "session-1", explanationId: "exp_ada_owned", vibe64User: grace };
  const graceCleanup = { sessionId: "session-1", originId: "tab:ada", activeExplanationIds: [], vibe64User: grace };

  const generating = explainSource(fixture.service, adaInput);
  await answering.promise;
  // While Ada's explanation is answering.
  assert.equal((await fixture.service.stopExplanation(graceInput)).code, "vibe64_source_explanation_not_found");
  assert.equal((await fixture.service.deleteExplanation(graceInput)).code, "vibe64_source_explanation_not_found");
  const runningCleanup = await fixture.service.cleanupExplanations(graceCleanup);
  assert.deepEqual(runningCleanup.cleaned, []);
  assert.equal(aborted, false);
  assert.deepEqual(deleted, []);
  release.resolve();
  const initial = await generating;
  assert.equal(initial.ok, true, JSON.stringify(initial));

  // Once it is ready.
  const stopped = await fixture.service.stopExplanation(graceInput);
  assert.equal(stopped.code, "vibe64_source_explanation_not_found");
  assert.equal("explanation" in stopped, false, "no part of Ada's explanation reaches another member");
  assert.equal((await fixture.service.deleteExplanation(graceInput)).code, "vibe64_source_explanation_not_found");
  assert.deepEqual((await fixture.service.cleanupExplanations(graceCleanup)).cleaned, []);
  const takeover = await explainSource(fixture.service, { ...adaInput, originId: "tab:grace", vibe64User: grace, force: true });
  assert.equal(takeover.code, "vibe64_source_explanation_not_found");
  const followup = await followUpSource(fixture.service, { ...graceInput, message: "What did Ada ask?" });
  assert.equal(followup.code, "vibe64_source_explanation_not_found");
  assert.equal(runs, 1);
  assert.deepEqual(deleted, []);
  assert.deepEqual(JSON.parse(await readFile(ledgerPath, "utf8")).records.map((record) => record.id), ["exp_ada_owned"]);

  // Ada still owns it.
  const closed = await fixture.service.deleteExplanation({ ...graceInput, vibe64User: ada });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(deleted, [{ scope: fixture.helperScopes[0].id, thread: "ada-thread" }]);
  await assert.rejects(readFile(ledgerPath), { code: "ENOENT" });
});

for (const action of ["Close", "session close"]) {
  test(`source ${action} waits for late native startup and removes its owned scope`, async (t) => {
    const starting = Promise.withResolvers();
    const release = Promise.withResolvers();
    let deletedScope;
    let released = false;
    let releasedWhenDeleted;
    const fixture = await createSourceEditorFixture({ terminals: {
      async runEphemeralAgentChatTurn(_scope, _input, options) {
        starting.resolve();
        await release.promise;
        await options.onEvent({ type: "thread", threadId: "late-native-thread" });
        options.signal.throwIfAborted();
        throw new Error("No turn may start after cancellation.");
      },
      async deleteEphemeralAgentConversation(scope, input) {
        deletedScope = scope;
        releasedWhenDeleted = released;
        assert.equal(input.conversationId, "late-native-thread");
        return { ok: true };
      }
    } });
    t.after(async () => { release.resolve(); await removeSourceEditorFixture(fixture); });
    const input = { sessionId: "session-1", explanationId: "exp_late_start", path: "src/app.js", scope: "file" };
    const generating = fixture.service.streamExplanation(input, unreadStream);
    await starting.promise;
    let closed = false;
    const closing = (action === "Close" ? fixture.service.deleteExplanation(input)
      : fixture.service.closeExplanationsForSession(input.sessionId)).then((result) => { closed = true; return result; });
    assert.equal(closed, false);
    released = true;
    release.resolve();
    const result = await closing;
    assert.equal(result.ok, true, JSON.stringify(result));
    await generating;
    assert.ok(deletedScope);
    assert.equal(releasedWhenDeleted, true, "the owned scope is removed only after the late native startup is released");
    await assert.rejects(lstat(path.dirname(deletedScope.runtimeRoot)), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json")), { code: "ENOENT" });
  });
}

test("source cleanup survives a restart and uses the captured destination without another inference", async (t) => {
  let cleanupAvailable = false;
  let routingAllowed = true;
  let runs = 0;
  const deletes = [];
  const fixture = await createSourceEditorFixture({ terminals: {
    resolveAssistantPurpose() {
      assert.equal(routingAllowed, true, "restart cleanup does not resolve new inference");
      return sourceRoutingDecision();
    },
    async runEphemeralAgentChatTurn(_scope, _input, options) {
      runs += 1;
      await options.onEvent({ type: "thread", threadId: "restart-thread" });
      return { ok: true, text: structuredExplanation("Ready."), threadId: "restart-thread",
        executionProfile: resolvedSourceExplanationProfile() };
    },
    async deleteEphemeralAgentConversation(scope, input, options) {
      deletes.push({ scope: scope.id, thread: input.conversationId, selection: options.assistantSelection });
      return cleanupAvailable ? { ok: true } : { ok: false, code: "native_cleanup_failed", error: "Retry cleanup." };
    }
  } });
  let restarted;
  t.after(async () => { await fixture.service.close(); await restarted?.close(); await removeSourceEditorFixture(fixture); });
  const input = { sessionId: "session-1", explanationId: "exp_restart", path: "src/app.js", scope: "file" };
  assert.equal((await explainSource(fixture.service, input)).ok, true);
  assert.equal((await fixture.service.deleteExplanation(input)).code, "native_cleanup_failed");
  const ledgerPath = path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json");
  const retained = JSON.parse(await readFile(ledgerPath, "utf8")).records[0];
  assert.equal(retained.helper.conversationId, "restart-thread");
  assert.equal((await fixture.service.closeExplanationsForSession(input.sessionId)).ok, false);
  await fixture.service.close();
  routingAllowed = false;
  cleanupAvailable = true;
  restarted = fixture.restartService();
  assert.equal((await restarted.closeExplanationsForSession(input.sessionId)).ok, true);
  assert.equal(runs, 1);
  assert.equal(deletes.length, 3);
  assert.deepEqual(deletes[0], deletes[1]);
  assert.deepEqual(deletes[1], deletes[2]);
  await assert.rejects(readFile(ledgerPath), { code: "ENOENT" });
  await assert.rejects(lstat(path.dirname(retained.helper.scope.runtimeRoot)), { code: "ENOENT" });
});

test("session close names every source explanation helper that cannot close and refuses an unreadable ledger, saying what to do", async (t) => {
  let thread = 0;
  const warnings = [];
  const fixture = await createSourceEditorFixture({
    logger: { debug() {}, error() {}, info() {}, warn(fields, message) { warnings.push({ message, fields }); } },
    terminals: {
      async runEphemeralAgentChatTurn(_scope, _input, options) {
        thread += 1;
        await options.onEvent({ type: "thread", threadId: `close-thread-${thread}` });
        return { ok: true, text: structuredExplanation("Ready."), threadId: `close-thread-${thread}`,
          executionProfile: resolvedSourceExplanationProfile() };
      },
      async deleteEphemeralAgentConversation() {
        return { ok: false, code: "codex_connection_required", error: "Connect Codex - DeepSeek in AI Accounts first." };
      }
    }
  });
  t.after(async () => { await removeSourceEditorFixture(fixture); });
  for (const [explanationId, filePath] of [["exp_close_one", "src/app.js"], ["exp_close_two", "src/pages-index.jsx"]]) {
    assert.equal((await explainSource(fixture.service, { sessionId: "session-1", explanationId, path: filePath, scope: "file" })).ok, true);
  }

  const closed = await fixture.service.closeExplanationsForSession("session-1");
  assert.equal(closed.ok, false);
  assert.equal(closed.code, "vibe64_source_explanation_cleanup_failed");
  assert.equal(closed.error, "2 source explanation helpers could not be closed. " +
    "The source explanation helper could not be closed: Connect Codex - DeepSeek in AI Accounts first.");
  assert.deepEqual(closed.failures.map((failure) => [failure.id, failure.code]).sort(),
    [["exp_close_one", "codex_connection_required"], ["exp_close_two", "codex_connection_required"]]);
  assert.deepEqual(warnings.map((warning) => [warning.fields.event, warning.fields.explanationId, warning.fields.sessionId, warning.fields.code]).sort(),
    [["vibe64.source_explanation.cleanup_failed", "exp_close_one", "session-1", "codex_connection_required"],
      ["vibe64.source_explanation.cleanup_failed", "exp_close_two", "session-1", "codex_connection_required"]],
    "the server logger takes its fields first, so each failure keeps its explanation, session and code");

  const ledgerPath = path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json");
  await writeFile(ledgerPath, "{ not json");
  await assert.rejects(fixture.service.closeExplanationsForSession("session-1"), {
    code: "vibe64_source_explanation_ledger_invalid",
    message: "Explanations are unavailable in this session because its helper list is damaged. Ask the workspace owner to repair or remove it, or start a new session.",
    details: { file: "source-editor-explanation-cleanup.json" }
  });
  assert.equal(await readFile(ledgerPath, "utf8"), "{ not json");
});

test("source Stop reports a rejected provider acknowledgement and preserves cleanup ownership", async (t) => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fixture = await createSourceEditorFixture({ terminals: {
    async runEphemeralAgentChatTurn(_scope, _input, options) {
      await options.onEvent({ type: "thread", threadId: "unconfirmed-stop" });
      await options.onEvent({ type: "turn", turnId: "unconfirmed-turn" });
      ready.resolve();
      await release.promise;
      return { ok: true, text: structuredExplanation("Late answer."), threadId: "unconfirmed-stop",
        executionProfile: resolvedSourceExplanationProfile() };
    },
    async stopEphemeralAgentConversation() {
      release.resolve();
      throw Object.assign(new Error("The provider could not stop."), { code: "native_stop_failed" });
    },
    async deleteEphemeralAgentConversation() { return { ok: false, error: "Still running." }; }
  } });
  t.after(async () => { release.resolve(); await removeSourceEditorFixture(fixture); });
  const input = { sessionId: "session-1", explanationId: "exp_unconfirmed_stop", path: "src/app.js", scope: "file" };
  const events = [];
  const generating = fixture.service.streamExplanation(input, { emit: (event) => events.push(event), isClosed: () => false });
  await ready.promise;
  const stopped = await fixture.service.stopExplanation(input);
  await generating;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, "native_stop_failed");
  assert.equal(events.some((event) => event.type === "source-explanation.finished"), false);
  const retained = JSON.parse(await readFile(path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), "utf8"));
  assert.equal(retained.records[0].helper.conversationId, "unconfirmed-stop");
});

test("source Stop can cancel before profile resolution without starting or leaking a native conversation", async (t) => {
  const preparing = Promise.withResolvers();
  const release = Promise.withResolvers();
  let runs = 0;
  let cleanedScope;
  const fixture = await createSourceEditorFixture({ terminals: {
    async resolveEphemeralAgentExecutionProfile() {
      preparing.resolve();
      await release.promise;
      return resolvedSourceExplanationProfile();
    },
    async runEphemeralAgentChatTurn() { runs += 1; throw new Error("Cancelled preparation must not infer."); },
    async deleteEphemeralAgentConversation(scope, input) {
      cleanedScope = scope;
      assert.equal(input.conversationId, "");
      return { ok: true };
    }
  } });
  t.after(async () => { release.resolve(); await removeSourceEditorFixture(fixture); });
  const input = { sessionId: "session-1", explanationId: "exp_cancel_prepare", path: "src/app.js", scope: "file" };
  const generating = fixture.service.streamExplanation(input, unreadStream);
  await preparing.promise;
  const stopping = fixture.service.stopExplanation(input);
  // One turn lets the Stop begin before the held profile resolution is released: an ordering step, not a claim that
  // Stop blocks (the explanation's own turn cleans up after the release either way).
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  const stopped = await stopping;
  await generating;
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  assert.equal(stopped.explanation.status, "stopped");
  assert.equal(runs, 0);
  await assert.rejects(lstat(path.dirname(cleanedScope.runtimeRoot)), { code: "ENOENT" });
});

// A thread-only record (an old release's, or one a session wrote in the editor's temporary folder) has no kept owner:
// it is retired with no native call, its thread id never handed to the session's agent.
test("source cleanup retires old thread-only references without resolving a new helper or deleting their thread", async (t) => {
  const deleted = [];
  const fixture = await createSourceEditorFixture({ terminals: {
    resolveAssistantPurpose() { throw new Error("Cleanup must not resolve inference."); },
    async deleteDetachedAgentChatThread(sessionId, input) {
      deleted.push({ sessionId, threadId: input.threadId });
      return { ok: true };
    }
  } });
  t.after(async () => { await removeSourceEditorFixture(fixture); });
  await mkdir(fixture.sourceEditorTempRoot, { recursive: true });
  const cleanupPath = path.join(fixture.sourceEditorTempRoot, "source-editor-explanation-cleanup.json");
  await writeFile(cleanupPath, JSON.stringify({ records: [{ id: "exp_legacy", sessionId: "session-1",
    agentThreadId: "old-native-thread", sourcePath: "src/app.js", updatedAt: "2000-01-01T00:00:00.000Z" }] }));
  const closed = await fixture.service.closeExplanationsForSession("session-1");
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.deepEqual(deleted, []);
  await assert.rejects(readFile(cleanupPath), { code: "ENOENT" });
});

test("unreadable saved explanations ask for a new generation without naming a retired role", async (t) => {
  const stateRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-interpretations-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const context = { runtime: { stateRoot }, sourceRoot: "/source", sessionId: "session-1" };
  const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
  const scope = path.join(stateRoot, "source-editor", "interpretations", sha(JSON.stringify(["/source", "session-1", "local"])));
  const file = { path: "src/a.js", hash: "a".repeat(64) };
  await mkdir(path.join(scope, sha(file.path)), { recursive: true });
  await writeFile(path.join(scope, sha(file.path), `${"b".repeat(64)}.json`), "{}");
  assert.deepEqual(await readSourceInterpretations(context, file, () => "1"),
    { records: [], warning: "A saved explanation could not be read. Generate it again." });
  const other = { path: "src/b.js", hash: "a".repeat(64) };
  await writeFile(path.join(scope, sha(other.path)), "not a directory");
  assert.deepEqual(await readSourceInterpretations(context, other, () => "1"),
    { records: [], warning: "Saved explanations are unavailable. Generate them again." });
});

test("an indexed symbol's selection reads a version 3 Machine City, where a symbol's path is its file's, its start its line and column unless given, and its range follows its end, as it reads version 2", () => {
  const file = { path: "src/app.js", hash: "abc" };
  const lines = ["export function app(a) {", "  return a;", "}"];
  const indexedFile = { id: "file:src/app.js", path: "src/app.js", hash: "sha256:abc" };
  const version2 = { id: "symbol:app", fileId: indexedFile.id, path: "src/app.js", name: "app", visibility: "public", parameters: ["a"], line: 1, column: 17, start: { line: 1, column: 1 }, end: { line: 3, column: 2 }, rangeAvailable: true };
  const { path: _path, rangeAvailable: _rangeAvailable, ...version3 } = version2;
  const selection = { startLine: 1, startColumn: 1, endLine: 3, endColumn: 2 };
  for (const symbol of [version2, version3]) {
    assert.deepEqual(indexedSymbolSelection({ files: [indexedFile], symbols: [symbol] }, "symbol:app", file, lines, "steps"), selection);
  }
  // Without a start, the range starts at the symbol's line and column.
  const { start: _start, ...atName } = version3;
  assert.deepEqual(indexedSymbolSelection({ files: [indexedFile], symbols: [atName] }, "symbol:app", file, lines, "steps"),
    { ...selection, startColumn: 17 });
  // Still refused: a symbol without a range, or whose file is another file or other content.
  const { end: _end, ...rangeless } = version3;
  for (const [files, symbols] of [[[indexedFile], [rangeless]], [[{ ...indexedFile, path: "src/other.js" }], [version3]], [[{ ...indexedFile, hash: "sha256:old" }], [version3]]]) {
    assert.throws(() => indexedSymbolSelection({ files, symbols }, "symbol:app", file, lines, "steps"), { code: "vibe64_source_explanation_symbol_changed" });
  }
});
