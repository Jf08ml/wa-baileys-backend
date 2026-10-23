import { Router } from "express";
import { getClient, sendMessageSafe } from "../sessions/baileysManager.js";
import { countDailySend, dailyLimitReached } from "../utils/dailyLimits.js";

const router = Router();

router.post("/send", async (req, res) => {
  const { clientId, phone, message, image, externalRef, checkExists } = req.body || {};
  if (!clientId || !phone || (!message && !image)) {
    return res
      .status(400)
      .json({ error: "Faltan datos: mínimo mensaje o imagen" });
  }
  const client = getClient(clientId);
  if (!client) return res.status(404).json({ error: "Sesión no encontrada" });
  if (dailyLimitReached(clientId)) {
    return res.status(429).json({ error: "daily_limit_reached" });
  }
  try {
    const result = await sendMessageSafe(clientId, {
      phone,
      message,
      image,
      externalRef,
      checkExists: checkExists === true,
    });
    countDailySend(clientId);
    res.json({ status: "sent", ...result });
  } catch (e) {
    // Solo los errores nuevos llevan status propio; el resto conserva el 500
    // de siempre para no cambiar lo que espera AgenditApp.
    if (e?.message === "not_on_whatsapp") {
      return res.status(404).json({ error: "not_on_whatsapp" });
    }
    res.status(500).json({ error: e.message || String(e) });
  }
});

export default router;
