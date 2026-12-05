<route lang="json">
{
  "meta": {
    "jskit": {
      "surface": "app"
    }
  }
}
</route>

<script setup>
import ShellLayout from "@/components/ShellLayout.vue";
import Vibe64ConnectedAgents from "@/components/studio/Vibe64ConnectedAgents.vue";

// /app/connected-agents (both hosts): where an agent's MCP sign-in asks the person, and where they see and revoke the
// agents that act for them. A host may also show the list in its own account area.
</script>

<template>
  <ShellLayout title="Connected agents">
    <Vibe64ConnectedAgents />
  </ShellLayout>
</template>
