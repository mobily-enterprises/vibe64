import { onMounted, onUnmounted } from "vue";
import { useRouter } from "vue-router";
import { getHttpWebClient } from "@jskit-ai/http-web/client/lib/httpClient";
import { useUiFeedback } from "@jskit-ai/http-web/client/composables/useUiFeedback";
import { shownSessionId } from "@/lib/vibe64AssistantHost.js";
import { vibe64ApiError } from "@/lib/vibe64ApiResponses.js";
import { fileAreaLocation, SESSION_FILE_AREAS } from "@/lib/vibe64FileLinks.js";
import { projectSlugFromRoute } from "@/lib/vibe64ProjectScope.js";
import { scopedDevelopmentApiUrl } from "@/lib/studioUrls.js";
import { vibe64SessionPath } from "@/lib/vibe64SessionRequestConfig.js";
import { fileLinkTarget } from "@/lib/vibe64SourceEditorLinks.js";

// Where the server says a link is not a file in Files.
const OUTSIDE_FILES = "vibe64_files_link_outside";

/**
 * Links to files in any chat (Main, AI tasks, temporary chats, Colleague, the
 * status notices between messages) open the file in Files, in the area it is
 * really in: the server finds the area from the link's path (absolute,
 * relative to the session's source, or below a folder the coding agent knows
 * by name, through any link into another area), and the Files address opens
 * it. A link to a page of the app, a server address or a web address keeps its
 * own behavior. A chat names its own session (`data-vibe64-links-session`,
 * an archived session's chat for one); otherwise it is the session on screen
 * (`shownSessionId`), as for Colleague, an AI task and a temporary chat.
 * The shell context registers it, in every host, before the host's in-app
 * links, which leave a handled click alone.
 * @param {{
 *   colleagueView: import("@/lib/vibe64AssistantHost.js").ShellSlot<{ projectSlug?: string, sessionId?: string }>,
 *   assistantLayer: import("@/lib/vibe64AssistantHost.js").ShellSlot<{ sessionId?: string }>
 * }} shell the shell context's slots that name the session on screen
 */
export function useVibe64FileLinks({ colleagueView, assistantLayer }) {
  const router = useRouter();
  const feedback = useUiFeedback({ source: "vibe64.files" });

  // A path of the app (a page, or a server address it serves) is a link to that page.
  function appPath(href) {
    if (/^\/api(?:\/|$)/u.test(href)) return true;
    const route = router.resolve(href);
    return route.matched.length > 0 && route.name !== "not-found";
  }

  async function locate({ projectSlug, sessionId, path }) {
    const endpoint = sessionId
      ? vibe64SessionPath(scopedDevelopmentApiUrl("/api/vibe64/sessions", projectSlug), sessionId, "/files/locate")
      : scopedDevelopmentApiUrl("/api/vibe64/project-files/locate", projectSlug);
    const result = await getHttpWebClient().request(`${endpoint}?${new URLSearchParams({ path })}`);
    if (result?.ok === false) throw vibe64ApiError(result, "This link could not be opened.");
    return result;
  }

  async function open(target, { projectSlug, linkSessionId, shownSessionId }) {
    const sessionId = linkSessionId || shownSessionId;
    let found;
    try {
      found = await locate({ projectSlug, sessionId, path: target.path });
    } catch (error) {
      // A path in the session's source still opens there when Files cannot be asked.
      if (error?.code === OUTSIDE_FILES || target.path.startsWith("/") || target.path.startsWith("$")) {
        feedback.error(error, "This link could not be opened.");
        return;
      }
      found = { area: "repo", path: target.path, type: "" };
    }
    // The session's areas open in that session's Files; the project's beside the session on screen.
    const session = SESSION_FILE_AREAS.includes(found.area) ? sessionId : shownSessionId;
    await router.push(fileAreaLocation({
      projectSlug,
      sessionId: session,
      area: found.area,
      path: found.path,
      type: found.type,
      line: target.line,
      column: target.column
    }));
  }

  function openFileLink(event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    const anchor = event.target.closest("a[href]");
    if (!anchor?.closest(".assistant-transcript") || anchor.hasAttribute("download")) return;
    const frame = anchor.getAttribute("target");
    if (frame && frame.toLowerCase() !== "_self") return;
    const href = String(anchor.getAttribute("href") || "").trim();
    const target = fileLinkTarget(href);
    if (!target || (href.startsWith("/") && appPath(href))) return;
    const route = router.currentRoute.value;
    const projectSlug = projectSlugFromRoute(route);
    if (!projectSlug) return;
    event.preventDefault();
    void open(target, {
      projectSlug,
      linkSessionId: String(anchor.closest("[data-vibe64-links-session]")?.getAttribute("data-vibe64-links-session") || ""),
      shownSessionId: shownSessionId({ projectSlug, route, colleagueView, assistantLayer })
    });
  }

  onMounted(() => document.addEventListener("click", openFileLink));
  onUnmounted(() => document.removeEventListener("click", openFileLink));
}
