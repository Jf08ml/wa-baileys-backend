// src/sessions/baileysManager.js
import makeWASocket, {
  AuthFileCorruptError,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  useMultiFileAuthState,
  WAMessageStatus,
} from "baileys";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

// ---------------------------------------------------------------------------
// Registro central de sesiones
// ---------------------------------------------------------------------------
const SESSIONS = {};        // clientId -> sock (socket activo)
const SESSION_STATE = {};   // clientId -> { status, reason, lastQrAt, lastReadyAt, me, pairingCode? }
const CREATING = new Map(); // clientId -> Promise  — MUTEX anti-socket-duplicado
const DESTROYING = new Set(); // clientIds en destrucción intencional — bloquea reconexión automática
const BACKOFF = new Map();  // clientId -> número de intento actual (backoff exponencial)
const BAD_SESSION_STREAK = new Map(); // clientId -> cierres 500 seguidos sin abrir (ver BAD_SESSION_MAX_STREAK)
const STATS = { opens: 0, closes: 0 }; // contadores desde el arranque, para correlacionar churn de sockets con memoria (ver getRuntimeStats)

// clientId -> Map<messageId, { errorCode, ts }> — acks de error (ej. "463"
// account restricted) que WhatsApp envía de forma ASÍNCRONA después de que
// sock.sendMessage() ya resolvió con éxito (el socket solo confirma que el
// mensaje se puso en curso, no que WhatsApp lo haya aceptado de verdad).
// bulkManager.js consulta esto tras un breve margen para no contar como
// "enviado" un mensaje que en realidad fue rechazado.
const MESSAGE_ACK_ERRORS = new Map();
const ACK_ERROR_TTL_MS = 5 * 60 * 1000;

function recordAckError(clientId, messageId, errorCode) {
  if (!MESSAGE_ACK_ERRORS.has(clientId)) MESSAGE_ACK_ERRORS.set(clientId, new Map());
  MESSAGE_ACK_ERRORS.get(clientId).set(messageId, { errorCode, ts: Date.now() });
}

export function getAckError(clientId, messageId) {
  return MESSAGE_ACK_ERRORS.get(clientId)?.get(messageId) || null;
}

setInterval(() => {
  const cutoff = Date.now() - ACK_ERROR_TTL_MS;
  for (const [clientId, byMsg] of MESSAGE_ACK_ERRORS) {
    for (const [msgId, v] of byMsg) {
      if (v.ts < cutoff) byMsg.delete(msgId);
    }
    if (byMsg.size === 0) MESSAGE_ACK_ERRORS.delete(clientId);
  }
}, 60_000).unref();

// clientId -> Map<messageId, { externalRef, ts }> — correlación entre un
// mensaje enviado y la referencia externa del caller (ej. "confirmation:<id>"
// o "reminder:<id1>,<id2>"), para poder reenviarle el ack real de entrega
// (SERVER_ACK/DELIVERY_ACK) cuando llegue. TTL más largo que el de errores:
// un DELIVERY_ACK puede tardar horas si el destinatario está sin señal.
const MESSAGE_CONTEXT = new Map();
const MESSAGE_CONTEXT_TTL_MS = 6 * 60 * 60 * 1000;

function setMessageContext(clientId, messageId, externalRef) {
  if (!messageId || !externalRef) return;
  if (!MESSAGE_CONTEXT.has(clientId)) MESSAGE_CONTEXT.set(clientId, new Map());
  MESSAGE_CONTEXT.get(clientId).set(messageId, { externalRef, ts: Date.now() });
}

function getMessageContext(clientId, messageId) {
  return MESSAGE_CONTEXT.get(clientId)?.get(messageId) || null;
}

setInterval(() => {
  const cutoff = Date.now() - MESSAGE_CONTEXT_TTL_MS;
  for (const [clientId, byMsg] of MESSAGE_CONTEXT) {
    for (const [msgId, v] of byMsg) {
      if (v.ts < cutoff) byMsg.delete(msgId);
    }
    if (byMsg.size === 0) MESSAGE_CONTEXT.delete(clientId);
  }
}, 5 * 60_000).unref();

// SERVER_ACK (✓, aceptado por el server de WA) / DELIVERY_ACK (✓✓, entregado
// al dispositivo) / ERROR → estados simples que le interesan al backend de
// AgenditApp para depurar entregas reales. READ/PLAYED se ignoran a propósito.
const DELIVERY_STATUS_BY_ACK = {
  [WAMessageStatus.SERVER_ACK]: "sent",
  [WAMessageStatus.DELIVERY_ACK]: "delivered",
  [WAMessageStatus.ERROR]: "failed",
};

/**
 * Reenvía el status real de entrega de un mensaje al backend de AgenditApp.
 * Fire-and-forget, mismo patrón/timeout que forwardToAgent.
 */
