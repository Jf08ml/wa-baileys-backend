module.exports = {
  apps: [
    {
      name: "wa-backend",
      script: "src/server.js",
      instances: 1,
      exec_mode: "fork",

      // Reinicio suave antes de que V8 agote el heap (tope --max-old-space-size=1400, más abajo).
      // Medido en producción: el proceso moría con "JavaScript heap out of memory" (exit 134)
      // cada ~3 días con el RSS aún por debajo de 1600M, así que el umbral anterior nunca
      // disparaba y el proceso pasaba por una fase de GC en bucle antes de abortar.
      max_memory_restart: "1200M",

      // Reinicio diario a las 03:00 hora Bogotá (08:00 UTC; el VPS corre en UTC).
      // CONTENCIÓN TEMPORAL mientras se localiza la fuga de heap (ver src/utils/runtimeMonitor.js):
      // el crash llegaba a cualquier hora, cortando las ~40 sesiones en horario laboral; así el
      // corte (~1 min) cae de madrugada. Retirar cuando la fuga esté corregida.
      cron_restart: "0 8 * * *",

      // Backoff exponencial entre reinicios: 100 ms → 200 ms → … hasta 16 s.
      // Evita bucles de crash rápidos que saturan logs y CPU.
      exp_backoff_restart_delay: 100,

      // Espera mínima antes de considerar el proceso "estable" (15 s).
      // Reinicios antes de este umbral cuentan como crash para el backoff.
      min_uptime: "15s",

      env: {
        NODE_ENV: "production",
        PORT: process.env.PORT || 3001,
        // Bajar a 1400 deja ~600 MB para OS + Caddy + buffers, evitando el OOM.
        NODE_OPTIONS: "--max-old-space-size=1400",
      },
    },
  ],
};
