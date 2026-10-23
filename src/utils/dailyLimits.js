// src/utils/dailyLimits.js
// Tope diario de envíos individuales (POST /api/send) por clientId, solo para
// las sesiones listadas en CLIENT_DAILY_LIMITS. En memoria: un reinicio del
// proceso reinicia el conteo, así que el emisor debe tener su propio tope.
import { env } from "../config/env.js";

const used = new Map(); // clientId -> envíos de hoy

export function dailyLimitReached(clientId) {
  const limit = env.CLIENT_DAILY_LIMITS.get(clientId);
  if (limit === undefined) return false;
  return (used.get(clientId) || 0) >= limit;
}

export function countDailySend(clientId) {
  if (!env.CLIENT_DAILY_LIMITS.has(clientId)) return;
  used.set(clientId, (used.get(clientId) || 0) + 1);
}

export function resetClientDailyLimits() {
  used.clear();
}
