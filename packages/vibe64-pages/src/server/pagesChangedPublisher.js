import { VIBE64_PAGES_CHANGED_EVENT } from "../shared/pagesChanged.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */

/**
 * Publishes Pages' own changed event to the open pages of the project (a host may let it reach only the people who
 * may read that project). The payload is the page's id, its version and what happened, never its contents.
 * @param {object} dependencies
 * @param {RuntimeEvents} dependencies.events
 */
function createPagesChangedPublisher({ events }) {
  /** @param {{ projectSlug: string, pages: { pageId: string, version: number, action: string } }} change */
  return async function publishPagesChanged({ projectSlug, pages }) {
    return events.publish({
      type: "entity.changed",
      source: "vibe64",
      entity: "page",
      operation: "updated",
      entityId: pages.pageId,
      scope: { kind: "global", id: null },
      actorId: null,
      occurredAt: new Date().toISOString(),
      realtime: {
        audience: "all_clients",
        event: VIBE64_PAGES_CHANGED_EVENT,
        payload: { projectSlug, pages: { pageId: pages.pageId, version: pages.version, action: pages.action } }
      }
    });
  };
}

export { createPagesChangedPublisher };
