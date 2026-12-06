import { onScopeDispose, ref, watch } from "vue";

const SPINNER_LIMIT_MS = 10_000;

/**
 * Whether a spinner for some work should spin: from the moment the work starts, for at most `ms`. Work that
 * lasts longer shows a still icon instead, so an indeterminate spinner never animates for as long as a
 * connection stays lost.
 * @param {() => boolean} working
 * @param {{ ms?: number }} [options]
 */
function useVibe64BoundedSpinner(working, { ms = SPINNER_LIMIT_MS } = {}) {
  const spinning = ref(false);
  let timer = null;
  function stopTimer() {
    clearTimeout(timer);
    timer = null;
  }
  watch(() => Boolean(working()), (active) => {
    stopTimer();
    spinning.value = active;
    if (active) {
      timer = setTimeout(() => {
        timer = null;
        spinning.value = false;
      }, ms);
    }
  }, { immediate: true });
  onScopeDispose(stopTimer);
  return spinning;
}

export { useVibe64BoundedSpinner };
