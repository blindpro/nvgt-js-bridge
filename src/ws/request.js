export function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.length > 0) {
      return forwarded.split(",")[0].trim();
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

export function originAllowed(origin, config) {
  const origins = config.ws.origins;
  if (!origin) return config.ws.allowMissingOrigin;
  if (origins.includes("*")) return true;
  const normalized = origin.replace(/\/$/, "");
  return origins.some((allowed) => allowed.replace(/\/$/, "") === normalized);
}
