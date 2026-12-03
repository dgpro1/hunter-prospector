import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { analyze, detectAutoType } from "../src/brain.ts";
import {
  addDncBoth, enqueueWebhookDebounce, inspectInboundMedia, isBlockedDnc, processPendingWebhooks, retryWebhookFailures,
} from "../src/webhook.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = [
    "../schema.sql",
    ...["002_crm", "003_opener_v", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines", "010_auto_messages", "011_agent", "013_paso0_autohunt", "014_paso1_opener", "015_paso2_send", "016_paso3_webhook"]
      .map((f) => `../migrations/${f}.sql`),
  ];
  for (let pass = 0; pass < 2; pass++) {
    for (const f of files) {
      const sql = readFileSync(new URL(f, import.meta.url), "utf8").replace(/--[^\n]*/g, "");
      for (const stmt of sql.split(";")) {
        try { db.exec(stmt); } catch { /* ya aplicada */ }
      }
    }
  }
  const prep = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => prep(sql, a),
    first: async () => (db.prepare(sql).get(...(args as any[])) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as any[])) }),
    run: async () => { const r = db.prepare(sql).run(...(args as any[])); return { meta: { changes: Number(r.changes) } }; },
  });
  return { raw: db, prepare: (sql: string) => prep(sql) };
}

function makeEnv() {
  const DB = fakeD1();
  return {
    DB, CLASSIFY_MODEL: "m", CRM_BASE_URL: "https://crm.test", CRM_CLIENT_ID: "c1", CRM_API_TOKEN: "tok", PUBLIC_URL: "https://cazador.test",
    AI: { run: async () => ({ response: '{"auto":false,"who":"equipo","intent":"otro","summary":"Test"}' }) },
  } as any;
}

test("detectAutoType ES/EN distingue menu_bot, ausencia, bienvenida y no corta recepcionista a 10 s", () => {
  assert.equal(detectAutoType("Marca 1 para citas, marca 2 para urgencias", 30), "menu_bot");
  assert.equal(detectAutoType("Please reply with 1 for Sales or 2 for Support", 45), "menu_bot");
  assert.equal(detectAutoType("We are currently unavailable. Automated response.", 600), "ausencia");
  assert.equal(detectAutoType("Thanks for reaching out to Miami Smile! How can we help?", 40), "bienvenida");
  assert.equal(detectAutoType("Hola", 5), "bienvenida");
  assert.equal(detectAutoType("Hola buenos días, con quién hablo?", 10), null);
});

test("analyze detecta hostil_spam y derivacion con reglas finas", async () => {
  const env = makeEnv();
  const h = await analyze(env, [], "Dejen de mandar spam o los voy a reportar", 300);
  assert.deepEqual({ auto: h.auto, intent: h.intent }, { auto: false, intent: "hostil_spam" });

  const d = await analyze(env, [], "Escribe al correo gerencia@clinica.com por favor", 300);
  assert.deepEqual({ auto: d.auto, intent: d.intent }, { auto: false, intent: "derivacion" });
});

test("inspectInboundMedia detecta audio sin texto vs audio con transcripción", () => {
  const noText = inspectInboundMedia({ message_type: "audio", content: "[audio]" });
  assert.deepEqual(noText, { isAudio: true, hasText: false, text: "" });

  const attachNoText = inspectInboundMedia({ content: "", attachments: [{ type: "audio/ogg" }] });
  assert.deepEqual(attachNoText, { isAudio: true, hasText: false, text: "" });

  const withTrans = inspectInboundMedia({ message_type: "voice", content: "[audio]", transcription: "Sí me interesa ver la demo mañana" });
  assert.deepEqual(withTrans, { isAudio: true, hasText: true, text: "Sí me interesa ver la demo mañana" });
});

test("addDncBoth + isBlockedDnc bloquean por phone y contact_id (doble llave)", async () => {
  const env = makeEnv();
  await addDncBoth(env, ["+57 310 555 9988", "contact-42"], "no_interesa", "2026-12-02T10:00:00Z");
  assert.equal(await isBlockedDnc(env, ["contact-42"]), true);
  assert.equal(await isBlockedDnc(env, ["573105559988"]), true);
  assert.equal(await isBlockedDnc(env, ["573000000000", "contact-99"]), false);
});

test("enqueueWebhookDebounce agrupa globos seguidos 20 s y processPendingWebhooks ejecuta una vez", async () => {
  const env = makeEnv();
  const t0 = new Date("2026-12-02T10:00:00Z");
  await enqueueWebhookDebounce(env, { conversation_id: "conv-1", contact_id: "c1", content: "Hola" }, t0, 20);
  await enqueueWebhookDebounce(env, { conversation_id: "conv-1", contact_id: "c1", content: "Me interesa la demo" }, new Date("2026-12-02T10:00:08Z"), 20);

  const seen: any[] = [];
  // Antes de los 20 s desde el último globo (10:00:28) no se dispara
  assert.equal(await processPendingWebhooks(env, async (_e, d) => { seen.push(d); }, new Date("2026-12-02T10:00:20Z")), 0);
  assert.equal(await processPendingWebhooks(env, async (_e, d) => { seen.push(d); }, new Date("2026-12-02T10:00:29Z")), 1);
  assert.equal(seen[0].content, "Hola\nMe interesa la demo");
});

test("retryWebhookFailures reintenta 2 veces cada 3 min y alerta en Telegram tras 2 fallos", async () => {
  const env = makeEnv();
  const t0 = new Date("2026-12-02T10:00:00Z");
  await enqueueWebhookDebounce(env, { conversation_id: "conv-err", content: "Hola" }, t0, 20);
  await processPendingWebhooks(env, async () => { throw new Error("CRM timeout"); }, new Date("2026-12-02T10:00:25Z"));

  // Reintento 1 (a +3m) falla → attempts pasa a 1
  await retryWebhookFailures(env, async () => { throw new Error("CRM 502"); }, new Date("2026-12-02T10:04:00Z"));
  const mid = await env.DB.prepare("SELECT attempts FROM webhook_failures WHERE conversation_id = 'conv-err'").first<{ attempts: number }>();
  assert.equal(mid?.attempts, 1);

  // Reintento 2 (a +3m) falla → elimina fila y crea alerta 'webhook'
  await retryWebhookFailures(env, async () => { throw new Error("CRM down"); }, new Date("2026-12-02T10:08:00Z"));
  const left = await env.DB.prepare("SELECT COUNT(*) n FROM webhook_failures").first<{ n: number }>();
  assert.equal(left?.n, 0);
  const alert = await env.DB.prepare("SELECT kind, text FROM alerts WHERE kind = 'webhook'").first<any>();
  assert.match(alert?.text ?? "", /Webhook falló 2 reintentos/);
});
