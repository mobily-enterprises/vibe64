// The lesson player imports this module in the diagram's sandboxed frame and
// calls mountVisual(svg, port, init); it answers over the port and returns
// its disposer.
export function mountVisual(svg, port, init) {
  let state = init.snapshot?.state ?? init.initialState;
  const labels = { ...init.snapshot?.labels };
  let disposed = false;
  const describe = () => (labels.request ? `The request ${labels.request} reached the server.` : "A browser sends one request to the server.");
  const post = (type, fields = {}) => port.postMessage({ protocolVersion: 1, playerInstanceId: init.playerInstanceId, type, state, ...fields });
  port.onmessage = async ({ data }) => {
    if (disposed || data.playerInstanceId !== init.playerInstanceId || data.protocolVersion !== 1) return;
    if (data.type === "snapshot") {
      post("snapshot", { requestId: data.requestId, paused: false, labels, description: describe() });
      return;
    }
    if (data.type !== "command" || data.name !== "send") return;
    post("accepted", { commandId: data.commandId });
    if (!init.reducedMotion) {
      await svg.querySelector("#packet").animate([{ transform: "translateX(0px)" }, { transform: "translateX(40px)" }], { duration: 300 }).finished;
    }
    if (disposed) return;
    state = "arrived";
    labels.request = data.parameters.label;
    post("completed", { commandId: data.commandId, description: describe() });
  };
  port.start();
  post("ready", { commands: ["send"], description: describe() });
  return () => { disposed = true; port.onmessage = null; port.close(); };
}