async function forwardStatusToBackend(payload) {
  if (!env.AGENDITAPP_BACKEND_URL || !env.WA_AGENT_SECRET) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    await fetch(`${env.AGENDITAPP_BACKEND_URL}/api/wa-agent/status`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WA-Agent-Secret": env.WA_AGENT_SECRET,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

let BAILEYS_VERSION;
const QR_TTL_MS = 20_000;

// Backoff exponencial: 2 s → 5 s → 10 s → 30 s (máximo)
const BACKOFF_DELAYS = [2_000, 5_000, 10_000, 30_000];

// DisconnectReasons que NO deben disparar reconexión automática.
// El 500 (badSession) NO está aquí: hasta 7.1 Baileys lo asignaba (desde 7.2 es 408) a cualquier
// <stream:error> que no reconoce (getErrorCodeFromStreamError, WhiskeySockets/Baileys#2899),
// no a un estado Signal corrupto. En producción los 119 cierres 500 medidos (dic 2026) fueron
// "Stream Errored (ack)" por estados de contactos sin confirmar (#2858) y la sesión seguía
// siendo válida: borrar credenciales obligó a 24 negocios a reescanear el QR, uno 45 veces.
// Se trata como recuperable, más espaciado desde BAD_SESSION_MAX_STREAK (más abajo).
const NO_RECONNECT_REASONS = new Set([
  DisconnectReason.loggedOut,           // 401 — sesión cerrada por el usuario en el teléfono
  DisconnectReason.forbidden,           // 403 — WhatsApp rechaza la cuenta; reintentar solo daña la reputación de la IP
  DisconnectReason.multideviceMismatch, // 411 — conflicto entre dispositivos
  DisconnectReason.connectionReplaced,  // 440 — otra instancia tomó la sesión
]);

// Subset que además necesita borrar el auth del disco antes de detenerse
const CLEAN_AUTH_REASONS = new Set([
  DisconnectReason.multideviceMismatch,
]);

// Cierres 500 seguidos sin llegar a abrir antes de pasar a reintentos lentos. Un 500 al
// conectar ("Connection Failure") es un error del servidor de WhatsApp, no de la cuenta: el
// 2026-12-14 (04:07–04:28 UTC) lo devolvió a la mayoría de las sesiones y, como antes se
// marcaban muertas a la 3ª, el siguiente arranque solo reconectó 3 de 27. Por eso nunca se
// abandona: 5 → 10 → 20 → 30 min. AgenditApp avisa igual al negocio, porque la sesión no está "ready".
const BAD_SESSION_MAX_STREAK = 3;
const BAD_SESSION_SLOW_DELAY_MS = 5 * 60_000;
const BAD_SESSION_MAX_DELAY_MS = 30 * 60_000;

// Subset definitivo: las credenciales siguen en disco (el monitor las lista) pero no hay
// nada que reconectar hasta que el usuario vuelva a vincular. Se deja un marcador para que
// reconnectPersistedSessions no las reintente en cada arranque.
const DEAD_SESSION_REASONS = new Set([
  DisconnectReason.loggedOut,
  DisconnectReason.forbidden,
]);
const DEAD_MARKER_FILE = "dead.json";

// Pausa entre reconexiones al arrancar. Medido en producción: hasta 15 sesiones
// reconectando en un mismo minuto se recuperan en 2–11 s sin problema.
const RECONNECT_STAGGER_MS = 1_000;

// ---------------------------------------------------------------------------
// Utilidades internas
// ---------------------------------------------------------------------------

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function deleteAuthDir(clientId) {
  const dir = path.join(env.AUTH_ROOT, clientId);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    logger.warn("[session] auth dir eliminado por sesión inválida", { clientId });
  } catch (e) {
    logger.error("[session] no se pudo eliminar auth dir", { clientId, error: e?.message });
  }
}

function markSessionDead(clientId, reason) {
  try {
    fs.writeFileSync(
      path.join(env.AUTH_ROOT, clientId, DEAD_MARKER_FILE),
      JSON.stringify({ reason: String(reason), ts: Date.now() })
    );
  } catch (e) {
    logger.warn("[session] no se pudo escribir el marcador de sesión muerta", { clientId, error: e?.message });
  }
}

function clearDeadMarker(clientId) {
  try {
    fs.rmSync(path.join(env.AUTH_ROOT, clientId, DEAD_MARKER_FILE), { force: true });
  } catch {}
}

function readDeadMarker(clientId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(env.AUTH_ROOT, clientId, DEAD_MARKER_FILE), "utf-8"));
  } catch {
    return null;
  }
}

// Pool de fingerprints [os, browser, osVersion] — evita Linux/Ubuntu (más asociado
// a bots/farms por la protección anti-abuso de WhatsApp) y evita reusar siempre el
// mismo fingerprint desde la misma IP, lo cual es en sí una señal de tráfico no humano.
const BROWSER_FINGERPRINT_POOL = [
  ["Windows", "Chrome", "10.0.19045"],
  ["Windows", "Chrome", "10.0.22631"],
  ["Windows", "Edge", "10.0.22631"],
  ["Mac OS", "Chrome", "14.4.1"],
  ["Mac OS", "Chrome", "13.6.6"],
  ["Mac OS", "Safari", "17.4.1"],
];

