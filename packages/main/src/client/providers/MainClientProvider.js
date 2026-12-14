import { defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import MenuLinkItem from "/src/components/menus/MenuLinkItem.vue";
import SurfaceAwareMenuLinkItem from "/src/components/menus/SurfaceAwareMenuLinkItem.vue";
import TabLinkItem from "/src/components/menus/TabLinkItem.vue";
import TopActionLinkItem from "/src/components/menus/TopActionLinkItem.vue";
import Vibe64ActiveSessionNavItem from "/src/components/studio/Vibe64ActiveSessionNavItem.vue";
import {
  attachVibe64RealtimeQueryRecovery
} from "../vibe64RealtimeQueries.js";
import { attachVibe64RealtimeLiveness } from "../vibe64RealtimeLiveness.js";

const detachRealtimeByRealtime = new WeakMap();

const MainClientProvider = defineProvider({
  id: "local.main.client",
  requires: {
    components: "client.components",
    queryClient: "client.query",
    realtime: "client.realtime"
  },
  setup({ components, queryClient, realtime }) {
    components.register("local.main.ui.menu-link-item", MenuLinkItem);
    components.register("local.main.ui.surface-aware-menu-link-item", SurfaceAwareMenuLinkItem);
    components.register("local.main.ui.tab-link-item", TabLinkItem);
    components.register("local.main.ui.top-action-link-item", TopActionLinkItem);
    components.register("local.main.vibe64.active-session-nav-item", Vibe64ActiveSessionNavItem);
    const detachQueryRecovery = attachVibe64RealtimeQueryRecovery({ queryClient, realtime });
    const detachLiveness = attachVibe64RealtimeLiveness({ realtime });
    detachRealtimeByRealtime.set(realtime, () => {
      detachQueryRecovery();
      detachLiveness();
    });
  },
  // Setup always attaches the query recovery and the liveness check, so shutdown always detaches them.
  shutdown({ realtime }) {
    detachRealtimeByRealtime.get(realtime)();
    detachRealtimeByRealtime.delete(realtime);
  }
});

export {
  MainClientProvider
};
