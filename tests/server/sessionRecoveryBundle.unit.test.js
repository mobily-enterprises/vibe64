import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { validateRecoveryBundle } from "@local/vibe64-runtime/server/sessionSourceRecovery";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Bundle Test",
  GIT_AUTHOR_EMAIL: "bundle@example.test",
  GIT_COMMITTER_NAME: "Bundle Test",
  GIT_COMMITTER_EMAIL: "bundle@example.test"
};
const ARTIFACT = "recovery/branch.bundle";

async function git(cwd, ...args) {
  return (await execFileAsync("git", args, { cwd, env: GIT_ENV })).stdout.trim();
}

async function recoveryFixture(t) {
  const folder = await mkdtemp(path.join(tmpdir(), "vibe64-recovery-bundle-"));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const worktreePath = path.join(folder, "source");
  const artifactsRoot = path.join(folder, "artifacts");
  await mkdir(worktreePath);
  await mkdir(path.join(artifactsRoot, "recovery"), { recursive: true });
  await git(worktreePath, "init", "--initial-branch=main");
  await writeFile(path.join(worktreePath, "app.txt"), "initial\n");
  await git(worktreePath, "add", "app.txt");
  await git(worktreePath, "commit", "-m", "initial");
  const request = { artifact: ARTIFACT, expectedArtifact: ARTIFACT, session: { artifactsRoot }, worktreePath };
  return { artifactsRoot, request, worktreePath };
}

test("a renewal's recovery bundle is accepted only when it is the expected artifact, present and a valid bundle", async (t) => {
  const { artifactsRoot, request, worktreePath } = await recoveryFixture(t);

  await validateRecoveryBundle({ ...request, artifact: "" });

  await assert.rejects(
    validateRecoveryBundle({ ...request, artifact: "recovery/other.bundle" }),
    (error) => error.code === "vibe64_session_renewal_recovery_artifact_unexpected" && error.message.includes("recovery/other.bundle")
  );
  await assert.rejects(
    validateRecoveryBundle(request),
    (error) => error.code === "vibe64_session_renewal_recovery_artifact_missing" && error.message.includes(ARTIFACT)
  );

  await writeFile(path.join(artifactsRoot, ARTIFACT), "this is not a bundle\n");
  await assert.rejects(
    validateRecoveryBundle(request),
    (error) => error.code === "vibe64_session_renewal_recovery_invalid" && error.message.includes(ARTIFACT)
  );

  await git(worktreePath, "bundle", "create", path.join(artifactsRoot, ARTIFACT), "HEAD");
  await validateRecoveryBundle(request);
});
