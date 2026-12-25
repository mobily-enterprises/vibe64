<route lang="json">
{
  "meta": {
    "jskit": {
      "surface": "app"
    }
  }
}
</route>

<script setup>
import { computed, inject, provide } from "vue";
import { useVibe64Accounts } from "@local/vibe64-accounts/client";
import { BrowserLoanBanner, BrowserLoanSwitch, useBrowserLoan } from "@local/vibe64-browser-loan/client";
import StudioAppShellLayout from "@/components/StudioAppShellLayout.vue";
import { RouterView, useRoute } from "vue-router";
import ShellPageTitle from "@jskit-ai/shell-web/client/components/ShellPageTitle";
import { useShellPageTitle } from "@jskit-ai/shell-web/client/composables/useShellPageTitle";
import ProjectSelectionGate from "@/components/studio/ProjectSelectionGate.vue";
import Vibe64AuthSettingsButton from "@/components/studio/Vibe64AuthSettingsButton.vue";
import Vibe64LocalRemoteControls from "@/components/studio/repository/Vibe64LocalRemoteControls.vue";
import Vibe64SessionPanel from "@/components/studio/Vibe64SessionPanel.vue";
import Vibe64LearningStage from "@/components/learning/Vibe64LearningStage.vue";
import Vibe64NoProjectPane from "@/components/learning/Vibe64NoProjectPane.vue";
import Vibe64LearningCoursesItem from "@/components/learning/Vibe64LearningCoursesItem.vue";
import Vibe64ProjectPaneControls from "@/components/studio/Vibe64ProjectPaneControls.vue";
import { useVibe64AppPage } from "@/composables/useVibe64AppPage.js";
import { selectedSessionIdFromRoute } from "@/composables/useVibe64SessionSelection.js";
import { projectDisplayName, projectSubtitle } from "@/lib/vibe64PracticeProjectName.js";
import { VIBE64_WELCOME_NAME_KEY } from "@/lib/vibe64WelcomeName.js";

const githubActorHostId = "studio-home-shell-github-actor";
const githubActorTeleportTarget = `#${githubActorHostId}`;

const {
  chatCollapsed,
  chatColumnVisible,
  chatToggleIcon,
  chatToggleTitle,
  dashboardRouteActive,
  emptySection,
  handleProjectSelectionDeleted,
  handleProjectSelectionError,
  handleProjectSelectionMissing,
  handleProjectSelectionReady,
  learnMode,
  lessonToggleVisible,
  mobilePaneSwipeEnabled,
  mobileProjectAction,
  mobileProjectActionVisible,
  openProject,
  pageError,
  projectClosedNotice,
  projectReopening,
  reopenProject,
  previewToolbarHostId,
  previewToolbarHostVisible,
  previewToolbarTeleportTarget,
  usageRecordingHostId,
  usageRecordingStripHostId,
  usageRecordingTeleportTarget,
  projectLoadError,
  projectPane,
  projectPaneNavigationVisible,
  projectRuntimeError,
  projectRuntimeReady,
  projectSlug,
  projectTabs,
  retryProjectRuntime,
  selectEmptySection,
  selectProjectPane,
  setChatCollapsed,
  showProjectPane,
  switcherProjects,
  projectTitle
} = useVibe64AppPage();

// The whole workspace (chat, Preview and the Dashboard's pages) carries the project's name as its title.
useShellPageTitle(() => projectTitle.value || "Project");

// The page's one account status: the account settings in its app bar show it, and its sessions greet the person by
// its personal profile's name, unless a host names the person itself (VIBE64_WELCOME_NAME_KEY). A page load reads
// it once.
const accounts = useVibe64Accounts();
/** @type {import("vue").Ref<string | undefined>} */
const welcomeName = inject(VIBE64_WELCOME_NAME_KEY,
  () => computed(() => accounts.status.value?.personalProfile?.preferredName), true);
