import { toRaw } from "vue";
import { createVuetify } from "vuetify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { followReducedMotionMenus } from "../../src/lib/reducedMotionMenus.js";

// With the device's reduced-motion setting, Vuetify's menus, selects and dialogs open without their JavaScript fade,
// and they follow the setting as it changes, as the stylesheet's reduced-motion rule does, without a reload.

const FADING = ["VMenu", "VSelect", "VAutocomplete", "VCombobox", "VDialog"];

/** The device's reduced-motion query as the browser answers matchMedia, which the person can change at any time. */
function deviceMotion(reduce) {
  const media = Object.assign(new EventTarget(), { matches: reduce });
  vi.stubGlobal("window", { matchMedia: (query) => {
    expect(query).toBe("(prefers-reduced-motion: reduce)");
    return media;
  } });
  return {
    set(value) {
      media.matches = value;
      media.dispatchEvent(new Event("change"));
    }
  };
}

const transitions = (vuetify) => FADING.map((name) => vuetify.defaults.value[name]?.transition);

afterEach(() => vi.unstubAllGlobals());

describe("reduced motion for menus and dialogs", () => {
  it("drops the fade while the device asks for reduced motion, and brings it back when it stops", () => {
    const device = deviceMotion(false);
    // The defaults Vuetify builds: a blueprint's, with the app's own over them.
    const vuetify = createVuetify({ ssr: true, blueprint: { defaults: { VCard: { elevation: 0 } } },
      defaults: { VMenu: { location: "bottom" }, VBtn: { rounded: "pill" } } });
    const built = structuredClone(toRaw(vuetify.defaults.value));
    const stop = followReducedMotionMenus(vuetify.defaults);
    try {
      expect(transitions(vuetify)).toEqual(FADING.map(() => undefined));

      device.set(true);
      expect(transitions(vuetify)).toEqual(FADING.map(() => false));
      // Every other default stays, the blueprint's included.
      expect(vuetify.defaults.value.VMenu.location).toBe("bottom");
      expect(vuetify.defaults.value.VBtn).toEqual({ rounded: "pill" });
      expect(vuetify.defaults.value.VCard).toEqual({ elevation: 0 });

      device.set(false);
      expect(transitions(vuetify)).toEqual(FADING.map(() => undefined));
      expect(vuetify.defaults.value).toEqual(built);
    } finally {
      stop();
    }
  });

  it("opens without the fade from the first page when the device already asks for reduced motion", () => {
    deviceMotion(true);
    const vuetify = createVuetify({ ssr: true, defaults: {} });
    const stop = followReducedMotionMenus(vuetify.defaults);
    try {
      expect(transitions(vuetify)).toEqual(FADING.map(() => false));
    } finally {
      stop();
    }
  });
});
