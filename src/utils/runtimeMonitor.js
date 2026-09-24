// src/utils/runtimeMonitor.js
// Snapshot periódico de memoria y estructuras internas. Existe para encontrar una fuga de
// heap: el proceso muere con "JavaScript heap out of memory" (exit 134) cada ~3 días y no
// hay forma de saber qué crece sin una serie de datos. Buscar en los logs de PM2:
//   grep -a "\[monitor\] runtime" ~/.pm2/logs/wa-backend-out.log
import v8 from "v8";
import { monitorEventLoopDelay } from "perf_hooks";
import { logger } from "./logger.js";
import { getRuntimeStats } from "../sessions/baileysManager.js";
import { getBulkStats } from "../bulk/bulkManager.js";

const INTERVAL_MS = 5 * 60_000;
const mb = (bytes) => Math.round(bytes / 1024 / 1024);
const ms = (ns) => Math.round(ns / 1e5) / 10; // ns → ms con 1 decimal

export function startRuntimeMonitor(io) {
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();

  const timer = setInterval(() => {
    try {
      const m = process.memoryUsage();

      // Timers/sockets/etc. vivos por tipo: si crecen sin límite, hay algo que no se cierra.
      const handles = {};
      for (const kind of process.getActiveResourcesInfo?.() ?? []) {
        handles[kind] = (handles[kind] || 0) + 1;
      }

      logger.info("[monitor] runtime", {
        uptimeH: Math.round((process.uptime() / 3600) * 100) / 100,
        heapUsedMB: mb(m.heapUsed),
        heapTotalMB: mb(m.heapTotal),
        heapLimitMB: mb(v8.getHeapStatistics().heap_size_limit),
        rssMB: mb(m.rss),
        externalMB: mb(m.external),
        arrayBuffersMB: mb(m.arrayBuffers),
        loopDelayP99Ms: ms(loopDelay.percentile(99)),
        loopDelayMaxMs: ms(loopDelay.max),
        ioClients: io.engine.clientsCount,
        handles,
        ...getRuntimeStats(),
        bulk: getBulkStats(),
      });
      loopDelay.reset();
    } catch (e) {
      logger.warn("[monitor] error al tomar snapshot", { error: e?.message });
    }
  }, INTERVAL_MS);
  timer.unref();
}
