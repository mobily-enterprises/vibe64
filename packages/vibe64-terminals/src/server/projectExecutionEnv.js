import { stableHash } from "@local/vibe64-execution/server";
import { executionEnvRecord } from "./executionEnvRecord.js";

function executionEnvFingerprint(env = {}) {
  return stableHash(JSON.stringify(Object.entries(executionEnvRecord(env))
    .sort(([left], [right]) => left.localeCompare(right))));
}

async function loadProjectExecutionEnvRecords({
  prepare = false,
  reusePrepared = false,
  includeResourceConfiguration = false,
  includeResourceFolders = false,
  project = {},
  session = {},
  target = ""
} = {}) {
  const resolveEnvironment = prepare
    ? project.projectExecutionEnvironment
    : project.projectInspectionEnvironment;
  if (typeof resolveEnvironment !== "function") {
    return {
      runtimeConfigEnv: {},
      ...(includeResourceConfiguration ? { resourceConfigurationFingerprint: null } : {}),
      ...(includeResourceFolders ? { resourceFolders: { read: [], write: [] } } : {})
    };
  }
  const sessionId = String(session.sessionId || "").trim();
  const env = await resolveEnvironment.call(project, {
    ...(includeResourceConfiguration ? { includeResourceConfiguration: true } : {}),
    ...(includeResourceFolders ? { includeResourceFolders: true } : {}),
    ...(reusePrepared ? { reusePrepared: true } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionId ? { session } : {}),
    target: String(target || "").trim()
  });
  return {
    runtimeConfigEnv: executionEnvRecord(includeResourceConfiguration || includeResourceFolders ? env.environment : env),
    // The folders of the host's managed resource files, which a session's viewed executions get back.
    ...(includeResourceFolders ? { resourceFolders: env.resourceFolders || { read: [], write: [] } } : {}),
    ...(includeResourceConfiguration && Object.hasOwn(env, "resourcePreparation")
      ? { resourcePreparation: env.resourcePreparation } : {}),
    ...(includeResourceConfiguration ? { resourceConfigurationFingerprint: env.resourceConfigurationFingerprint ?? null } : {})
  };
}

function projectExecutionEnvFromRecords({
  runtimeConfigEnv = {}
} = {}) {
  return executionEnvRecord(runtimeConfigEnv);
}

async function loadProjectExecutionEnv(input = {}) {
  return projectExecutionEnvFromRecords(await loadProjectExecutionEnvRecords(input));
}

export {
  executionEnvFingerprint,
  loadProjectExecutionEnv,
  loadProjectExecutionEnvRecords,
  projectExecutionEnvFromRecords
};