/**
 * Devuelve el fingerprint de navegador para `clientId`, eligiendo uno al azar la
 * primera vez y persistiéndolo junto a las credenciales — debe mantenerse estable
 * entre reconexiones de una misma sesión ya vinculada (cambiarlo en cada reconexión
 * sería, otra vez, una señal de bot).
 */
function getBrowserFingerprint(clientId, authDir) {
  const filePath = path.join(authDir, "fingerprint.json");
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    if (Array.isArray(saved) && saved.length === 3) return saved;
  } catch {}

  const picked = BROWSER_FINGERPRINT_POOL[Math.floor(Math.random() * BROWSER_FINGERPRINT_POOL.length)];
  try {
    fs.writeFileSync(filePath, JSON.stringify(picked));
  } catch (e) {
    logger.warn("[session] no se pudo persistir el fingerprint de navegador", { clientId, error: e?.message });
  }
  return picked;
}

function getBackoffDelay(clientId) {
  const attempt = BACKOFF.get(clientId) || 0;
  const delay = BACKOFF_DELAYS[Math.min(attempt, BACKOFF_DELAYS.length - 1)];
  BACKOFF.set(clientId, attempt + 1);
  return delay;
}

// Espera tras `streak` cierres 500 seguidos, con ±20 % de variación para que una caída
// general de WhatsApp no haga reconectar todas las sesiones en el mismo instante.
function badSessionDelay(streak) {
  const base = Math.min(
    BAD_SESSION_SLOW_DELAY_MS * 2 ** (streak - BAD_SESSION_MAX_STREAK),
    BAD_SESSION_MAX_DELAY_MS
  );
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

// Se llama al abrir, en restart/logout manual y al detener una sesión: en todos esos casos
// también termina una racha de cierres 500.
function resetBackoff(clientId) {
  BACKOFF.delete(clientId);
  BAD_SESSION_STREAK.delete(clientId);
}

function setState(clientId, patch) {
  SESSION_STATE[clientId] = { ...(SESSION_STATE[clientId] || {}), ...patch };
}

export function getState(clientId) {
  return SESSION_STATE[clientId] || { status: "disconnected" };
}

function emitStatus(io, clientId, code, reason = "") {
  setState(clientId, { status: code, reason });
  io.to(clientId).emit("status", { clientId, code, reason, ts: Date.now() });
}

/**
 * Destino de los mensajes entrantes de una sesión. Las sesiones listadas en
 * MISESCORTS_CLIENT_IDS van SOLO al webhook de Mis Escorts (nunca a
 * AgenditApp); cualquier otra sesión conserva el destino de siempre.
 * null = no reenviar.
 */
function inboundTarget(clientId) {
  if (env.MISESCORTS_CLIENT_IDS.has(clientId)) {
    if (!env.MISESCORTS_WEBHOOK_URL || !env.MISESCORTS_WEBHOOK_SECRET) return null;
    return { url: env.MISESCORTS_WEBHOOK_URL, secret: env.MISESCORTS_WEBHOOK_SECRET };
  }
  if (!env.AGENDITAPP_BACKEND_URL || !env.WA_AGENT_SECRET) return null;
  return {
    url: `${env.AGENDITAPP_BACKEND_URL}/api/wa-agent/message`,
    secret: env.WA_AGENT_SECRET,
  };
}

/**
 * Reenvía un mensaje al backend de AgenditApp (o de Mis Escorts, ver
 * inboundTarget) para que lo procese.
 * Fire-and-forget: el caller debe manejar el .catch() — nunca await aquí.
 */
async function forwardToAgent(payload) {
  const target = inboundTarget(payload.clientId);
  if (!target) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    await fetch(target.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WA-Agent-Secret": target.secret,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Corre `promise` con un timeout en ms.
 * Protege sendMessage de cuelgues indefinidos (FASE 6).
 */
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Versión Baileys
// ---------------------------------------------------------------------------

// Build de WA Web que trae la versión instalada de Baileys (Defaults). Antes se fijaba
// a mano [2, 3000, 1033893291] por el 405 de WhiskeySockets/Baileys#2370, cerrado en
// 7.0.x; desde entonces una build vieja es justamente lo que provoca el 405
// (WhiskeySockets/Baileys#2990). Al subir Baileys se actualiza sola. No se usa
// fetchLatestBaileysVersion(): hace una petición de red en cada arranque y, si falla,
// cae igualmente a esta build.
export async function initBaileysVersion() {
  if (!BAILEYS_VERSION) {
    BAILEYS_VERSION = DEFAULT_CONNECTION_CONFIG.version;
    logger.info("[session] versión de WA Web (default de Baileys)", { version: BAILEYS_VERSION.join(".") });
  }
  return BAILEYS_VERSION;
}

// ---------------------------------------------------------------------------
// Creación de sesión con MUTEX (FASE 4)
// ---------------------------------------------------------------------------

/**
 * Retorna el socket activo para `clientId`, o crea uno nuevo.
 *
 * MUTEX: si ya hay una creación en curso para el mismo clientId,
 * la siguiente llamada espera esa promesa en lugar de crear un segundo socket.
 * Elimina la race condition de sockets duplicados con el mismo auth state.
 */
export async function getOrCreateClient({ clientId, io, phoneNumber }) {
  // 1. Socket activo → retornar directamente
  if (SESSIONS[clientId]) return SESSIONS[clientId];

  // 2. Creación ya en curso → esperar la misma promesa (mutex)
  if (CREATING.has(clientId)) {
    logger.warn("[session] creación ya en curso, esperando promesa existente", { clientId });
    return CREATING.get(clientId);
  }

  // 3. Registrar promesa en el mutex y ejecutar
  const promise = _doCreate({ clientId, io, phoneNumber });
  CREATING.set(clientId, promise);
  try {
    return await promise;
  } finally {
    CREATING.delete(clientId);
  }
}

/**
 * Envuelve el key store para no persistir los `message-secret`.
 * Desde Baileys 7.2 se guarda un archivo por CADA mensaje con secreto (enviado,
 * recibido, de grupos, estados e historial) y sin límite de antigüedad: con decenas
 * de sesiones en useMultiFileAuthState agota los inodos del disco. Solo sirven para
 * votos de encuestas, ediciones y reacciones cifradas, que este servicio no usa; los
 * recientes siguen en la caché en memoria de Baileys (1024 por socket).
 */
function withoutMessageSecrets(keys) {
  return {
    ...keys,
    set: async (data) => {
      const { "message-secret": _omitted, ...rest } = data;
      if (Object.keys(rest).length) await keys.set(rest);
    },
  };
}

async function _doCreate({ clientId, io, phoneNumber }) {
  const authDir = path.join(env.AUTH_ROOT, clientId);
  ensureDir(authDir);

  let authState;
  try {
    authState = await useMultiFileAuthState(authDir);
  } catch (e) {
    // Desde Baileys 7.1 un archivo de auth ilegible (y sin .bak válido) lanza
    // AuthFileCorruptError; antes Baileys arrancaba en silencio una sesión vacía.
    // El estado de auth no se puede leer: se borra y se arranca limpio → QR nuevo. Si nadie lo escanea, el corte de "QR sin
    // escanear" la detiene y el health check de AgenditApp avisa a la organización.
    // Conservar los archivos bloquearía cualquier nuevo vínculo (volvería a lanzar).
    if (!(e instanceof AuthFileCorruptError)) throw e;
    logger.error("[session] credenciales corruptas, se eliminan y se pide nuevo vínculo", {
      clientId,
      error: e?.message,
    });
    deleteAuthDir(clientId);
    ensureDir(authDir);
    authState = await useMultiFileAuthState(authDir);
  }
  const { state, saveCreds } = authState;
  const version = await initBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: withoutMessageSecrets(state.keys) },
    printQRInTerminal: false,
    syncFullHistory: false,
    // Fingerprint aleatorio (y estable por sesión, ver getBrowserFingerprint) — un
    // fingerprint fijo ["Ubuntu","Chrome","20.0.04"] con versión de OS inexistente
    // contribuía al 405 "Connection Failure" en registros nuevos (WhiskeySockets/Baileys#2370).
    browser: getBrowserFingerprint(clientId, authDir),
  });

  SESSIONS[clientId] = sock;
  setState(clientId, { status: "connecting", reason: "", lastQrPayload: null, lastPairingPayload: null });
  emitStatus(io, clientId, "connecting");

  // Capturar "me" si ya está disponible al momento de crear
  try {
    if (sock.user) setState(clientId, { me: sock.user });
  } catch {}

  // Variables de control locales al closure de este socket específico
  let lastQrEmitted = null;
  let lastQrSeq = 0;
  let pairingRequested = false;
  let sawQr = false;  // este socket llegó a mostrar QR/pairing code
  let wasOpen = false; // este socket llegó a abrir conexión

  // -------------------------------------------------------------------------
  // LISTENER: creds.update — persistir credenciales (FASE 2)
  // -------------------------------------------------------------------------
  sock.ev.on("creds.update", async () => {
    try {
      await saveCreds();
    } catch (e) {
      logger.error("[session] creds.update: error al persistir credenciales", {
        clientId,
        error: e?.message,
        stack: e?.stack,
      });
    }
  });

  // -------------------------------------------------------------------------
  // LISTENER: connection.update — gestión de reconexión (FASES 2, 3, 5)
  // -------------------------------------------------------------------------
  sock.ev.on("connection.update", async (u) => {
    try {
      const { connection, lastDisconnect, qr } = u;
      const statusCode = lastDisconnect?.error?.output?.statusCode;

      if (qr) sawQr = true;

      // Log estructurado de cada cambio de estado (FASE 5). `error` distingue cierres con el
      // mismo statusCode (ej. 408: "QR refs attempts ended" vs "Connection was lost").
      logger.info("[session] connection.update", {
        clientId,
        connection: connection ?? "n/a",
        statusCode: statusCode ?? "n/a",
        ts: new Date().toISOString(),
        ...(lastDisconnect?.error?.message && { error: lastDisconnect.error.message }),
      });

      // --- Pairing code (phoneNumber en lugar de QR) ---
      if (qr && phoneNumber && !pairingRequested && !sock.authState?.creds?.registered) {
        pairingRequested = true;
        const normalized = String(phoneNumber).replace(/\D/g, "");
        logger.info("[session] solicitando pairing code", { clientId, phone: normalized });

        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(normalized);
            const pretty = code?.match(/.{1,4}/g)?.join("-") || code || "";
            const pairingPayload = { code: pretty, raw: code, phone: normalized };
            setState(clientId, { pairingCode: pretty, lastPairingPayload: pairingPayload });
            io.to(clientId).emit("pairing_code", pairingPayload);
            logger.info("[session] pairing code emitido", { clientId, code: pretty });
          } catch (e) {
            pairingRequested = false; // permitir reintento si falla
            logger.error("[session] error al pedir pairing code", {
              clientId,
              error: e?.message,
            });
            io.to(clientId).emit("pairing_error", { error: e?.message });
          }
        }, 2_000);
      }

      // --- QR tradicional ---
      if (qr && qr !== lastQrEmitted && !phoneNumber) {
        lastQrSeq += 1;
        const issuedAt = Date.now();
        const expiresAt = issuedAt + QR_TTL_MS;
        const seq = lastQrSeq;
        const replacesPrevious = Boolean(lastQrEmitted);
        const qrId = crypto
          .createHash("sha1")
          .update(qr)
          .digest("hex")
          .slice(0, 8);

        lastQrEmitted = qr;
        const qrPayload = {
          clientId, qr, issuedAt, expiresAt, ttlMs: QR_TTL_MS, seq, replacesPrevious, qrId,
        };
        setState(clientId, { lastQrAt: issuedAt, lastQrPayload: qrPayload });
        emitStatus(io, clientId, "waiting_qr");
        io.to(clientId).emit("qr", qrPayload);
      }

      // --- Conexión abierta ---
      if (connection === "open") {
        wasOpen = true;
        STATS.opens += 1;
        resetBackoff(clientId); // reconexión exitosa → contador de backoff a cero
        clearDeadMarker(clientId); // la sesión volvió a vincularse: ya no está muerta
        setState(clientId, {
          lastReadyAt: Date.now(),
          me: sock.user || null,
          lastQrPayload: null,
          lastPairingPayload: null,
        });
        emitStatus(io, clientId, "ready");
        logger.info("[session] sesión ready", { clientId });
      }

      // --- Conexión cerrada (FASE 3) ---
      if (connection === "close") {
        STATS.closes += 1;

        // Cierre intencional (logout / restart manual) → no reconectar
        if (DESTROYING.has(clientId)) {
          logger.info("[session] cierre intencional detectado, sin reconexión", { clientId });
          return;
        }

        // Auth corrompido → limpiar disco, no reconectar
        if (CLEAN_AUTH_REASONS.has(statusCode)) {
          logger.warn("[session] auth inválido, eliminando credenciales y deteniendo sesión", {
            clientId,
            statusCode,
          });
          delete SESSIONS[clientId];
          deleteAuthDir(clientId);
          emitStatus(io, clientId, "disconnected", String(statusCode));
          return;
        }

        // QR/pairing code sin usar: Baileys agota los refrescos (60 s + 5×20 s) y cierra con 408
        // "QR refs attempts ended". Sin este corte el backoff creaba otro socket y otro QR para
        // siempre (bucle de ~3 min por sesión, visto en producción). Solo aplica a un socket que
        // mostró QR y nunca abrió; cualquier otro 408 sigue siendo recuperable.
        const qrExpired =
          statusCode === DisconnectReason.timedOut &&
          sawQr &&
          !wasOpen &&
          /QR refs/i.test(lastDisconnect?.error?.message || "");
        if (qrExpired) {
          const linked = Boolean(state.creds?.me);
          logger.warn("[session] QR sin escanear, sesión detenida sin reconexión", { clientId, linked });
          delete SESSIONS[clientId];
          resetBackoff(clientId);
          if (linked) {
            // Cuenta ya vinculada que WhatsApp dejó de reconocer: se conservan las credenciales
            // (el monitor las lista) pero no se reconectan al arrancar.
            markSessionDead(clientId, "qr_timeout");
          } else {
            deleteAuthDir(clientId); // nunca llegó a vincularse: no hay nada que conservar
          }
          emitStatus(io, clientId, "disconnected", "qr_timeout");
          return;
        }

        // Razón fatal sin posibilidad de corrección automática → no reconectar
        if (NO_RECONNECT_REASONS.has(statusCode)) {
          logger.warn("[session] desconexión sin reconexión automática", { clientId, statusCode });
          delete SESSIONS[clientId];
          if (DEAD_SESSION_REASONS.has(statusCode)) markSessionDead(clientId, statusCode);
          emitStatus(io, clientId, "disconnected", String(statusCode));
          return;
        }

        // Desconexión recuperable → reconexión con backoff exponencial
        let delay = getBackoffDelay(clientId);
        if (statusCode === DisconnectReason.badSession) {
          const streak = (BAD_SESSION_STREAK.get(clientId) || 0) + 1;
          BAD_SESSION_STREAK.set(clientId, streak);
          if (streak >= BAD_SESSION_MAX_STREAK) {
            delay = badSessionDelay(streak);
            logger.warn("[session] 500 repetido sin conectar, se espacian los reintentos", {
              clientId,
              streak,
              delayMs: delay,
              error: lastDisconnect?.error?.message,
            });
          }
        }
        logger.info("[session] desconexión recuperable, reconectando con backoff", {
          clientId,
          statusCode: statusCode ?? "undefined",
          delayMs: delay,
        });
        emitStatus(io, clientId, "reconnecting", String(statusCode ?? ""));
        delete SESSIONS[clientId];

        setTimeout(() => {
          // La espera puede durar 30 min: si entretanto se desvinculó o se borró, no revivirla
          if (getState(clientId).status !== "reconnecting") return;
          // Guardia final: si alguien ya recreó la sesión durante el backoff, no crear otra
          if (SESSIONS[clientId] || CREATING.has(clientId) || DESTROYING.has(clientId)) {
            logger.info("[session] sesión ya gestionada durante backoff, skip", { clientId });
            return;
          }
          getOrCreateClient({ clientId, io, phoneNumber }).catch((e) => {
            logger.error("[session] error en reconexión automática", {
              clientId,
              error: e?.message,
              stack: e?.stack,
            });
          });
        }, delay);
      }
    } catch (e) {
      // Ninguna excepción en un listener puede propagarse hacia arriba (FASE 2)
      logger.error("[session] excepción no controlada en connection.update", {
        clientId,
        error: e?.message,
        stack: e?.stack,
      });
    }
  });

  // -------------------------------------------------------------------------
  // LISTENER: messages.update — capturar acks de error (ej. 463 "account
  // restricted") que llegan async DESPUÉS de que sendMessage() ya resolvió.
  // Sin esto, un bulk send puede contar como "sent" un mensaje que WhatsApp
  // rechazó en el acto (ver baileysManager.js#getAckError / bulkManager.js).
  // -------------------------------------------------------------------------
  sock.ev.on("messages.update", (updates) => {
    for (const u of updates || []) {
      const messageId = u.key?.id;
      if (!messageId) continue;

      if (u.update?.status === WAMessageStatus.ERROR) {
        const errorCode = u.update?.messageStubParameters?.[0];
        recordAckError(clientId, messageId, errorCode);
        logger.warn("[session] ack de error recibido para mensaje enviado", {
          clientId,
          messageId,
          errorCode,
        });
      }

      // Tracking real de entrega (ver MESSAGE_CONTEXT arriba) — solo reenvía si
      // este mensaje fue registrado con un externalRef al enviarse (envío
      // individual o bulk de reminders/confirmaciones); el resto de statuses
      // de messages.update (ej. mensajes de otro dispositivo de la misma
      // cuenta) se ignora sin costo, no matchea nada en el mapa.
      const deliveryStatus = DELIVERY_STATUS_BY_ACK[u.update?.status];
      if (!deliveryStatus) continue;
      const ctx = getMessageContext(clientId, messageId);
      if (!ctx) continue;

      forwardStatusToBackend({
        externalRef: ctx.externalRef,
        status: deliveryStatus,
        messageId,
      }).catch((err) =>
        logger.warn("[session] error al reenviar status de entrega al backend", {
          clientId,
          messageId,
          error: err?.message,
        })
      );
    }
  });

  // -------------------------------------------------------------------------
  // LISTENER: messages.upsert — reenvío al agente AgenditApp (o a Mis
  // Escorts, según inboundTarget)
  // -------------------------------------------------------------------------
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    if (!inboundTarget(clientId)) return;

    const meId = getState(clientId).me?.id;
    const orgPhone = meId
      ? "+" + meId.replace(/@s\.whatsapp\.net$/, "").replace(/:\d+$/, "")
      : null;

    for (const msg of messages) {
      // remoteJidAlt tiene el JID telefónico cuando WhatsApp usa direccionamiento LID (@lid)
      const jid = msg.key?.remoteJidAlt || msg.key?.remoteJid;
      if (!jid || jid.endsWith("@g.us")) continue;

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        null;
      if (!text) continue;

      const clientPhone = "+" + jid.replace("@s.whatsapp.net", "");

      forwardToAgent({
        clientId,
        orgPhone,
        clientPhone,
        fromMe: Boolean(msg.key.fromMe),
        body: text,
        timestamp: Number(msg.messageTimestamp),
      }).catch((err) =>
        logger.warn("[agent] error al reenviar mensaje al backend", {
          clientId,
          error: err?.message,
        })
      );
    }
  });

  return sock;
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

