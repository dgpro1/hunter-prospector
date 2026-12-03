import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { auditDeliveries, inColdWindow, pickReadyLine, scheduleNextLineSend, tick, zoneFor } from "../src/auto.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = [
    "../schema.sql",
    ...["002_crm", "003_opener_v", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines", "011_agent", "013_paso0_autohunt", "014_paso1_opener", "015_paso2_send"]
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
  DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('auto', 'on')").run();
  return {
    DB, CRM_BASE_URL: "https://crm.test", CRM_CLIENT_ID: "c1", CRM_API_TOKEN: "tok", PUBLIC_URL: "https://cazador.test",
  } as any;
}

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
beforeEach(() => { globalThis.fetch = realFetch; });

test("zoneFor cubre 11 países + 3 husos en EE. UU. y inColdWindow respeta L-V/Sáb/Dom", () => {
  assert.equal(zoneFor("573101112233"), "America/Bogota");
  assert.equal(zoneFor("525511112233"), "America/Mexico_City");
  assert.equal(zoneFor("34611112233"), "Europe/Madrid");
  assert.equal(zoneFor("56911112233"), "America/Santiago");
  assert.equal(zoneFor("51911112233"), "America/Lima");
  assert.equal(zoneFor("5491111112233"), "America/Argentina/Buenos_Aires");
  assert.equal(zoneFor("593991112233"), "America/Guayaquil");
  assert.equal(zoneFor("50688112233"), "America/Costa_Rica");
  assert.equal(zoneFor("50761112233"), "America/Panama");
  assert.equal(zoneFor("18095551234"), "America/Santo_Domingo");
  assert.equal(zoneFor("13055551234"), "America/New_York");
  assert.equal(zoneFor("17135551234"), "America/Chicago");
  assert.equal(zoneFor("13105551234"), "America/Los_Angeles");

  // Miércoles 2026-12-02: 14:00Z = 09:00 Bogotá (sí), 06:00 LA (no)
  assert.equal(inColdWindow("573101112233", new Date("2026-12-02T14:00:00Z")), true);
  assert.equal(inColdWindow("13105551234", new Date("2026-12-02T14:00:00Z")), false);
  // Miércoles 23:31Z = 18:31 Bogotá (fuera)
  assert.equal(inColdWindow("573101112233", new Date("2026-12-02T23:31:00Z")), false);
  // Sábado 2026-12-05: 14:15Z = 09:15 Bogotá (no, abre 09:30), 15:00Z = 10:00 (sí), 18:35Z = 13:35 (no)
  assert.equal(inColdWindow("573101112233", new Date("2026-12-05T14:15:00Z")), false);
  assert.equal(inColdWindow("573101112233", new Date("2026-12-05T15:00:00Z")), true);
  assert.equal(inColdWindow("573101112233", new Date("2026-12-05T18:35:00Z")), false);
  // Domingo 2026-12-06 OFF
  assert.equal(inColdWindow("573101112233", new Date("2026-12-06T15:00:00Z")), false);
});

test("reloj independiente por línea QR, pausa mediodía 35–50m y daily_cap por línea", async () => {
  const env = makeEnv();
  const l1 = { id: "ch1", label: "L1", number: "573508650502", connected: true };
  const l2 = { id: "ch2", label: "L2", number: "573508650522", connected: true };
  const morning = new Date("2026-12-02T15:00:00Z"); // 10:00 COT
  const picked1 = await pickReadyLine(env, [l1, l2], morning);
  assert.equal(picked1?.id, "ch1");

  const s1 = await scheduleNextLineSend(env, l1.number!, morning, () => 0.5);
  assert.equal(s1.lunchBreak, false);
  const gapMin = (Date.parse(s1.nextAt) - morning.getTime()) / 60_000;
  assert.equal(gapMin, 30); // 22 + 0.5 * 16 = 30

  // En el mismo minuto L1 está en pausa, así que toma L2 de forma independiente
  const picked2 = await pickReadyLine(env, [l1, l2], new Date("2026-12-02T15:05:00Z"));
  assert.equal(picked2?.id, "ch2");

  // Mediodía en Bogotá (12:15 COT = 17:15Z) activa descanso 35–50m una vez por día
  const noon = new Date("2026-12-02T17:15:00Z");
  const sNoon = await scheduleNextLineSend(env, l2.number!, noon, () => 0);
  assert.equal(sNoon.lunchBreak, true);
  assert.equal((Date.parse(sNoon.nextAt) - noon.getTime()) / 60_000, 35);
});

