<script setup>
import { usePaths } from "@jskit-ai/shell-web/client/navigation/usePaths";

const paths = usePaths();
const title = "This page does not exist";
const message = "Check the address, or go back to Vibe64.";
</script>

<template>
  <v-container class="fill-height d-flex align-center justify-center">
    <v-card class="pa-6 text-center" max-width="560" rounded="lg">
      <v-card-title class="text-headline-large">{{ title }}</v-card-title>
      <v-card-text class="on-surface-variant">{{ message }}</v-card-text>
      <v-card-actions class="justify-center">
        <v-btn color="primary" variant="flat" :to="paths.page('/', { surface: 'app' })">Go to Vibe64</v-btn>
      </v-card-actions>
    </v-card>
  </v-container>
</template>