export function getClient(clientId) {
  return SESSIONS[clientId] || null;
}

export function getSessionView(clientId) {
  const st = getState(clientId);

  // Fecha de creación del creds.json = momento en que se escaneó el QR o se usó pairing code.
  // Las reconexiones no modifican este archivo, solo un logout + nuevo vínculo lo recrea.
  let linkedAt = 0;
  try {
    const credsPath = path.join(env.AUTH_ROOT, clientId, "creds.json");
    linkedAt = fs.statSync(credsPath).birthtimeMs;
  } catch {}

  return {
    clientId,
    status: st.status,
    reason: st.reason || "",
    lastReadyAt: st.lastReadyAt || 0,
    lastQrAt: st.lastQrAt || 0,
    linkedAt,
  };
}

/**
 * Retorna todas las sesiones: las activas en memoria + las que tienen creds.json
 * en disco pero no están conectadas (huérfanas o desconectadas tras 401).
 */
export function getAllSessions() {
  const result = {};

  // 1. Sesiones activas en memoria
  for (const clientId of Object.keys(SESSIONS)) {
    result[clientId] = getSessionView(clientId);
  }

  // 2. Sesiones con credenciales en disco que no están en memoria
  try {
    const dirs = fs.readdirSync(env.AUTH_ROOT, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const clientId = d.name;
      if (result[clientId]) continue; // ya está incluida
      const credsPath = path.join(env.AUTH_ROOT, clientId, "creds.json");
      if (!fs.existsSync(credsPath)) continue;
      result[clientId] = getSessionView(clientId); // status será "disconnected"
    }
  } catch (e) {
    logger.error("[session] error escaneando AUTH_ROOT", { error: e?.message });
  }

  return Object.values(result);
}