provide(VIBE64_WELCOME_NAME_KEY, welcomeName);

// The browser lent to the session shown (the address's ?session=): its banner for everyone who opens it, and the
// switch for the person the server lets lend.
const route = useRoute();
const browserLoan = useBrowserLoan({ projectSlug, sessionId: computed(() => selectedSessionIdFromRoute(route)) });
</script>

<template>
  <StudioAppShellLayout
    :chat-collapsed="chatCollapsed"
    :mobile-pane-swipe-enabled="mobilePaneSwipeEnabled"
    @update:chat-collapsed="setChatCollapsed"
  >
    <template #top-left>
      <div
        class="studio-home-shell-heading"
        :class="{ 'studio-home-shell-heading--chat-collapsed': chatCollapsed }"
      >
        <div class="studio-home-shell-title-area">
          <div class="studio-home-shell-project-name">
            <!-- The project's name is the page's title, the bar's one h1, and also the Switch project menu's button. -->
            <ShellPageTitle class="studio-home-shell-project-title">
              <template #default="{ title }">
                <v-menu location="bottom start">
                  <template #activator="{ props: menuProps }">
                    <v-btn
                      class="studio-home-shell-project-selector"
                      :disabled="!projectSlug && !learnMode"
                      append-icon="$expand"
                      color="on-surface"
                      variant="text"
                      v-bind="menuProps"
                      :title="projectSlug && projectTitle !== projectSlug ? `Switch project: ${projectTitle} (${projectSlug})` : 'Switch project'"
                    >
                      {{ title }}
                    </v-btn>
                  </template>
                  <v-list density="compact" min-width="240">
                    <Vibe64LearningCoursesItem />
                    <v-list-item
                      v-for="project in switcherProjects"
                      :key="project.slug"
                      :active="project.slug === projectSlug"
                      :title="projectDisplayName(project)"
                      :subtitle="projectSubtitle(project)"
                      @click="openProject(project)"
                    />
                    <v-list-item
                      v-if="switcherProjects.length === 0 && !learnMode"
                      :subtitle="projectLoadError || 'No open projects found.'"
                      title="Projects"
                    />
                  </v-list>
                </v-menu>
              </template>
            </ShellPageTitle>
          </div>
          <div
            id="studio-home-shell-create-session"
            class="studio-home-shell-create-session-host"
          />
          <div
            id="studio-home-shell-local-remotes"
            class="studio-home-shell-local-remotes-host"
          />
          <div
            :id="githubActorHostId"
            class="studio-home-shell-github-actor-host"
          />
        </div>

        <Vibe64ProjectPaneControls
          :chat-collapsed="chatCollapsed"
          :chat-column-visible="chatColumnVisible"
          :chat-toggle-icon="chatToggleIcon"
          :chat-toggle-title="chatToggleTitle"
          :lesson-toggle-visible="lessonToggleVisible"
          :mobile-project-action="mobileProjectAction"
          :mobile-project-action-visible="mobileProjectActionVisible"
          :preview-toolbar-host-id="previewToolbarHostId"
          :preview-toolbar-host-visible="previewToolbarHostVisible"
          :project-pane="projectPane"
          :project-pane-navigation-visible="projectPaneNavigationVisible"
          :project-slug="projectSlug"
          :project-tabs="projectTabs"
          :usage-recording-host-id="usageRecordingHostId"
          @select-pane="selectProjectPane"
          @update:chat-collapsed="setChatCollapsed"
        />
      </div>
    </template>
    <template #top-right>
      <BrowserLoanSwitch :browser-loan="browserLoan" />
      <Vibe64AuthSettingsButton :accounts="accounts" />
    </template>
    <!-- A phone's recording indicator: a strip below the header, which keeps
         its room for the pane controls. -->
    <div
      v-if="projectSlug"
      :id="usageRecordingStripHostId"
      class="studio-home-shell-usage-recording-strip"
    />
    <section class="generated-ui-screen generated-ui-screen--studio studio-screen d-flex flex-column ga-3">
      <BrowserLoanBanner :browser-loan="browserLoan" />
      <!-- Notices float over the top of the workspace: when one comes or goes, nothing under the person's pointer moves. -->
      <div
        v-if="pageError || projectClosedNotice"
        class="studio-screen__notices"
      >
        <v-alert
          v-if="pageError"
          type="error"
          variant="tonal"
          border="start"
          class="studio-screen__alert"
        >
          {{ pageError }}
        </v-alert>
        <v-alert
          v-if="projectClosedNotice"
          type="info"
          variant="tonal"
          border="start"
          class="studio-screen__alert"
          data-testid="vibe64-project-closed-notice"
        >
          {{ projectClosedNotice }}
          <template #append>
            <v-btn variant="text" :loading="projectReopening" @click="reopenProject">Reopen</v-btn>
          </template>
        </v-alert>
      </div>

      <!-- The current lesson's steps, in Learn mode. -->
      <Vibe64LearningStage />
      <!-- No slug: Learn mode without a practice project (/app/learning). -->
      <Vibe64NoProjectPane
        v-if="!projectSlug"
        :chat-collapsed="chatCollapsed"
        :project-pane="projectPane"
        :section="emptySection"
        @select="selectEmptySection"
      />
      <div v-else class="studio-screen__gate-scroll">
        <ProjectSelectionGate
          :runtime-ready="projectRuntimeReady"
          :runtime-error="projectRuntimeError"
          @retry-runtime="retryProjectRuntime"
          :key="projectSlug"
          scope-selection-to-current-project
          @error="handleProjectSelectionError"
          @deleted="handleProjectSelectionDeleted"
          @missing="handleProjectSelectionMissing"
          @ready="handleProjectSelectionReady"
        >
          <template #default="projectSelectionSlotProps">
            <Teleport
              v-if="projectSelectionSlotProps?.projectSelection?.currentProject?.repositoryMode === 'local_source'"
              to="#studio-home-shell-local-remotes"
              defer
            >
              <Vibe64LocalRemoteControls
                :project="projectSelectionSlotProps.projectSelection.currentProject"
              />
            </Teleport>
            <Vibe64SessionPanel
              :chat-collapsed="chatCollapsed"
              create-session-teleport-target="#studio-home-shell-create-session"
              :github-actor-teleport-target="githubActorTeleportTarget"
              :project-context="projectSelectionSlotProps?.projectSelection?.currentProject || {}"
              :preview-toolbar-teleport-target="previewToolbarTeleportTarget"
              :project-pane="projectPane"
              :usage-recording-teleport-target="usageRecordingTeleportTarget"
              @chat-attention="setChatCollapsed(false)"
              @project-attention="showProjectPane"
            >
              <template #dashboard="dashboardSlotProps">
                <RouterView
                  v-if="dashboardRouteActive"
                  :dashboard-context="dashboardSlotProps?.dashboardContext || {}"
                />
              </template>
            </Vibe64SessionPanel>
          </template>
        </ProjectSelectionGate>
      </div>
    </section>
  </StudioAppShellLayout>
