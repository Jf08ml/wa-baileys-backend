# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

Multi-tenant WhatsApp gateway built on Baileys (`baileys@7.2.2`, pinned exactly because of the patch below), Express and Socket.IO. Each tenant is identified by a `clientId` and gets its own WhatsApp socket. It serves the AgenditApp ("agenda-backend") system: that system sends messages through this API, and this service sends delivery statuses and inbound messages back to it. Code comments, logs and commit messages are written in Spanish.

## Commands

- `npm install`: its `postinstall` step runs `patch-package`, which applies [patches/baileys+7.2.2.patch](patches/baileys+7.2.2.patch). The patch makes Baileys report its platform as `MACOS` instead of `WEB` (since 7.1 that line is a ternary that picks `ANDROID` when `browser[1]` contains "android"; none of our fingerprints do). If you bump the Baileys version, the patch must be regenerated: delete the old patch, install the new version, edit `node_modules/baileys/lib/Utils/validate-connection.js`, then run `npx patch-package baileys`. `sharp` is a direct dependency because Baileys 7.1 made it an optional peer; without it, image messages are sent without a thumbnail.
- `npm run dev`: runs Node with `--watch`.
- `npm start`: production start.
- Production runs under PM2 with [ecosystem.config.cjs](ecosystem.config.cjs) (`pm2 start ecosystem.config.cjs`). That file sets a 1400 MB heap, `max_memory_restart: 1200M`, and a daily restart at 08:00 UTC. The daily restart is a temporary workaround while a heap leak is investigated.

There are no tests, linter or build step. The project is plain ESM JavaScript (`"type": "module"`) and needs Node 20 or later.

Required env vars: `API_KEY` and `WS_JWT_SECRET`. The process exits at startup if either is missing; note that `WS_JWT_SECRET` is missing from `.env.example`. `AUTH_ROOT` (default `/opt/wa/auth`) is where session credentials are stored, so set it to a local path when developing on Windows. `AGENDITAPP_BACKEND_URL` and `WA_AGENT_SECRET` are optional; if either is unset, all forwarding to the backend is silently skipped.

## Architecture

**Entry point: [src/server.js](src/server.js).**
- Every `/api` route requires the `x-api-key` header and is rate limited.
- The Socket.IO `io` instance is injected into Express as `req.io`.
- Socket clients can authenticate with the API key or with a short-lived HS256 JWT (`issuer: "agenda-backend"`). When a JWT is used, its `clientId` claim auto-joins the socket to that room.
- Each socket joins the room named after its `clientId`, and every session event goes to that room. On join, `syncCurrentState` replays the last known status, QR code and pairing code, because those events may have fired before the socket finished joining.
- Global `unhandledRejection` and `uncaughtException` handlers log the error and deliberately do **not** exit; PM2 owns the process lifecycle.
- At startup, `reconnectPersistedSessions` reconnects every session that has credentials on disk, waiting 1 s between sessions.

**Session engine: [src/sessions/baileysManager.js](src/sessions/baileysManager.js).** This file holds most of the logic. All state lives in process memory, keyed by `clientId`:
- `SESSIONS`: the live socket for each client.
- `SESSION_STATE`: status, reason, last QR payload, last pairing payload, `me`.
- `CREATING`: a promise mutex in `getOrCreateClient` that prevents two sockets from being created for the same client.
- `DESTROYING`: marks an intentional logout or restart so the close handler does not reconnect.
- `BACKOFF`: the reconnect attempt counter. Delays are 2 s, 5 s, 10 s, then 30 s.

The `connection.update` close handler decides what happens next based on the disconnect code:
- If the client is in `DESTROYING`, stop.
- On `multideviceMismatch`, delete the auth directory and stop.
- If a QR code expired without ever being scanned (408 with "QR refs" on a socket that never opened), stop to avoid an endless QR loop.
- On `loggedOut`, `forbidden` or `connectionReplaced`, stop.
- On `badSession` (500), reconnect with backoff like any recoverable close, but from the 3rd consecutive 500 without the socket opening, space the retries out (5, 10, 20, then 30 min, ±20 %) and never give up. A 500 while connecting (`Connection Failure`) is a WhatsApp server error: on 2026-12-14 it hit almost every session within 20 minutes, and the old rule (mark dead after 3) left only 3 of 27 to reconnect at the next start. Startup also retries old `dead.json` files whose reason is `bad_session`. Never delete credentials on a 500: up to 7.1 Baileys assigned 500 to any `<stream:error>` it didn't recognize (WhiskeySockets/Baileys#2899), not to a corrupt session. Since 7.2 those arrive as 408 (`connectionLost`) and take the normal backoff path. In December 2026 all 119 production 500s were `Stream Errored (ack)` from unacknowledged contact statuses (#2858, fixed in 7.1.1). Deleting the credentials made 24 businesses scan the QR again, one of them 45 times.
- Otherwise, reconnect with backoff.