/**
 * Elimina los archivos de credenciales del disco para una sesión desconectada.
 * No permite borrar sesiones activas.
 */
export function deleteSessionFiles(clientId) {
  if (SESSIONS[clientId]) {
    return { ok: false, reason: "La sesión está activa. Haz logout primero." };
  }
  const dir = path.join(env.AUTH_ROOT, clientId);
  if (!fs.existsSync(dir)) {
    return { ok: false, reason: "No existe directorio para este clientId." };
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    delete SESSION_STATE[clientId];
    logger.info("[session] archivos de sesión eliminados desde monitor", { clientId });
    return { ok: true };
  } catch (e) {
    logger.error("[session] error eliminando archivos de sesión", { clientId, error: e?.message });
    return { ok: false, reason: e?.message };
  }
}

export async function restartClient(clientId, io) {
  // Marcar destrucción intencional para que connection.update no dispare reconexión
  DESTROYING.add(clientId);
  const sock = SESSIONS[clientId];
  if (sock) {
    try { await sock.end(); } catch {}
    delete SESSIONS[clientId];
  }
  resetBackoff(clientId);     // restart manual = backoff desde cero
  DESTROYING.delete(clientId); // liberar antes de crear el nuevo socket
  emitStatus(io, clientId, "reconnecting", "manual_restart");
  return getOrCreateClient({ clientId, io });
}

