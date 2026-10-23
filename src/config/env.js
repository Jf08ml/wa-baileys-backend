import dotenv from "dotenv";
dotenv.config();

const required = (key) => {
  if (!process.env[key] || process.env[key] === "") {
    console.error(`❌ Falta variable de entorno: ${key}`);
    process.exit(1);
  }
  return process.env[key];
};

const list = (raw, sep = ",") =>
  String(raw || "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * "clave1:clientA|clientB,clave2:clientC" → Map<clave, Set<clientId>>.
 * Claves con alcance limitado a ciertas sesiones (ver middleware/apiKey.js);
 * la API_KEY principal sigue teniendo acceso total.
 */
const parseScopedKeys = (raw) => {
  const map = new Map();
  for (const entry of list(raw)) {
    const idx = entry.indexOf(":");
    if (idx <= 0) continue;
    const key = entry.slice(0, idx).trim();
    const clientIds = list(entry.slice(idx + 1), "|");
    if (key && clientIds.length) map.set(key, new Set(clientIds));
  }
  return map;
};

/** "clientA:20,clientB:50" → Map<clientId, límite diario>. */
const parseLimits = (raw) => {
  const map = new Map();
  for (const entry of list(raw)) {
    const [clientId, n] = entry.split(":").map((s) => s.trim());
    const limit = Number(n);
    if (clientId && Number.isInteger(limit) && limit >= 0) map.set(clientId, limit);
  }
  return map;
};

export const env = {
  PORT: process.env.PORT || 3001,
  NODE_ENV: process.env.NODE_ENV || "production",
  API_KEY: required("API_KEY"),
  WS_JWT_SECRET: required("WS_JWT_SECRET"),
  FRONTEND_ORIGIN: (process.env.FRONTEND_ORIGIN || "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  LOG_LEVEL: process.env.LOG_LEVEL || "info",
  AUTH_ROOT: process.env.AUTH_ROOT || "/opt/wa/auth",

  // WA Agent (AgenditApp) — opcional; si no están definidas el forwarding se omite
  AGENDITAPP_BACKEND_URL: process.env.AGENDITAPP_BACKEND_URL || "",
  WA_AGENT_SECRET: process.env.WA_AGENT_SECRET || "",

  // Mis Escorts — opcional. Los mensajes entrantes de estas sesiones van a su
  // webhook en vez de a AgenditApp (el resto de sesiones no cambia).
  MISESCORTS_CLIENT_IDS: new Set(list(process.env.MISESCORTS_CLIENT_IDS)),
  MISESCORTS_WEBHOOK_URL: process.env.MISESCORTS_WEBHOOK_URL || "",
  MISESCORTS_WEBHOOK_SECRET: process.env.MISESCORTS_WEBHOOK_SECRET || "",

  // Claves con alcance limitado a ciertos clientId (formato en parseScopedKeys).
  SCOPED_API_KEYS: parseScopedKeys(process.env.SCOPED_API_KEYS),

  // Tope diario de POST /api/send por clientId; sesiones no listadas: sin tope.
  CLIENT_DAILY_LIMITS: parseLimits(process.env.CLIENT_DAILY_LIMITS),
};
