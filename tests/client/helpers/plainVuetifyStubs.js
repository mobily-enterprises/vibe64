// Plain stand-ins for the few Vuetify components a menu's template uses, so a test renders the component's own template
// to a string (a menu's content too, which Vuetify teleports and shows only when open) and reads what a person would see.
// A test replaces each Vuetify module its component imports with `vi.mock("vuetify/components/<Name>", ...)`, handing
// out these stand-ins (the factory imports this file), then renders with `renderToHtml`.
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "vue/server-renderer";

const element = (tag) => defineComponent({
  inheritAttrs: true,
  render() {
    return h(tag, {}, this.$slots.default?.());
  }
});

// A title and a subtitle as text, `<b>` and `<i>`.
const item = (tag) => defineComponent({
  inheritAttrs: true,
  props: { subtitle: { default: "", type: String }, title: { default: "", type: String } },
  render() {
    return h(tag, {}, [h("b", {}, this.title), h("i", {}, this.subtitle), this.$slots.default?.()]);
  }
});

const stubs = Object.freeze({
  VAlert: element("aside"),
  VBtn: element("button"),
  VCard: element("section"),
  VCardActions: element("footer"),
  VCardItem: item("header"),
  VCardText: element("div"),
  VIcon: element("span"),
  VList: element("ul"),
  VListItem: item("li"),
  // The activator and the content, always shown.
  VMenu: defineComponent({
    render() {
      return h("div", { class: "menu" }, [
        h("div", { class: "activator" }, this.$slots.activator?.({ props: {} })),
        h("div", { class: "content" }, this.$slots.default?.())
      ]);
    }
  })
});

/**
 * Renders a component to HTML.
 * @param {object} component
 * @param {Record<string, unknown>} [props]
 */
function renderToHtml(component, props = {}) {
  return renderToString(createSSRApp({ render: () => h(component, props) }));
}

export { renderToHtml, stubs };
