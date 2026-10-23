// src/middleware/apiKey.js
import { env } from "../config/env.js";

// Rutas permitidas a una clave con alcance (SCOPED_API_KEYS). `clientId`
// extrae la sesión que toca la petición; null = ruta sin sesión (ping).
// Todo lo demás (/sessions, /metrics, /logs, /bulk/*, DELETE /session/:id)
// queda reservado a la API_KEY principal.
const SCOPED_ROUTES = [
  { method: "POST", path: /^\/(send|session|session\/pairing|logout|restart)$/, clientId: (req) => req.body?.clientId },
  { method: "GET", path: /^\/status\/([^/]+)$/, clientId: (_req, m) => decodeURIComponent(m[1]) },
  { method: "GET", path: /^\/ping$/, clientId: null },
  { method: "POST", path: /^\/ping$/, clientId: null },
];

export function apiKeyMiddleware(req, res, next) {
  const key = req.header("x-api-key");
  if (key && key === env.API_KEY) return next();

  const allowed = key ? env.SCOPED_API_KEYS.get(key) : null;
  if (!allowed) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  for (const route of SCOPED_ROUTES) {
    if (req.method !== route.method) continue;
    const m = req.path.match(route.path);
    if (!m) continue;
    if (!route.clientId) return next();
    const clientId = route.clientId(req, m);
    if (clientId && allowed.has(String(clientId))) return next();
    break;
  }
  return res.status(403).json({ error: "Forbidden" });
}