test("tick salta hasta 3 not_on_whatsapp, guarda discard_reason y repone desde cola", async () => {
  const env = makeEnv();
  const now = new Date("2026-12-02T15:00:00Z"); // Wed 10:00 COT
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('filled_day', '2026-12-02')").run();
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, opener, opener_v, day, created_at, updated_at) VALUES (?, ?, 'clínicas dentales', 'hoy', 'Hola', 5, '2026-12-02', '2026-12-01', '2026-12-01')")
    .run("573000000001", "Sin WA 1");
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, opener, opener_v, day, created_at, updated_at) VALUES (?, ?, 'clínicas dentales', 'hoy', 'Hola', 5, '2026-12-02', '2026-12-01', '2026-12-01')")
    .run("573000000002", "Sin WA 2");
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, opener, opener_v, day, created_at, updated_at) VALUES (?, ?, 'clínicas dentales', 'hoy', 'Hola', 5, '2026-12-02', '2026-12-01', '2026-12-01')")
    .run("573000000003", "Con WA 3");
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, confidence, rating, icp_score, created_at, updated_at) VALUES (?, ?, 'clínicas dentales', 'cola', 'alta', 4.9, 95, '2026-12-01', '2026-12-01')")
    .run("573000000004", "Repuesto 1");

  globalThis.fetch = (async (input: any, init: any = {}) => {
    const u = String(input);
    if (u.endsWith("/channels")) return new Response(JSON.stringify({ data: [{ id: "ch1", type: "whatsapp_qr", label: "L1", phone_number: "+573508650502", connected: true }] }), { status: 200 });
    if (u.endsWith("/conversations/start")) {
      const b = JSON.parse(init.body);
      if (b.phone === "573000000001" || b.phone === "573000000002") {
        return new Response(JSON.stringify({ detail: "not on whatsapp", code: "not_on_whatsapp" }), { status: 422 });
      }
      return new Response(JSON.stringify({ id: "conv-3", line_number: "573508650502" }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const res = await tick(env, now);
  assert.equal(res, "enviado 573000000003");
  const d1 = await env.DB.prepare("SELECT status, discard_reason FROM leads WHERE phone = '573000000001'").first<any>();
  assert.deepEqual({ status: d1.status, discard_reason: d1.discard_reason }, { status: "descartado", discard_reason: "sin_wa" });
  const r4 = await env.DB.prepare("SELECT status FROM leads WHERE phone = '573000000004'").first<any>();
  assert.equal(r4.status, "hoy"); // Repuesto el mismo día
});

test("afinidad estricta de rescate 48–72h: si su línea original cae espera, si vuelve envía por reply", async () => {
  const env = makeEnv();
  const now = new Date("2026-12-04T15:00:00Z"); // Vie 10:00 COT
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('filled_day', '2026-12-04')").run();
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, stage, line, conversation_id, sent_at, created_at, updated_at) VALUES (?, 'Clínica L1', 'clínicas dentales', 'enviado', 'contactado', '573508650502', 'conv-r1', '2026-12-02T09:00:00Z', '2026-12-01', '2026-12-01')")
    .run("573112223344");

  let onlyL2 = true;
  let repliedConv = "";
  globalThis.fetch = (async (input: any) => {
    const u = String(input);
    if (u.endsWith("/channels")) {
      return new Response(JSON.stringify({
        data: [
          { id: "ch1", type: "whatsapp_qr", label: "L1", phone_number: "+573508650502", connected: !onlyL2 },
          { id: "ch2", type: "whatsapp_qr", label: "L2", phone_number: "+573508650522", connected: true },
        ],
      }), { status: 200 });
    }
    if (u.includes("/reply")) {
      repliedConv = u;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  // L1 caída -> L2 no roba el rescate; espera sin enviar
  assert.equal(await tick(env, now), "nadie en horario");
  assert.equal(repliedConv, "");

  // Vuelve L1 -> dispara rescate por su línea original
  onlyL2 = false;
  assert.equal(await tick(env, now), "rescate 573112223344");
  assert.match(repliedConv, /conv-r1\/reply$/);
});

test("backoff 5xx (5m→15m→30m) sin apagar en 1–2 y apaga en 3 o en 401/403", async () => {
  const env = makeEnv();
  const base = new Date("2026-12-02T15:00:00Z");
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('filled_day', '2026-12-02')").run();
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, opener, opener_v, day, created_at, updated_at) VALUES ('573100001122', 'Lead 5xx', 'clínicas dentales', 'hoy', 'Hola', 5, '2026-12-02', '2026-12-01', '2026-12-01')").run();

  let status = 502;
  globalThis.fetch = (async (input: any) => {
    const u = String(input);
    if (u.endsWith("/channels")) return new Response(JSON.stringify({ data: [{ id: "ch1", type: "whatsapp_qr", label: "L1", phone_number: "+573508650502", connected: true }] }), { status: 200 });
    if (u.endsWith("/conversations/start")) return new Response(JSON.stringify({ detail: "upstream err" }), { status });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  // Fallo 1 -> backoff 5m, auto sigue 'on'
  assert.equal(await tick(env, base), "backoff 5xx");
  assert.equal((await env.DB.prepare("SELECT value FROM settings WHERE key = 'auto'").first<any>()).value, "on");
  assert.equal(await tick(env, new Date(base.getTime() + 2 * 60_000)), "en backoff 5xx");

  // Fallo 2 tras 6m -> backoff 15m, auto sigue 'on'
  const t2 = new Date(base.getTime() + 6 * 60_000);
  assert.equal(await tick(env, t2), "backoff 5xx");
  assert.equal((await env.DB.prepare("SELECT value FROM settings WHERE key = 'auto'").first<any>()).value, "on");

  // Fallo 3 tras 16m -> backoff 30m y auto = 'off' + alerta
  const t3 = new Date(t2.getTime() + 16 * 60_000);
  assert.equal(await tick(env, t3), "backoff 5xx");
  assert.equal((await env.DB.prepare("SELECT value FROM settings WHERE key = 'auto'").first<any>()).value, "off");

  // 403 corta de inmediato
  env.DB.raw.prepare("UPDATE settings SET value = 'on' WHERE key = 'auto'").run();
  env.DB.raw.prepare("DELETE FROM settings WHERE key = 'send_backoff_until'").run();
  status = 403;
  assert.equal(await tick(env, new Date(t3.getTime() + 40 * 60_000)), "error auth");
  assert.equal((await env.DB.prepare("SELECT value FROM settings WHERE key = 'auto'").first<any>()).value, "off");
});

test("auditDeliveries activa Auto-Escudo 50% si >=30% de entregas fallan", async () => {
  const env = makeEnv();
  const now = new Date("2026-12-02T16:00:00Z");
  env.DB.raw.prepare("INSERT INTO lines (number, label, created_at) VALUES ('573508650502', 'L1', '2026-11-10T00:00:00Z')").run();
  for (let i = 0; i < 6; i++) {
    env.DB.raw.prepare("INSERT INTO leads (phone, name, status, line, conversation_id, sent_at, created_at, updated_at) VALUES (?, 'L', 'enviado', '573508650502', ?, '2026-12-02T14:00:00Z', '2026-12-01', '2026-12-01')")
      .run(`57322000000${i}`, `c-${i}`);
  }
  globalThis.fetch = (async (input: any) => {
    const u = String(input);
    const id = u.match(/\/conversations\/(c-\d)\/messages/)?.[1];
    const failed = id === "c-0" || id === "c-1"; // 2 / 6 = 33.3%
    return new Response(JSON.stringify({ data: [{ role: "assistant", kind: "message", delivery_status: failed ? "failed" : "delivered" }] }), { status: 200 });
  }) as typeof fetch;

  const r = await auditDeliveries(env, now);
  assert.equal(r, "auditadas 1 líneas");
  const lineRow = await env.DB.prepare("SELECT shield_factor, shield_until FROM lines WHERE number = '573508650502'").first<any>();
  assert.equal(lineRow.shield_factor, 0.5);
  assert.ok(Date.parse(lineRow.shield_until) > now.getTime());
});
