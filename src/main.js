import { createApp } from "vue";
import { createPinia } from "pinia";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { createRouter, createWebHistory } from "vue-router/auto";
import { routes } from "vue-router/auto-routes";
import "vuetify/styles";
import "@jskit-ai/material-web/client/material.css";
import "./styles/vibe64-font.css";
import "./styles/vibe64-m3.css";
import { createVuetify } from "vuetify";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import App from "./App.vue";
import NotFoundView from "./views/NotFound.vue";
import { bootInstalledClientModules } from "virtual:jskit-client-bootstrap";
import { createSurfaceRuntime } from "@jskit-ai/kernel/shared/surface/runtime";
import {
  shouldRetryTransientQueryFailure,
  transientQueryRetryDelay
} from "@jskit-ai/kernel/shared/support";
import {
  bootstrapClientShellApp,
  createShellRouter
} from "@jskit-ai/kernel/client";
import { configureHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { config } from "../config/public.js";
import {
  bootBrowserLifecycle
} from "./lib/browserLifecycleBootstrap.js";
import { createVibe64HttpClient } from "./lib/vibe64HttpClient.js";
import { refetchOnBrowserReconnect, withRetryJitter } from "./lib/vibe64LiveQueryRecovery.js";
import { readAppearance } from "./lib/appearance.js";
import { theme } from "./theme/index.js";
import { hasWindowFunction } from "./lib/browser.js";

configureHttpWebClient(createVibe64HttpClient());

bootBrowserLifecycle();

const surfaceRuntime = createSurfaceRuntime({
  allMode: config.surfaceModeAll,
  surfaces: config.surfaceDefinitions,
  defaultSurfaceId: config.surfaceDefaultId
});

const surfaceMode = surfaceRuntime.normalizeSurfaceMode(import.meta.env.VITE_SURFACE);
const { router, fallbackRoute } = createShellRouter({
  createRouter,
  history: createWebHistory(),
  routes,
  surfaceRuntime,
  surfaceMode,
  notFoundComponent: NotFoundView,
  guard: {
    surfaceDefinitions: config.surfaceDefinitions,
    defaultSurfaceId: config.surfaceDefaultId,
    webRootAllowed: config.webRootAllowed
  }
});

// With the device's reduced-motion setting, menus, selects and dialogs open and
// close at once, as the rest of the app's transitions do (src/styles/vibe64-m3.css).
// Vuetify still fades them from JavaScript then, which no stylesheet can end, and
// a menu ignores taps until its fade ends: 125 ms as it opens, 85 ms as it closes.
// JSKIT's own defaults for those components stay; only their transition goes.
function menuAndDialogMotion(defaults) {
  if (!hasWindowFunction("matchMedia") || !window.matchMedia("(prefers-reduced-motion: reduce)").matches) return defaults;
  return {
    ...defaults,
    ...Object.fromEntries(["VMenu", "VSelect", "VAutocomplete", "VCombobox", "VDialog"].map((name) => [name, { ...defaults?.[name], transition: false }]))
  };
}

// Exact Material 3 from JSKIT: the md3 blueprint, both schemes from the seed, Material Symbols and JSKIT's
// component defaults. The person's Appearance choice (System unless they picked Light or Dark) selects the scheme.
const materialOptions = createMaterialVuetifyOptions(theme);
const vuetify = createVuetify({
  ...materialOptions,
  defaults: menuAndDialogMotion(materialOptions.defaults),
  theme: {
    ...materialOptions.theme,
    defaultTheme: readAppearance()
  }
});
const pinia = createPinia();
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      refetchOnReconnect: refetchOnBrowserReconnect,
      retry: shouldRetryTransientQueryFailure,
      retryDelay: (attempt) => withRetryJitter(transientQueryRetryDelay(attempt))
    }
  }
});

void bootstrapClientShellApp({
  createApp,
  rootComponent: App,
  appConfig: config,
  appPlugins: [
    pinia,
    [VueQueryPlugin, { queryClient }],
    vuetify
  ],
  pinia,
  queryClient,
  router,
  bootClientModules: bootInstalledClientModules,
  surfaceRuntime,
  surfaceMode,
  env: import.meta.env,
  fallbackRoute
}).catch((error) => {
  console.error("Failed to bootstrap client app.", error);
  const status = document.getElementById("startup-status");
  if (status) {
    status.textContent = "Vibe64 could not open. Reload the page to try again.";
  }
  // The loading screen then offers its reload at once (index.html).
  const shell = document.getElementById("startup-shell");
  if (shell) {
    shell.dataset.startup = "failed";
  }
});
