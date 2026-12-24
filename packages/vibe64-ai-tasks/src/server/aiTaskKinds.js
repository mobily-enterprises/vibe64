import { createAddServiceKind } from "./kinds/addService.js";
import { createDatabaseOverviewKind } from "./kinds/databaseOverview.js";
import { createPageRefreshKind } from "./kinds/pageRefresh.js";
import { createPreviewIdentityKind } from "./kinds/previewIdentity.js";
import { createProjectSetupKind } from "./kinds/projectSetup.js";
import { createRequestKinds } from "./kinds/request.js";
import { createSaveKind } from "./kinds/save.js";
import { createSessionArchiveKind } from "./kinds/sessionArchive.js";
import { createUpdateKind } from "./kinds/update.js";
import { createWorkspaceSetupKind } from "./kinds/workspaceSetup.js";
import { AI_TASK_CHECKERS } from "../shared/aiTaskPhases.js";

/** @typedef {import("./types.js").AiTaskKind} AiTaskKind */
/** @typedef {import("@local/vibe64-database-tools/server/types").DatabaseToolsService} DatabaseToolsService */
/** @typedef {import("@local/vibe64-pages/server/types").PagesService} PagesService */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-sessions/server/types").SessionsService} SessionsService */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

/**
 * Every kind of AI task. A check calls its owner directly: this package sits above them all. A host adds
 * its own kinds, whose checks call the host's owners (server/hostKinds.js). Every kind is proved by Vibe64's check or
 * finished by a person: none ends Done on the AI's word alone.
 * @param {object} dependencies
 * @param {DatabaseToolsService} dependencies.databaseTools
 * @param {readonly AiTaskKind[]} dependencies.hostKinds
 * @param {PagesService} dependencies.pages
 * @param {ProjectService} dependencies.project
 * @param {SessionsService} dependencies.sessions
 * @param {TerminalsService} dependencies.terminals
 * @returns {Record<string, AiTaskKind>}
 */
function createAiTaskKinds({ databaseTools, hostKinds, pages, project, sessions, terminals }) {
  const kinds = [
    createUpdateKind({ sessions }),
    createSaveKind({ sessions, terminals }),
    createWorkspaceSetupKind({ sessions }),
    createSessionArchiveKind({ sessions }),
    createPreviewIdentityKind({ terminals }),
    createProjectSetupKind({ project }),
    createDatabaseOverviewKind({ databaseTools }),
    createPageRefreshKind({ pages }),
    createAddServiceKind({ project, sessions, terminals }),
    ...createRequestKinds(),
    ...hostKinds
  ];
  // No prototype: a kind a caller names ("constructor", "__proto__") is one of these or none.
  const byId = Object.create(null);
  for (const kind of kinds) {
    if (Object.hasOwn(byId, kind.id)) throw new Error(`AI task kind ${kind.id} is defined twice.`);
    if (!Object.values(AI_TASK_CHECKERS).includes(kind.check?.by)) {
      throw new Error(`AI task kind ${kind.id} must be checked by Vibe64 or a person.`);
    }
    byId[kind.id] = kind;
  }
  return Object.freeze(byId);
}

export { createAiTaskKinds };