export async function logoutClient(clientId, io) {
  // Marcar destrucción intencional durante todo el proceso de cierre
  DESTROYING.add(clientId);
  try {
    const sock = SESSIONS[clientId];
    if (sock) {
      try { await sock.logout(); } catch {}
      try { await sock.end(); } catch {}
      delete SESSIONS[clientId];
    }
    const dir = path.join(env.AUTH_ROOT, clientId);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    resetBackoff(clientId);
    setState(clientId, { status: "disconnected", reason: "logout_manual" });
    io.to(clientId).emit("session_cleaned", { status: "cleaned", motivo: "logout_manual" });
  } finally {
    // Retardar la limpieza para absorber connection.update tardíos del socket viejo
    setTimeout(() => DESTROYING.delete(clientId), 5_000);
  }
}

export async function sendMessageSafe(clientId, { phone, message, image, externalRef, checkExists = false }) {
  const sock = getClient(clientId);
  if (!sock) throw new Error("Sesión no encontrada");

  const st = getState(clientId);
  if (st.status !== "ready") {
    const err = new Error("not_ready");
    err.code = 409;
    throw err;
  }

  const clean = String(phone).replace(/\s/g, "");
  const jid = clean.endsWith("@s.whatsapp.net")
    ? clean
    : `${clean}@s.whatsapp.net`;

  // Opt-in (solo quien lo pide, p. ej. Mis Escorts): confirma que el número
  // tenga WhatsApp antes de enviar. AgenditApp no lo manda y no cambia nada.
  if (checkExists) {
    const [found] = (await withTimeout(sock.onWhatsApp(jid), 10_000)) || [];
    if (!found?.exists) throw new Error("not_on_whatsapp");
  }

  const track = (result) => {
    if (externalRef && result?.id) setMessageContext(clientId, result.id, externalRef);
    return result;
  };

  if (image) {
    if (typeof image === "string" && image.startsWith("http")) {
      // withTimeout protege contra URLs externas que cuelguen indefinidamente (FASE 6)
      // linkPreview: null evita que Baileys intente generar preview del caption
      // (usa link-preview-js, dependencia con SSRF conocido sin parche — ver
      // GHSA-4gp8-rjrq-ch6q — y que además puede fallar/tardar sin bloquear el
      // envío, solo dejando ruido en logs).
      const r = await withTimeout(
        sock.sendMessage(jid, { image: { url: image }, caption: message || undefined, linkPreview: null }),
        30_000
      );
      return track({ id: r.key?.id, kind: "image_url" });
    }
    if (typeof image === "string" && image.startsWith("data:")) {
      const m = image.match(/^data:(.+);base64,(.+)$/);
      if (!m) throw new Error("Imagen base64 inválida");
      const mimetype = m[1];
      const buffer = Buffer.from(m[2], "base64");
      const r = await withTimeout(
        sock.sendMessage(jid, { image: buffer, mimetype, caption: message || undefined, linkPreview: null }),
        30_000
      );
      return track({ id: r.key?.id, kind: "image_base64" });
    }
    throw new Error("Formato de imagen no soportado");
  }

  // linkPreview: null desactiva la generación de preview (link-preview-js) —
  // ver nota de seguridad arriba. Nuestras plantillas suelen incluir enlaces
  // (cancelación, gestión de cita, sitio del negocio) y sin esto cada envío
  // con URL disparaba un fetch externo de hasta 3s que siempre fallaba en
  // producción (dependencia no resuelta) sin bloquear el envío, solo ruido.
  const r = await withTimeout(sock.sendMessage(jid, { text: message, linkPreview: null }), 30_000);
  return track({ id: r.key?.id, kind: "text" });
}

