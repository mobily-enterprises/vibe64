// The addresses of this computer that the extension's manifest lets an editor's page reach it from (its
// externally_connectable matches), written once: browserExtension.unit.test.js proves the manifest says exactly this, and
// the pack and download tests expect the same list at the start of every package they make.
export const LOCAL_EDITOR_MATCHES = Object.freeze(["http://localhost/*", "http://127.0.0.1/*"]);
