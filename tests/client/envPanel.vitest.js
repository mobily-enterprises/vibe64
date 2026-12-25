import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "@vue/compiler-sfc";
import { ref } from "vue";

// Each command a settings composable makes, with the options it was made with.
const commands = vi.hoisted(() => []);
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => {
    const command = { isRunning: false, options, run: vi.fn(async () => ({ ok: true })) };
    commands.push(command);
    return command;
  }
}));

import { useVibe64DevelopmentDatabaseSettings } from "../../src/composables/useVibe64DevelopmentDatabaseSettings.js";
import { DEVELOPMENT_DATABASE_ENDPOINT, VIBE64_DEVELOPMENT_DATABASE_API_SUFFIX } from "../../src/lib/studioGateApi.js";

// Files are read from public's own root, whatever directory the run starts in.
const publicFile = (file) => fileURLToPath(new URL(`../../${file}`, import.meta.url));

function componentSource(file) {
  const source = readFileSync(publicFile(file), "utf8");
  const parsed = parse(source, { filename: file });
  expect(parsed.errors).toEqual([]);
  return source;
}

describe("Env panel", () => {
  it("is titled Development Env, with no lone tab, and offers a related slot under its header", () => {
    const source = componentSource("src/components/studio/EnvPanel.vue");
    const { descriptor } = parse(source);
    const markup = descriptor.template.content;

    expect(markup).toContain('title="Development Env"');
    expect(markup).toContain("description=\"Values supplied to this project's Preview and other development processes.\"");
    // One Env set is shown, so no tab row suggests others; a host links to its other sets through the slot.
    expect(markup).not.toContain("<v-tabs");
    expect(markup).not.toContain("<v-tab");
    expect(markup).not.toMatch(/name="tabs?"|name="tab-panel"|name="tab-actions"/u);
    expect(markup).toMatch(/<\/Vibe64DashboardPageHeader>\s+(?:<!--[^]*?-->\s+)?<slot name="related" \/>/u);
    expect(markup).not.toMatch(/Staging|Production/u);
  });

  it("is the page its guide describes: Development Env, with no tab to select and Secret ticked from the start", () => {
    const guide = readFileSync(publicFile("docs/colleague-usage/development-env.md"), "utf8").replace(/\s+/gu, " ");

    expect(guide).toContain("Open the project's **Development Env** (Dashboard > **Dev Env**). Enter the variable name and value");
    expect(guide).toContain("**Secret** is ticked from the start");
    expect(guide).toContain("beside **Refresh** at the top of **Development Env**");
    expect(guide).not.toMatch(/select \*\*Development\*\*|\*\*Env\*\* view|top of \*\*Env\*\*|appears in \*\*Env\*\*/u);
  });

  it("confirms before removing a user-owned Env value", () => {
    const source = componentSource("src/components/studio/EnvPanel.vue");

    expect(source).toContain("Remove Env value?");
    expect(source).toContain('@remove-record="requestRemoveRecord"');
    expect(source).toContain("async function confirmRemoveRecord()");
    expect(source).toMatch(/\[record\.key\]:\s*\{\s*remove:\s*true/u);
    // The dialog's Remove says Removing… while it runs and Cancel waits: envPanelRemoveConfirm.vitest.js renders that.
    expect(parse(source).descriptor.template.content).not.toMatch(/<v-btn[^>]*?:loading=/u);
  });

  it("drops a final line ending from the added value, as the agent's env set does", () => {
    const source = componentSource("src/components/studio/EnvPanel.vue");

    expect(source).toContain("value: envValueWithoutFinalLineEnding(newValue.value.value)");
  });

  it("keeps managed database lifetime separate from application Env", () => {
    const envSource = componentSource("src/components/studio/EnvPanel.vue");
    const settingsSource = componentSource("src/components/studio/ProjectSettingsPanel.vue");

    expect(envSource).not.toContain("Development database");
    expect(settingsSource).toContain("A separate database for each session");
    expect(settingsSource).toContain("One database shared by this project");
    expect(settingsSource).toContain("Data and schema changes will be visible to every project session and remain");
    expect(settingsSource).toContain("after a session is archived.");
    // The settings page rereads its choice when a session's summary says it changed (the event's rule is
    // vibe64SessionSummary.vitest.js's projectSettingsSummaryReads).
    expect(settingsSource).toContain("event: VIBE64_SESSION_SUMMARY_CHANGED_EVENT");
    expect(settingsSource).toContain("matches: (event) => anyRead(projectSettingsSummaryReads(event, settingsScope.value))");
    expect(settingsSource).toContain("void resource.reload()");
    expect(settingsSource).not.toContain("NO_WORKTREE_DB");
  });

  it("saves a changed development database choice to its own endpoint, then rereads the settings, even when refused", async () => {
    const reload = vi.fn(async () => {});
    // Only the owner changes the choice (canEdit, Security pass 800d6daca); a non-owner's change is never sent.
    const data = ref({ developmentDatabase: { managed: true, canChange: true, canEdit: false, scope: "session",
      allowSharedDatabaseSessions: false, options: { session: { available: true }, project: { available: true } } } });
    const settings = useVibe64DevelopmentDatabaseSettings({ resource: { data, reload } });
    const save = commands.find((command) => command.options.apiSuffix === VIBE64_DEVELOPMENT_DATABASE_API_SUFFIX);
    expect(save.options.buildCommandOptions()).toEqual({ method: "PUT", path: DEVELOPMENT_DATABASE_ENDPOINT });
    expect(save.options.buildRawPayload(null, { context: { scope: "project", allowSharedDatabaseSessions: true } }))
      .toEqual({ scope: "project", allowSharedDatabaseSessions: true });

    // Nothing changed: nothing is sent.
    await settings.saveDatabase();
    expect(save.run).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    settings.scopeDraft.value = "project";
    settings.sharedSessionsDraft.value = true;
    await settings.saveDatabase();
    expect(save.run).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    data.value.developmentDatabase.canEdit = true;
    await settings.saveDatabase();
    expect(save.run).toHaveBeenCalledWith({ scope: "project", allowSharedDatabaseSessions: true });
    expect(reload).toHaveBeenCalledTimes(1);

    save.run.mockRejectedValueOnce(new Error("The database is in use."));
    await settings.saveDatabase();
    expect(save.run).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("keeps personal identity, source collaboration, and prompt suggestions in their correct scopes", () => {
    const source = componentSource("src/components/studio/ProjectSettingsPanel.vue");

    expect(source).toContain("genesis/collaboration.md");
    expect(source).toContain("Set your Vibe64 name");
    expect(source).toContain('section: "profile"');
    expect(source).toContain('label="Tone"');
    expect(source).toContain('label="Response length"');
    expect(source).toContain('label="Experience level"');
    expect(source).toContain('label="Explanation style"');
    expect(source).toContain('label="Suggest useful next prompts"');
    expect(source).toContain("Anyone who can");
    expect(source).toContain("instructions in an active Codex conversation stay as they are.");
    expect(source).toContain("This Vibe64 setting does not change your AI's instructions.");
    expect(source).toContain('{{ collaborationSaving ? "Saving…" : "Save collaboration" }}');
    expect(source).toContain('{{ promptHintsSaving ? "Saving…" : "Save prompt suggestions" }}');
    expect(source).not.toContain(':loading="collaborationSaving"');
  });

  it("lists the values as one dense Material 3 list, not a table or a card per value", () => {
    const source = componentSource("src/components/studio/RuntimeConfigRecordsTable.vue");
    const markup = parse(source).descriptor.template.content;

    expect(markup).not.toMatch(/<v-table|<table|<th>/u);
    expect(markup).toMatch(/<ul class="runtime-config-records-table">\s+<li\s+v-for="record in records"/u);
    expect(markup).toContain('<span class="runtime-config-records-table__name text-body-medium">{{ record.key }}</span>');
    expect(source).toMatch(/\.runtime-config-records-table \{[^}]*background: rgb\(var\(--v-theme-surface-container\)\);/u);
    expect(source).toMatch(/\.runtime-config-records-table__row \+ \.runtime-config-records-table__row \{[^}]*border-top: 1px solid rgb\(var\(--v-theme-outline-variant\)\);/u);
  });

  it("reveals every present secret through the shared record view, pending on its own row", () => {
    const panel = componentSource("src/components/studio/EnvPanel.vue");
    const table = componentSource("src/components/studio/RuntimeConfigRecordsTable.vue");

    expect(panel).toContain("secret-reveal-enabled");
    expect(panel).toContain(':secret-reveal-busy-key="secretRevealBusyKey"');
    expect(panel).toContain('@reveal-secret="revealSecret"');
    expect(table).toMatch(/v-if="secretRevealable\(record\)"\s+v-pending="secretRevealBusyKey === record\.key"\s+:aria-label="secretVisibilityLabel\(record\)"\s+:disabled="Boolean\(secretRevealBusyKey\) && secretRevealBusyKey !== record\.key"/u);
    // A present secret the person may reveal, never one filled from a saved value.
    expect(table).toContain("return props.secretRevealEnabled && record.secret === true && record.valuePresent === true && !recordIsSavedEnvValue(record);");
    expect(table).not.toContain(":loading=");
  });

  it("keeps the dashboard rail compact", () => {
    const source = componentSource("src/components/SectionContainerShell.vue");

    expect(source).toContain("grid-template-columns: minmax(10rem, 11.5rem) minmax(0, 1fr)");
    expect(source).toContain("padding-left: 0.75rem");
  });
});
