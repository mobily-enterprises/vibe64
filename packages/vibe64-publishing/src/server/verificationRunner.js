import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { verifyGenesisProject } from "@local/vibe64-genesis/server";
import { checkCommandRunner } from "@local/vibe64-packaging/server/projectCommands";
import { passthroughEnvironment } from "@local/vibe64-packaging/server/stages";

import { readJsonFile, serialized, writeJsonFile } from "./state/jsonFile.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/** @typedef {import("./types.js").ProjectRepository} ProjectRepository */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const VERIFICATION_CONTRACT = "vibe64.publishing-verification.v1";
const KEEP = 10;
const OUTPUT_TAIL = 4000;

/**
 * The end of a failed command's output, so the person sees why without a terminal.
 */
function failureOutput(outcome, home) {
  const details = (outcome?.diagnostics || []).find((entry) => entry?.details)?.details || {};
  const text = [details.stdout, details.stderr].map((value) => String(value || "").trimEnd()).filter(Boolean).join("\n");
  return text.replaceAll(home, "~").slice(-OUTPUT_TAIL);
}

function checkEnvironment(home, baseEnvironment) {
  return { ...passthroughEnvironment(baseEnvironment), HOME: home, TMPDIR: home, CI: "1", GIT_TERMINAL_PROMPT: "0" };
}

/**
 * "Checks on the saved commit": the project's own `## Verification` commands, run
 * in a fresh checkout of exactly the commit being released, with no publishing
 * credentials in their environment. Results are kept per commit in
 * `<project runtime>/publishing/verification.json`.
 * @param {object} dependencies
 * @param {string} dependencies.runtimeRoot
 * @param {ProjectRepository} dependencies.repository
 * @param {RuntimeEnv} dependencies.baseEnvironment PATH and locale for the checks
 * @param {typeof verifyGenesisProject} [dependencies.verify]
 * @param {ReturnType<typeof checkCommandRunner>} [dependencies.processRunner]
 * @param {() => string} [dependencies.now]
 */
function createVerificationRunner({
  runtimeRoot,
  repository,
  baseEnvironment,
  verify = verifyGenesisProject,
  processRunner = checkCommandRunner(),
  now = () => new Date().toISOString()
}) {
  if (!path.isAbsolute(runtimeRoot || "")) throw new TypeError("Checks need the project's publishing folder.");
  const file = path.join(runtimeRoot, "verification.json");
  const exclusive = serialized();
  const running = new Map();

  async function results() {
    const value = await readJsonFile(file, () => ({ contract: VERIFICATION_CONTRACT, results: [] }));
    return value?.contract === VERIFICATION_CONTRACT ? value.results : [];
  }

  async function record(result) {
    return exclusive(async () => {
      const kept = (await results()).filter((entry) => entry.commit !== result.commit);
      await writeJsonFile(file, { contract: VERIFICATION_CONTRACT, results: [...kept, result].slice(-KEEP) });
      return result;
    });
  }

  async function status(commit) {
    if (running.has(commit)) return { commit, status: "running" };
    return (await results()).find((entry) => entry.commit === commit) || null;
  }

  /**
   * The checks in a fresh checkout of the commit, with a throwaway home removed afterwards; the result, unrecorded.
   */
  async function check({ repositoryRoot, commit, startedAt }) {
    const home = await mkdtemp(path.join(os.tmpdir(), "vibe64-checks-home-"));
    try {
      let current = "";
      const onEvent = (event) => {
        if (event?.code === "VERIFICATION_STARTED") current = String(event.details?.label || "");
      };
      const outcome = await repository.withProjectCheckout(repositoryRoot, commit, (root) => verify({
        projectRoot: root,
        environment: checkEnvironment(home, baseEnvironment),
        onEvent,
        processRunner
      }));
      const result = outcome?.status === "passed" ? "passed" : outcome?.status === "unconfigured" ? "unconfigured" : "failed";
      return {
        commit,
        status: result,
        summary: String(outcome?.summary || "").slice(0, 2000),
        commands: (outcome?.commands || []).map(({ label }) => label).slice(0, 50),
        ...(result === "failed" ? { failedCommand: current.slice(0, 200), output: failureOutput(outcome, home) } : {}),
        startedAt,
        finishedAt: now()
      };
    } finally {
      await removeTree(home);
    }
  }

  /**
   * Runs the checks once per commit at a time; resolves with the result and never rejects (Run checks starts it
   * without waiting). The commit reads as running until its own result is recorded.
   */
  function run({ repositoryRoot, commit }) {
    if (running.has(commit)) return running.get(commit);
    const startedAt = now();
    const failed = (summary) => ({ commit, status: "failed", summary: summary.slice(-2000), commands: [], startedAt, finishedAt: now() });
    const work = (async () => {
      try {
        const result = await check({ repositoryRoot, commit, startedAt })
          .catch((error) => failed(String(error?.message || "The checks could not run.")));
        return await record(result)
          .catch((error) => failed(`The checks' result could not be recorded: ${String(error?.message || error)}`));
      } finally {
        running.delete(commit);
      }
    })();
    running.set(commit, work);
    return work;
  }

  return Object.freeze({
    run,
    status
  });
}

export { createVerificationRunner };
