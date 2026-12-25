<script setup>
import { computed, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { writeClipboardText } from "@/lib/clipboard.js";
import { useVibe64ConnectedAgents } from "@/composables/useVibe64ConnectedAgents.js";

// The agents that act for this person through Colleague's MCP door: an agent's sign-in waiting for their approval
// (an MCP client opened this page from its OAuth sign-in), the approved agents with Revoke, and personal access
// tokens for agents without OAuth (Orchestrator access). The approval card shows only on this page; a host's
// account area embeds the rest with `approvals` off.
const props = defineProps({ approvals: { type: Boolean, default: true } });
const route = useRoute();
const requestId = computed(() => (props.approvals ? String(route?.query?.request || "") : ""));
const {
  agents, tokens, pending, pendingError, loadError, loading, busy, created, mcpAddress, load, loadRequest, answer, revoke, createToken, revokeToken
} = useVibe64ConnectedAgents({ requestId: () => requestId.value });
const tokenName = ref("");
// A new token expires after 90 days unused, unless the person chooses that it never expires.
const neverExpires = ref(false);
// Which text the last copy put on the clipboard ("command" or "token"), or which one the browser refused to copy.
const copied = ref("");
const copyFailed = ref("");
const setupCommand = computed(() => `claude mcp add --transport http vibe64 ${mcpAddress.value}`);
// An agent on this computer receives its sign-in on a loopback address; any other is a site on the internet.
const remoteAgent = computed(() => Boolean(pending.value) &&
  !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/u.test(String(pending.value.redirectHost || "")));

const when = value => (value ? new Date(value).toLocaleString() : "never");
const day = value => new Date(value).toLocaleDateString();
/** A token's line: when it was made and last used, and when it expires (90 days after its last use) or that it never does. */
function tokenSubtitle(token) {
  const expiry = !token.expiresAt ? "never expires" : token.expired ? `expired ${day(token.expiresAt)}`
    : `expires ${day(token.expiresAt)} unless used`;
  return `Created ${when(token.createdAt)} · last used ${when(token.lastUsedAt)} · ${expiry}`;
}

async function copy(text, what) {
  copyFailed.value = "";
  try {
    copied.value = (await writeClipboardText(text)) ? what : "";
  } catch {
    copied.value = "";
    copyFailed.value = what;
  }
}

function create() {
  const name = tokenName.value.trim();
  if (!name) return;
  // What the last copy did belongs to the token shown before.
  if (copied.value === "token") copied.value = "";
  if (copyFailed.value === "token") copyFailed.value = "";
  // A token that was not created keeps its name, for Create token again.
  void createToken(name, { neverExpires: neverExpires.value }).then((createdToken) => {
    if (createdToken) {
      tokenName.value = "";
      neverExpires.value = false;
    }
  });
}

onMounted(() => {
  void load();
  void loadRequest();
});
watch(requestId, () => void loadRequest());
</script>

<template>
  <section class="vibe64-connected-agents" data-test="connected-agents">
    <v-sheet
      v-if="props.approvals && (pending || pendingError)"
      class="vibe64-connected-agents__card pa-4 pa-sm-6"
      rounded="xl"
      color="surface-container-high"
      data-test="connected-agents-approval"
    >
      <template v-if="pending">
        <h2 class="text-title-large">{{ pending.clientName }} wants to act for you in this workspace</h2>
        <p class="mt-2 mb-0 text-body-medium">
          It will see your projects and sessions, read their chats, send messages and answers as the orchestrator, for
          you, stop the AI and watch for replies, with exactly your access. Saving, secrets, Env values, publishing,
          Staging and Production, releases and account changes stay here, with you.
        </p>
        <p class="mt-2 mb-0 text-body-small text-medium-emphasis">
          After you answer, this browser returns to {{ pending.redirectHost }}. You can revoke it below at any time.
        </p>
        <v-alert
          v-if="remoteAgent"
          class="mt-3"
          type="warning"
          variant="tonal"
          :text="`This agent runs at ${pending.redirectHost}, not on this computer. Approve only if you started its sign-in yourself.`"
        />
        <div class="vibe64-connected-agents__actions mt-4">
          <v-btn
            color="primary"
            variant="flat"
            :loading="busy === 'approve'"
            :disabled="Boolean(busy)"
            data-test="connected-agents-approve"
            @click="answer(true)"
          >
            Approve
          </v-btn>
          <v-btn
            variant="tonal"
            :loading="busy === 'decline'"
            :disabled="Boolean(busy)"
            data-test="connected-agents-decline"
            @click="answer(false)"
          >
            Decline
          </v-btn>
        </div>
      </template>
      <v-alert
        v-else
        :text="pendingError"
        title="This sign-in request has ended"
        type="warning"
        variant="tonal"
      />
    </v-sheet>

    <v-sheet class="vibe64-connected-agents__card pa-4 pa-sm-6" rounded="xl" color="surface-container-low">
      <h2 class="text-title-large">Connected agents</h2>
      <p class="mt-1 mb-0 text-body-medium text-medium-emphasis">
        Agents you approved through MCP act for you here. Revoke ends an agent's access at once.
      </p>
      <v-alert v-if="loadError" class="mt-3" :text="loadError" type="error" variant="tonal">
        <template #append>
          <v-btn size="small" variant="text" data-test="connected-agents-retry" @click="load()">Try again</v-btn>
        </template>
      </v-alert>
      <v-skeleton-loader v-if="loading" class="mt-3" aria-label="Reading your connected agents" type="list-item-two-line" />
      <v-list v-else-if="agents.length" class="mt-2" lines="two" bg-color="transparent" data-test="connected-agents-list">
        <v-list-item
          v-for="agent in agents"
          :key="agent.grantId"
          :title="agent.clientName"
          :subtitle="`Approved ${when(agent.createdAt)} · last used ${when(agent.lastUsedAt)}`"
        >
          <template #append>
            <v-btn
              variant="text"
              color="error"
              :loading="busy === `revoke:${agent.grantId}`"
              :disabled="Boolean(busy)"
              @click="revoke(agent.grantId)"
            >
              Revoke
            </v-btn>
          </template>
        </v-list-item>
      </v-list>
      <p v-else-if="!loadError" class="mt-3 mb-0 text-body-medium">No agent acts for you yet.</p>
      <div class="mt-4 text-body-medium">
        To connect Claude Code, run this, then type <code>/mcp</code> in it and choose Authenticate:
      </div>
      <div class="vibe64-connected-agents__command mt-2">
        <code>{{ setupCommand }}</code>
        <v-btn size="small" variant="text" @click="copy(setupCommand, 'command')">
          {{ copied === "command" ? "Copied" : "Copy" }}
        </v-btn>
      </div>
      <p v-if="copyFailed === 'command'" class="mt-1 mb-0 text-body-small text-error" role="alert">
        This browser would not copy. Select the command and copy it yourself.
      </p>
    </v-sheet>

    <v-sheet class="vibe64-connected-agents__card pa-4 pa-sm-6" rounded="xl" color="surface-container-low" data-test="orchestrator-access">
      <h2 class="text-title-large">Orchestrator access</h2>
      <p class="mt-1 mb-0 text-body-medium text-medium-emphasis">
        Only for an agent that cannot sign in with OAuth: a personal access token, sent as
        <code>Authorization: Bearer</code> to {{ mcpAddress }}. It is shown once, acts with your access, and stops when
        you revoke it, or after 90 days without being used (each use moves that date), unless you make it never expire.
        Never put it in an address.
      </p>
      <v-alert v-if="created" class="mt-3" type="success" variant="tonal" title="Copy it now: it is not shown again">
        <div class="vibe64-connected-agents__command mt-1">
          <code data-test="orchestrator-token">{{ created.token }}</code>
          <v-btn size="small" variant="text" @click="copy(created.token, 'token')">
            {{ copied === "token" ? "Copied" : "Copy" }}
          </v-btn>
        </div>
        <p v-if="copyFailed === 'token'" class="mt-1 mb-0 text-body-small" role="alert">
          This browser would not copy. Select the token and copy it yourself.
        </p>
      </v-alert>
      <form class="vibe64-connected-agents__actions mt-3" @submit.prevent="create">
        <v-text-field
          v-model="tokenName"
          label="Token name"
          hint="Which agent uses it"
          density="comfortable"
          maxlength="80"
          hide-details="auto"
        />
        <v-checkbox
          v-model="neverExpires"
          label="Never expires"
          density="comfortable"
          hide-details
          data-test="orchestrator-token-never-expires"
        />
        <v-btn type="submit" variant="tonal" :loading="busy === 'token'" :disabled="Boolean(busy) || !tokenName.trim()">
          Create token
        </v-btn>
      </form>
      <v-skeleton-loader v-if="loading" class="mt-2" aria-label="Reading your tokens" type="list-item-two-line" />
      <v-list v-else-if="tokens.length" class="mt-2" lines="two" bg-color="transparent">
        <v-list-item
          v-for="token in tokens"
          :key="token.tokenId"
          :title="token.name"
          :subtitle="tokenSubtitle(token)"
        >
          <template #append>
            <v-btn
              variant="text"
              color="error"
              :loading="busy === `token:${token.tokenId}`"
              :disabled="Boolean(busy)"
              @click="revokeToken(token.tokenId)"
            >
              Revoke
            </v-btn>
          </template>
        </v-list-item>
      </v-list>
      <p v-else-if="!loadError" class="mt-2 mb-0 text-body-medium" data-test="orchestrator-no-tokens">No token has been created yet.</p>
    </v-sheet>
  </section>
</template>

<style scoped>
.vibe64-connected-agents {
  display: grid;
  gap: 1rem;
  margin: 0 auto;
  max-width: 52rem;
  padding: 1rem;
  width: 100%;
}

.vibe64-connected-agents__actions {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.vibe64-connected-agents__command {
  align-items: center;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  overflow-wrap: anywhere;
}

</style>