A 401, a 403 or a QR timeout on an already-linked account writes `dead.json` into the session's auth directory, and startup reconnection skips any session with that file. Each session's auth directory `AUTH_ROOT/<clientId>/` contains `creds.json` (Baileys multi-file auth), `fingerprint.json` and, when present, `dead.json`. Since 7.2 Baileys also stores one `message-secret` record per message, with no age limit; `withoutMessageSecrets` drops those writes, because one file per message would exhaust the disk's inodes and they are only needed for poll votes, encrypted edits and reactions. Remove it only together with a move to a database-backed store. The browser fingerprint is chosen at random once per session and then kept, because changing it would look like bot behavior.

The WA Web version is the one bundled with the installed Baileys (`DEFAULT_CONNECTION_CONFIG.version`, read in `initBaileysVersion`). It used to be pinned by hand to avoid the 405 error from WhiskeySockets/Baileys#2370; since 7.0.x an outdated build is what causes the 405, so it is no longer pinned. `fetchLatestBaileysVersion` is not used, because it makes a network call on every start. Since 7.1, if `creds.json` cannot be read and has no valid `.bak`, `useMultiFileAuthState` throws `AuthFileCorruptError`. The auth directory is then deleted and the session starts clean with a new QR code; if nobody scans it, the QR-expired rule stops it. Every `sendMessage` call is wrapped in a 30 s timeout and passes `linkPreview: null` (link-preview-js has a known SSRF issue). Listener code must catch all of its own errors and must never throw.

**Delivery tracking and inbound messages:**
- If a send includes an `externalRef`, it is saved in `MESSAGE_CONTEXT` (kept for 6 h). Later `messages.update` acks are posted to `${AGENDITAPP_BACKEND_URL}/api/wa-agent/status`.
- Error acks are saved in `MESSAGE_ACK_ERRORS`. They can arrive after `sendMessage` has already resolved; 463 means the account is restricted.
- Inbound text in `messages.upsert` (`notify` only, no groups) is posted to `/api/wa-agent/message`. When WhatsApp uses LID addressing, the sender's phone JID is read from `remoteJidAlt`.

**Bulk campaigns: [src/bulk/bulkManager.js](src/bulk/bulkManager.js).**
- Campaigns, opt-in/opt-out lists, the blacklist and daily counters all live in memory, so they are lost on restart.
- Each client has its own Bottleneck limiter, with a random 6 to 10 s gap between messages and a cap of 400 messages per day. [src/jobs/reminderJob.js](src/jobs/reminderJob.js) resets that cap at midnight Bogotá time.
- After each send, the manager waits 5 s and checks `getAckError`. A 463 ack counts the message as skipped and blacklists the number instead of counting it as sent.
- Progress is emitted to the client's room as `bulk_update` events.

**Observability:**
- [src/utils/logger.js](src/utils/logger.js) writes structured logs to the console and to a 200-entry ring buffer ([logBuffer.js](src/utils/logBuffer.js)). The buffer is broadcast as Socket.IO `log` events and served at `GET /api/logs`.
- [runtimeMonitor.js](src/utils/runtimeMonitor.js) logs a `[monitor] runtime` snapshot every 5 min with heap usage, event-loop delay, active handles and sizes of the internal maps. It exists to track down the heap leak; if you add a long-lived in-memory map, include its size in `getRuntimeStats` or `getBulkStats`.

## Background docs

[AUDITORIA_TECNICA.md](AUDITORIA_TECNICA.md) is a technical audit and [REFACTOR_ESTABILIDAD.md](REFACTOR_ESTABILIDAD.md) is a before/after log of the stability refactor. Both are dated 2026-02-27 and explain why the mutex, backoff and no-reconnect rules exist. Line numbers in them may be stale.
