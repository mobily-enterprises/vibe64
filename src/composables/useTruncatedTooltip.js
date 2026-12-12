import { computed, onScopeDispose, ref, shallowRef, toValue, watch } from "vue";

// How long a finger rests on a cut label before its tooltip shows, and how long the tooltip stays once it lifts:
// Material 3's plain tooltip on a touch screen, which shows on a long press, never on a tap.
const LONG_PRESS_MS = 500;
const LINGER_MS = 1500;

/**
 * A label cut with an ellipsis where it runs out of width (one line) or of lines (a line clamp), and the Material 3
 * plain tooltip (v-tooltip) that shows the whole of it: on hover, and on keyboard focus, which the label takes only
 * while it is cut; on a touch screen on a long press, never on a tap, since the mouse events a tap sends after it are
 * no hover. A label shown whole opens nothing. Its text stays whole in the page, cut only on screen, so screen readers read all of it.
 *
 * Bind `activatorProps(props)` on the label in place of the tooltip's activator props, `on` as its listeners, `open` as
 * the tooltip's model and `request` as its update:model-value.
 * @param {() => string} text the label's text, measured again whenever it changes
 */
function useTruncatedTooltip(text) {
  const element = shallowRef(null);
  const truncated = ref(false);
  const open = ref(false);
  // The pointer that last pressed or entered the label: a touch's mouse events open nothing.
  let touch = false;
  let press = 0;
  let linger = 0;

  // Whether the label has keyboard focus: it stays focusable (focusable) until focus leaves it, even once it is no
  // longer cut (a wider column, a new text), so focus never falls to the page.
  const focused = ref(false);
  const focusable = computed(() => truncated.value || focused.value);

  function measure() {
    const label = element.value;
    truncated.value = Boolean(label) && (label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight);
    // A label shown whole keeps no tooltip open.
    if (!truncated.value) open.value = false;
  }

  /** Vuetify's hover and focus ask the tooltip to open or close. */
  function request(value) {
    if (!value) {
      open.value = false;
      return;
    }
    measure();
    // Cut means measured, so the label is there.
    if (!truncated.value || touch && !element.value.matches(":focus-visible")) return;
    open.value = true;
  }

  function endPress() {
    clearTimeout(press);
    press = 0;
  }

  const on = {
    focusin() {
      focused.value = true;
    },
    focusout() {
      focused.value = false;
    },
    pointerenter(event) {
      if (event.pointerType !== "touch") touch = false;
    },
    pointerdown(event) {
      touch = event.pointerType === "touch";
      endPress();
      if (!touch) return;
      press = setTimeout(() => {
        press = 0;
        measure();
        if (!truncated.value) return;
        clearTimeout(linger);
        open.value = true;
      }, LONG_PRESS_MS);
    },
    pointerup() {
      endPress();
      if (!touch || !open.value) return;
      clearTimeout(linger);
      linger = setTimeout(() => {
        open.value = false;
      }, LINGER_MS);
    },
    // A finger that moves on (a scroll) or that the browser takes over shows nothing.
    pointercancel: endPress,
    // The long press is the tooltip's, not the browser's text menu.
    contextmenu(event) {
      if (touch) event.preventDefault();
    }
  };

  // Vuetify's activator props carry its own ref to the label, which places the tooltip; the label is measured through
  // that same ref, which then fills both (a ref of the label's own would replace Vuetify's).
  let vuetifyRef = null;
  let bothRefs = null;
  function activatorProps(props) {
    if (props.ref !== vuetifyRef) {
      const own = props.ref;
      vuetifyRef = own;
      bothRefs = (label) => {
        own(label);
        element.value = label;
      };
    }
    return { ...props, ref: bothRefs };
  }

  // Measured again when the label's width or its text changes.
  watch(element, (label, _previous, onCleanup) => {
    measure();
    if (!label || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(label);
    onCleanup(() => observer.disconnect());
  }, { flush: "post" });
  watch(() => toValue(text), measure, { flush: "post" });
  onScopeDispose(() => {
    endPress();
    clearTimeout(linger);
  });

  return { element, truncated, focusable, open, request, measure, on, activatorProps };
}

export { useTruncatedTooltip };
