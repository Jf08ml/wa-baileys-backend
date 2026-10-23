#!/usr/bin/env node
// Vincula una sesión de WhatsApp por código de vinculación (sin QR ni Socket.IO).
//
// Uso:
//   WA_API_URL=https://wa.tu-dominio.com WA_API_KEY=<clave> \
//     node scripts/link-session.mjs <clientId> <telefono E.164 sin +>
//
// En el teléfono: WhatsApp → Dispositivos vinculados → Vincular un dispositivo
// → "Vincular con el número de teléfono" → escribe el código que imprime.
// Sirve con la API_KEY principal o con una clave de SCOPED_API_KEYS.

const [clientId, phone] = process.argv.slice(2);
const base = (process.env.WA_API_URL || "http://localhost:3001").replace(/\/$/, "");
const key = process.env.WA_API_KEY;

if (!clientId || !phone || !key) {
  console.error("Uso: WA_API_URL=... WA_API_KEY=... node scripts/link-session.mjs <clientId> <telefono>");
  process.exit(1);
}

const headers = { "content-type": "application/json", "x-api-key": key };

async function call(method, path, body) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(data)}`);
  return data;
}

const status = await call("GET", `/status/${encodeURIComponent(clientId)}`);
if (status.code === "ready") {
  console.log(`✅ La sesión "${clientId}" ya está conectada (${status.me?.id ?? ""}).`);
  process.exit(0);
}

await call("POST", "/session/pairing", { clientId, phone: phone.replace(/\D/g, "") });
console.log(`Sesión "${clientId}" solicitada, esperando código…`);

let shown = null;
const deadline = Date.now() + 3 * 60_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2_000));
  const st = await call("GET", `/status/${encodeURIComponent(clientId)}`);
  if (st.code === "ready") {
    console.log(`✅ Vinculada: ${st.me?.id ?? clientId}`);
    process.exit(0);
  }
  if (st.pairingCode && st.pairingCode !== shown) {
    shown = st.pairingCode;
    console.log(`\n🔑 Código de vinculación: ${shown}\n`);
  }
}
console.error("⏱️  Tiempo agotado sin vincular. Vuelve a ejecutar el script.");
process.exit(1);
