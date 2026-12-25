import {
  createCodexHelperThreadLedgerOwner
} from "@jskit-ai/assistant-core/server/codex-turn";
import {
  defineVibe64AgentExecutionProfileRequest,
  vibe64AgentExecutionProfileAuditSnapshot
} from "@local/vibe64-runtime/shared";
import { isRecord } from "@jskit-ai/kernel/shared/support/normalize";

const PROFILE_KEYS = Object.freeze([
  "limits",
  "model",
  "policy",
  "profileId",
  "providerId",
  "request",
  "revision",
  "thinking",
  "workloadId"
]);
const PROFILE_LIMIT_KEYS = Object.freeze([
  "maxInputCharacters",
  "maxOutputCharacters",
  "timeoutMs"
]);
const PROFILE_POLICY_KEYS = Object.freeze([
  "environmentAccess",
  "networkAccess",
  "repositoryWrite",
  "tools"
]);
const PROFILE_REQUEST_KEYS = Object.freeze([
  "allowProviderModelFallback",
  "reasoning",
  "summary"
]);

// A saved record in a shape it cannot be read in stays that way however often it is read, so it is never retryable.
function ledgerError(message, code) {
  const error = new Error(`${message} Repair or remove the saved helper record.`);
  error.code = code;
  error.retryable = false;
  return error;
}

function assertExactKeys(value, expectedKeys, label) {
  if (!isRecord(value)) {
    throw ledgerError(`${label} must be an object.`, "vibe64_codex_helper_ledger_not_object");
  }
  const actual = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    throw ledgerError(`${label} has an unsupported shape.`, "vibe64_codex_helper_ledger_invalid");
  }
}

function strictExecutionProfile(value) {
  assertExactKeys(value, PROFILE_KEYS, "executionProfile");
  assertExactKeys(value.limits, PROFILE_LIMIT_KEYS, "executionProfile.limits");
  assertExactKeys(value.policy, PROFILE_POLICY_KEYS, "executionProfile.policy");
  assertExactKeys(value.request, PROFILE_REQUEST_KEYS, "executionProfile.request");
  return vibe64AgentExecutionProfileAuditSnapshot(value);
}

function codexAppServerHelperExecutionProfileMatches(recorded = {}, expected = {}) {
  const expectedKeys = Object.keys(expected).sort();
  if (
    expectedKeys.length === 2 &&
    expectedKeys[0] === "profileId" &&
    expectedKeys[1] === "workloadId"
  ) {
    const request = defineVibe64AgentExecutionProfileRequest(expected);
    return recorded.profileId === request.profileId &&
      recorded.workloadId === request.workloadId;
  }
  return JSON.stringify(recorded) === JSON.stringify(
    vibe64AgentExecutionProfileAuditSnapshot(expected)
  );
}

const codexHelperThreadLedgerOwner = Object.freeze({
  ...createCodexHelperThreadLedgerOwner({
    executionProfile: strictExecutionProfile,
    snapshotExecutionProfile: vibe64AgentExecutionProfileAuditSnapshot,
    errorPrefix: "vibe64_codex_helper_"
  }),
  matchesExecutionProfile: codexAppServerHelperExecutionProfileMatches
});
const {
  codexHelperThreadRecordId,
  createCodexHelperThreadLedger,
  defineCodexHelperThreadRecord
} = codexHelperThreadLedgerOwner;

const __testables = Object.freeze({ codexHelperThreadRecordId, defineCodexHelperThreadRecord });

export {
  codexHelperThreadLedgerOwner,
  createCodexHelperThreadLedger,
  __testables
};