/**
 * Al arrancar el servidor, reconecta todas las sesiones que tienen credenciales
 * persistidas en disco (creds.json). Así los reinicios de PM2 no dejan sesiones
 * huérfanas — las credentials en AUTH_ROOT sobreviven al proceso, el socket no.
 */
export async function reconnectPersistedSessions(io) {
  if (!fs.existsSync(env.AUTH_ROOT)) return;

  let entries;
  try {
    entries = fs.readdirSync(env.AUTH_ROOT, { withFileTypes: true });
  } catch (e) {
    logger.error("[session] no se pudo leer AUTH_ROOT al iniciar", { error: e?.message });
    return;
  }

  const persisted = entries
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((id) =>
      fs.existsSync(path.join(env.AUTH_ROOT, id, "creds.json"))
    );

  if (persisted.length === 0) {
    logger.info("[session] sin sesiones persistidas para reconectar al arranque");
    return;
  }

  // Las sesiones marcadas como muertas (401/403/QR vencido) no se reintentan: reconectar
  // credenciales que WhatsApp ya rechazó solo genera tráfico inútil desde nuestra IP.
  const clientIds = [];
  const skipped = [];
  for (const id of persisted) {
    const dead = readDeadMarker(id);
    // "bad_session" lo escribían versiones anteriores ante un 500 de WhatsApp: no es definitivo.
    if (!dead || dead.reason === "bad_session") {
      clientIds.push(id);
      continue;
    }
    skipped.push(id);
    // Sin socket no habrá eventos: deja el motivo visible en /api/sessions y /api/status.
    setState(id, { status: "disconnected", reason: String(dead.reason ?? "") });
  }

  if (clientIds.length === 0) {
    logger.info("[session] solo hay sesiones muertas, nada que reconectar al arranque", {
      skippedDead: skipped.length,
    });
    return;
  }

  logger.info("[session] reconectando sesiones persistidas", {
    count: clientIds.length,
    skippedDead: skipped.length,
    clientIds,
  });

  for (const clientId of clientIds) {
    // Escalonar las reconexiones para no saturar la CPU/red al arrancar
    await new Promise((r) => setTimeout(r, RECONNECT_STAGGER_MS));
    getOrCreateClient({ clientId, io }).catch((e) => {
      logger.error("[session] error reconectando sesión persistida", {
        clientId,
        error: e?.message,
      });
    });
  }
}

/**
 * Métricas internas para runtimeMonitor: tamaño de las estructuras en memoria y contadores
 * de aperturas/cierres de socket. Sirven para ver qué crece (y si crece con el churn de
 * reconexiones) mientras se investiga la fuga de heap.
 */
export function getRuntimeStats() {
  const sessionsByStatus = {};
  for (const st of Object.values(SESSION_STATE)) {
    const k = st?.status || "unknown";
    sessionsByStatus[k] = (sessionsByStatus[k] || 0) + 1;
  }

  let messageContext = 0;
  for (const byMsg of MESSAGE_CONTEXT.values()) messageContext += byMsg.size;
  let ackErrors = 0;
  for (const byMsg of MESSAGE_ACK_ERRORS.values()) ackErrors += byMsg.size;

  return {
    sockets: Object.keys(SESSIONS).length,
    sessionsByStatus,
    creating: CREATING.size,
    backoff: BACKOFF.size,
    badSessionStreak: BAD_SESSION_STREAK.size,
    messageContext,
    ackErrors,
    opens: STATS.opens,
    closes: STATS.closes,
  };
}

export const __state = { getState, getSessionView, SESSIONS };
