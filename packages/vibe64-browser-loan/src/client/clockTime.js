/** When a time is, as the session banners say it ("14:30"); empty for no time. */
function clockTime(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}

export { clockTime };
