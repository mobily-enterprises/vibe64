import { onScopeDispose, ref } from "vue";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/**
 * Whether the person asks for less motion, kept current while they change it.
 * @returns {import("vue").Ref<boolean>}
 */
function useReducedMotion() {
  // readable-check: allow optional-call - platform object: matchMedia exists only in a browser; a server render has none
  const query = globalThis.matchMedia?.(REDUCED_MOTION);
  const reduced = ref(Boolean(query?.matches));
  if (!query) return reduced;
  const note = (event) => { reduced.value = event.matches; };
  query.addEventListener("change", note);
  onScopeDispose(() => query.removeEventListener("change", note));
  return reduced;
}

export { useReducedMotion };
