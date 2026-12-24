import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@vue/compiler-sfc";
import { describe, expect, it } from "vitest";

// A field that takes a secret the person pastes (an API key, a token, a secret Env value) says
// autocomplete="new-password", so the browser never fills a saved sign-in's password into it, and each text field before
// it in its form says autocomplete="off" and has a name of its own, so the browser doesn't take it for that sign-in's user
// name. On 28 Nov 2026 Chrome filled a person's saved sign-in into a host's form for a deploy target's project and key, a
// user name into the project field and a password into the key field, both autocomplete="off", which Chrome ignores
// beside a password field: saving would have sent that password to the provider as the key. A pasted one-time code may
// say autocomplete="one-time-code", which keeps saved passwords out too. Only a field that asks for the person's own
// passphrase, which their password manager may fill, says autocomplete="current-password".
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SOURCE_FOLDERS = ["src", "packages"];
const SKIPPED_FOLDERS = new Set([".git", "dist", "node_modules"]);
// @vue/compiler-core's NodeTypes.
const ELEMENT = 1;
const ATTRIBUTE = 6;
const DIRECTIVE = 7;
const FIELD_TAGS = new Set(["input", "v-text-field", "VTextField"]);
const FORM_TAGS = new Set(["form", "v-form", "VForm"]);
const TEXT_TYPES = new Set(["email", "number", "tel", "text", "url"]);
const SECRET_AUTOCOMPLETE = new Set(["new-password", "one-time-code"]);
// The fields that ask for the person's own passphrase: "file: label".
const OWN_PASSPHRASES = new Set([
  "packages/vibe64-publishing/src/client/ConfirmPublishDialog.vue: Publishing keys passphrase",
  "packages/vibe64-publishing/src/client/PublishingAccountsPanel.vue: Passphrase",
  "packages/vibe64-publishing/src/client/ReleaseDialog.vue: Unlock publishing keys to check sign-ins"
]);

/** Every .vue file below a source folder, relative to the repository. */
function vueFilesIn(folder) {
  return readdirSync(path.join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const relative = path.posix.join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED_FOLDERS.has(entry.name) ? [] : vueFilesIn(relative);
    return entry.name.endsWith(".vue") ? [relative] : [];
  });
}

/** An element's attribute: { value } as written, { bound } for its bound expression, undefined without one. */
function attributeOf(element, name) {
  const prop = element.props.find((one) => (one.type === ATTRIBUTE && one.name === name)
    || (one.type === DIRECTIVE && one.name === "bind" && one.arg?.content === name));
  if (!prop) return undefined;
  return prop.type === ATTRIBUTE ? { value: prop.value?.content ?? "" } : { bound: prop.exp?.content ?? "" };
}

const directiveOf = (element, name) => element.props.find((one) => one.type === DIRECTIVE && one.name === name);
const shown = (attribute) => JSON.stringify(attribute?.value ?? attribute?.bound ?? null);
const isField = (element) => element.type === ELEMENT && FIELD_TAGS.has(element.tag);
const takesPassword = (element) => {
  const type = attributeOf(element, "type");
  return type?.value === "password" || /["']password["']/u.test(type?.bound ?? "");
};
// A field of typed text (Vuetify's default type), which the browser may take for a sign-in's user name.
const takesText = (element) => {
  const type = attributeOf(element, "type");
  return !type || "bound" in type || TEXT_TYPES.has(type.value);
};
const labelOf = (element) => {
  const label = attributeOf(element, "label");
  return label?.value ?? label?.bound ?? `v-model ${element.props.find((one) => one.name === "model")?.exp?.content}`;
};

function secretFieldProblem(file, field) {
  const autocomplete = attributeOf(field, "autocomplete");
  if (SECRET_AUTOCOMPLETE.has(autocomplete?.value) || /["']new-password["']/u.test(autocomplete?.bound ?? "")) return "";
  if (autocomplete?.value === "current-password" && OWN_PASSPHRASES.has(`${file}: ${labelOf(field)}`)) return "";
  return `${file}:${field.loc.start.line} ${labelOf(field)} takes a secret with autocomplete=${shown(autocomplete)}, not "new-password"`;
}

/**
 * Counts each password field below this node and keeps what it, or a text field before it in its form, says wrongly.
 * A browser groups fields by their <form>, and every field outside one into one more form, so `textBefore` holds the
 * text fields met so far in document order, wherever their parent: a new one starts only inside a form.
 */
function inspect(node, file, found, textBefore = []) {
  for (const child of (node.children ?? []).filter((one) => one.type === ELEMENT)) {
    if (isField(child) && takesPassword(child)) {
      found.secretFields += 1;
      found.problems.add(secretFieldProblem(file, child));
      for (const field of textBefore) found.problems.add(textFieldProblem(file, field, child));
      // One v-for field that can also take text renders the text fields before its own password field.
      if (directiveOf(child, "for") && takesText(child)) found.problems.add(repeatedFieldProblem(file, child));
    } else if (isField(child) && takesText(child)) {
      textBefore.push(child);
    }
    inspect(child, file, found, FORM_TAGS.has(child.tag) ? [] : textBefore);
  }
}

function textFieldProblem(file, field, secretField) {
  const autocomplete = attributeOf(field, "autocomplete");
  if (autocomplete?.value === "off" && attributeOf(field, "name")) return "";
  return `${file}:${field.loc.start.line} ${labelOf(field)}, before ${labelOf(secretField)}, has autocomplete=`
    + `${shown(autocomplete)} and name=${shown(attributeOf(field, "name"))}, not "off" and a name of its own`;
}

function repeatedFieldProblem(file, field) {
  const autocomplete = attributeOf(field, "autocomplete");
  const name = attributeOf(field, "name");
  if (/["']off["']/u.test(autocomplete?.bound ?? "") && name?.bound) return "";
  return `${file}:${field.loc.start.line} ${labelOf(field)} repeats text fields before its password field with autocomplete=`
    + `${shown(autocomplete)} and name=${shown(name)}, not "off" for text and a bound name of each field's own`;
}

describe("Secret fields", () => {
  it("no saved sign-in fills a field that takes a pasted secret, nor the text field before it", () => {
    const files = SOURCE_FOLDERS.flatMap(vueFilesIn).sort();
    expect(files).toContain("src/components/studio/EnvPanel.vue");
    const found = { problems: new Set(), secretFields: 0 };
    for (const file of files) {
      const { descriptor } = parse(readFileSync(path.join(ROOT, file), "utf8"), { filename: file });
      if (descriptor.template?.ast) inspect(descriptor.template.ast, file, found);
    }
    found.problems.delete("");
    expect(found.secretFields).toBeGreaterThanOrEqual(15);
    expect([...found.problems]).toEqual([]);
  });
});
