/**
 * An action as the person whose context it carries: the nested action resolves that person's authority itself, so
 * the outer action's resolved authority stays behind.
 * @param {import("@jskit-ai/kernel/server/types").ActionCatalogue} actionCatalogue
 */
function nestedActionExecutor(actionCatalogue) {
  return (actionId, input, context = {}) => {
    const { vibe64Action: _authority, actor: _actor, projectSlug, ...rest } = context;
    return actionCatalogue.execute({ actionId, input: { ...input, projectSlug }, context: { ...rest, projectSlug } });
  };
}

export { nestedActionExecutor };