</template>

<style scoped>
:global(body.studio-home-shell-active) {
  --studio-home-chat-column-width: 32rem;
  --studio-home-project-gap: 0.75rem;
  /* Shared studio control roles, mapped onto the Material 3 tokens. */
  --studio-control-bg: rgb(var(--v-theme-surface));
  --studio-control-rest-bg: rgb(var(--v-theme-surface-container-high));
  --studio-control-active-bg: rgb(var(--v-theme-secondary-container));
  --studio-control-border: rgb(var(--v-theme-outline-variant));
  --studio-control-border-strong: rgb(var(--v-theme-outline));
  --studio-control-text: rgb(var(--v-theme-on-surface));
  --studio-control-muted-text: rgb(var(--v-theme-on-surface-variant));
  --studio-control-radius: var(--v64-shape-md);
}

.generated-ui-screen {
  --generated-ui-screen-title-size: clamp(1.2rem, 1.7vw, 1.55rem);
  --generated-ui-screen-panel-padding: 0;
}

.studio-screen {
  flex: 1 1 auto;
  height: 100%;
  margin-inline: 0;
  max-width: none;
  min-height: 0;
  overflow: hidden;
  position: relative;
  width: 100%;
}

.studio-screen__notices {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  inset-block-start: 0.5rem;
  inset-inline: 0.5rem;
  pointer-events: none;
  position: absolute;
  z-index: 4;
}

