import { VIBE64_ASSISTANT_ENGINE_IDS, VIBE64_ASSISTANT_TRANSPORT_IDS } from "@local/vibe64-runtime/shared";
import { createHash, randomUUID } from "node:crypto";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

function openCodeFingerprint(...values) {
  return createHash("sha256").update(values.map((value) => String(value ?? "")).join("\0")).digest("hex");
}

const fingerprint = openCodeFingerprint;

function upstreamMessageId(value = "") {
  return `msg_vibe64_${fingerprint(value || randomUUID()).slice(0, 40)}`;
}

function conversationMessageId(...values) {
  return `oc_${fingerprint(...values).slice(0, 48)}`;
}

function renewalSession(context = {}) {
  return Boolean(toText(context.session?.metadata?.renewed_from));
}

async function writeOpenCodeSessionMetadata(context = {}, values = {}) {
  const store = context.runtime?.store;
  const entries = Object.entries(values)
    .filter(([name, value]) => toText(name) && value !== undefined && value !== null);
  if (!entries.length) {
    return;
  }
  const internal = renewalSession(context);
  const write = internal
    ? store.writeMetadataValueForRenewal.bind(store)
    : store.writeMetadataValue.bind(store);
  const mutate = internal
    ? store.mutateSessionForRenewal.bind(store)
    : store.mutateSession.bind(store);
  const operation = async () => {
    await Promise.all(entries.map(([name, value]) => (
      write(context.sessionId, name, String(value))
    )));
  };
  // Values written as the ones already saved change nothing; the writes report their own changes.
  await mutate(context.sessionId, operation, { changed: () => false });
}

async function recordOpenCodeSessionIdentity(context, nativeId) {
  if (
    toText(context.session?.metadata?.opencode_conversation_id) !== nativeId ||
    toText(context.session?.metadata?.agent_identity_conversation_id) !== nativeId ||
    toText(context.session?.metadata?.agent_identity_provider) !== VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE ||
    toText(context.session?.metadata?.agent_transport_id) !== VIBE64_ASSISTANT_TRANSPORT_IDS.OPENCODE_SERVER
  ) {
    const capturedAt = new Date().toISOString();
    const identity = {
      opencode_conversation_id: nativeId,
      agent_identity_captured_at: capturedAt,
      agent_identity_conversation_id: nativeId,
      agent_identity_provider: VIBE64_ASSISTANT_ENGINE_IDS.OPENCODE,
      agent_identity_resume_strategy: "provider-native",
      agent_identity_status: "ready",
      agent_identity_updated_at: capturedAt,
      agent_identity_workdir: context.workdir,
      agent_transport_id: VIBE64_ASSISTANT_TRANSPORT_IDS.OPENCODE_SERVER,
      agent_transport_kind: "loopback-http"
    };
    await writeOpenCodeSessionMetadata(context, identity);
    // The context reads as what was written, so a later record on it finds the identity current.
    Object.assign(context.session.metadata, identity);
  }
}

export { openCodeFingerprint, upstreamMessageId, conversationMessageId, recordOpenCodeSessionIdentity, writeOpenCodeSessionMetadata };
