import { onBeforeUnmount, onMounted } from "vue";
import { pauseAnimationsWhileHidden } from "@/lib/vibe64HiddenTabAnimationPause.js";

/** Pauses every animation while the app's tab is hidden, for as long as the calling component is mounted. */
function useVibe64HiddenTabAnimationPause() {
  let stop = () => {};
  onMounted(() => {
    stop = pauseAnimationsWhileHidden();
  });
  onBeforeUnmount(() => stop());
}

export { useVibe64HiddenTabAnimationPause };