.studio-screen__alert {
  background: rgb(var(--v-theme-surface));
  box-shadow: var(--v64-elevation-2);
  pointer-events: auto;
}

.studio-screen__panel {
  padding: var(--generated-ui-screen-panel-padding);
}

.studio-screen__gate-scroll {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.studio-screen__gate-scroll :deep(.project-selection-gate) {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
}

.studio-screen__gate-scroll :deep(.project-selection-gate .studio-ai-sessions) {
  flex: 1 1 auto;
  min-height: 0;
}

/* The heading takes the bar's room left of the account/Colleague buttons.
   Its title area lines up with the chat column and gives way first when the
   bar is short of room (a lesson's L plate, Preview's controls, the Set up AI
   pill); then Preview's address shortens. On a bar still too narrow the
   heading is clipped, so nothing overlaps the account/Colleague buttons or
   runs past the right edge. */
.studio-home-shell-heading {
  align-items: center;
  display: flex;
  flex: 1 1 auto;
  gap: var(--studio-home-project-gap);
  min-width: 0;
  overflow-x: clip;
  overflow-clip-margin: 4px;
}

.studio-home-shell-title-area {
  align-items: center;
  display: flex;
  flex: 0 1000 var(--studio-home-chat-column-width);
  gap: 0.42rem;
  min-width: 0;
  padding-left: 1rem;
}

.studio-home-shell-heading--chat-collapsed .studio-home-shell-title-area {
  flex-basis: auto;
}

/* Desktop: the project controls (the chat toggle, then the pane switch) start
   where the chat column ends, whatever sits beside the project name. */
@media (min-width: 981px) {
  .studio-home-shell-heading:not(.studio-home-shell-heading--chat-collapsed) .studio-home-shell-title-area {
    flex: 0 1000 auto;
    width: calc(var(--studio-home-chat-column-edge, var(--studio-home-chat-column-width)) - var(--studio-home-project-gap) - 2.7rem);
  }
}

/* The name's own box. ShellPageTitle passes its class to its h1, which is not its root, so the page's scope reaches
   neither; the rules for the title below reach it through this box instead. */
.studio-home-shell-project-name {
  align-items: center;
  display: flex;
  flex: 0 1 auto;
  min-width: 0;
}

/* The title's own text, as a text button: it keeps the title's type and shrinks, ending in an ellipsis. */
.studio-home-shell-project-selector {
  font: inherit;
  letter-spacing: inherit;
  max-width: 100%;
  text-transform: none;
}

.studio-home-shell-project-selector :deep(.v-btn__append) {
  color: rgb(var(--v-theme-on-surface-variant));
}

.studio-home-shell-github-actor-host {
  align-items: center;
  display: flex;
  flex: 1 1 auto;
  min-height: 1.65rem;
  min-width: 0;
  overflow: hidden;
}

.studio-home-shell-github-actor-host:empty {
  display: none;
}

.studio-home-shell-local-remotes-host,
.studio-home-shell-create-session-host {
  display: flex;
  flex: 0 0 auto;
}

.studio-home-shell-local-remotes-host:empty,
.studio-home-shell-create-session-host:empty {
  display: none;
}

/* A phone's indicator strip runs the full width below the header. With
   nothing to show it stays out of the flow; its live region still announces. */
.studio-home-shell-usage-recording-strip {
  flex: 0 0 auto;
  position: absolute;
  width: 0;
}

.studio-home-shell-usage-recording-strip:has(.usage-recording-indicator__pill) {
  position: static;
  width: 100%;
}

@media (min-width: 981px) {
  .studio-screen__gate-scroll :deep(.project-selection-gate .studio-ai-sessions--autopilot) {
    padding: 0;
  }
}

@media (max-width: 980px) {
  .studio-home-shell-heading {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: minmax(0, 1fr) auto;
    width: 100%;
  }
}

@media (max-width: 600px) {
  /* Phone bar budget: the heading takes only the space the L plate and the
     account/Colleague buttons leave. The pane switch and session controls
     keep their size; the project name gives way with an ellipsis, so nothing
     overlaps and the page never scrolls sideways. */
  .studio-home-shell-heading {
    display: flex;
    flex: 1 1 auto;
    gap: var(--v64-space-1);
    min-width: 0;
    padding-left: 0;
    width: 100%;
  }

  /* The session controls teleported beside the name keep their size; only
     the name's own box is clipped and measured, so it gives way first. */
  .studio-home-shell-title-area {
    flex: 1 1 auto;
    padding-left: 0;
  }

  .studio-home-shell-project-name {
    container-type: inline-size;
    flex: 1 1 auto;
    overflow: hidden;
  }

  /* The GitHub actor is a status chip: on phones it shows its icon, keeping
     the account in its tooltip and accessible name, so the project name gets
     the room. */
  .studio-home-shell-github-actor-host {
    flex: 0 0 auto;
  }

  .studio-home-shell-github-actor-host :deep(.studio-home-shell-session-github-actor) {
    padding: 0;
  }

  .studio-home-shell-github-actor-host :deep(.studio-home-shell-session-github-actor span) {
    clip-path: inset(50%);
    height: 1px;
    overflow: hidden;
    position: absolute;
    white-space: nowrap;
    width: 1px;
  }

  /* With the project pane shown, the bar belongs to the project's controls
     (Preview's toolbar, the pane switch): the chat's session controls (new
     session, Git branch, GitHub actor) come back with the chat pane. */
  .studio-home-shell-heading--chat-collapsed .studio-home-shell-create-session-host,
  .studio-home-shell-heading--chat-collapsed .studio-home-shell-local-remotes-host,
  .studio-home-shell-heading--chat-collapsed .studio-home-shell-github-actor-host {
    display: none;
  }

  .studio-home-shell-project-name :deep(.studio-home-shell-project-title) {
    padding-inline-start: 0.375rem;
  }

  /* Room for the branch count badge before the collapse arrow. */
  .studio-home-shell-local-remotes-host {
    margin-inline-end: 0.375rem;
  }

  /* The branch button's phone form is its icon alone, which Vuetify shows below 600px: at exactly 600px it still
     shows its name and arrows, which this width drew over the project name. */
  .studio-home-shell-local-remotes-host :deep(.local-remotes__branch.v-btn--icon) {
    width: 2.5rem !important;
  }

  .studio-home-shell-title-area {
    gap: var(--v64-space-1);
  }

  .studio-home-shell-create-session-host :deep(.studio-ai-sessions__create-button) {
    height: 2.5rem;
    min-height: 2.5rem;
    min-width: 2.5rem;
    width: 2.5rem;
  }

  .studio-screen {
    max-width: 100%;
  }
}

/* Too little room for a readable name (a narrow phone showing Preview's
   controls): hide the title, which is also the Switch project menu, rather
   than show a sliver of it. The chat pane shows it again. */
@container (max-width: 4rem) {
  .studio-home-shell-project-name :deep(.studio-home-shell-project-title) {
    visibility: hidden;
  }
}
</style>
