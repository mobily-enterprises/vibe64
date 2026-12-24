import { followMediaQuery } from "./browser.js";

// With the device's reduced-motion setting, menus, selects and dialogs open and close at once, as the rest of the
// app's transitions do (src/styles/vibe64-m3.css). Vuetify still fades them from JavaScript then, which no stylesheet
// can end, and a menu ignores taps until its fade ends: 125 ms as it opens, 85 ms as it closes. Vuetify's own
// defaults for those components stay; only their transition goes, and it comes back when the setting is turned off.
const FADING_COMPONENTS = Object.freeze(["VMenu", "VSelect", "VAutocomplete", "VCombobox", "VDialog"]);

/**
 * Follows the device's reduced-motion setting in Vuetify's defaults, now and whenever it changes, as the stylesheet's
 * reduced-motion rule does; returns the function that stops following it.
 * @param {import("vue").Ref<Record<string, object>>} vuetifyDefaults the defaults Vuetify built (`vuetify.defaults`)
 * @returns {() => void}
 */
function followReducedMotionMenus(vuetifyDefaults) {
  const defaults = vuetifyDefaults.value;
  const reduced = {
    ...defaults,
    ...Object.fromEntries(FADING_COMPONENTS.map((name) => [name, { ...defaults?.[name], transition: false }]))
  };
  return followMediaQuery("(prefers-reduced-motion: reduce)", (reduce) => {
    vuetifyDefaults.value = reduce ? reduced : defaults;
  });
}

export { followReducedMotionMenus };
