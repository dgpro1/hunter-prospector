import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { effectiveDailyQuota, lineDailyCap, triggerLineShield } from "../src/lines.ts";
import { buildOpener, greetingFor } from "../src/offers.ts";
import { fillToday, markLead, markRescueSent, pickRescueLead, pickVariant, topUpToday } from "../src/leads.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = [
    "../schema.sql",
    ...["002_crm", "003_opener_v", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines", "011_agent", "013_paso0_autohunt", "014_paso1_opener"]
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
    DB, CRM_BASE_URL: "https://crm.test", CRM_CLIENT_ID: "c1", CRM_API_TOKEN: "x", PUBLIC_URL: "https://cazador.test",
  } as any;
}

test("lineDailyCap y effectiveDailyQuota escalan por warm-up (8→15→20) y Auto-Escudo 50%", async () => {
  const now = new Date("2026-12-01T15:00:00Z");
  assert.equal(lineDailyCap({ number: "1", created_at: "2026-11-30T00:00:00Z" }, now), 8);
  assert.equal(lineDailyCap({ number: "1", created_at: "2026-11-22T00:00:00Z" }, now), 15);
  assert.equal(lineDailyCap({ number: "1", created_at: "2026-11-10T00:00:00Z" }, now), 20);
  assert.equal(lineDailyCap({
    number: "1", created_at: "2026-11-10T00:00:00Z", shield_factor: 0.5, shield_until: "2026-12-03T15:00:00Z",
  }, now), 10);

  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO lines (number, label, created_at) VALUES (?, ?, ?)").run("573508650502", "L1", "2026-11-10T00:00:00Z");
  env.DB.raw.prepare("INSERT INTO lines (number, label, created_at) VALUES (?, ?, ?)").run("573508650522", "L2", "2026-11-29T00:00:00Z");
  assert.equal(await effectiveDailyQuota(env, now), 28); // 20 + 8

  await triggerLineShield(env, "573508650502", "2 quejas", 48, 0.5, now);
  assert.equal(await effectiveDailyQuota(env, now), 18); // 10 + 8
  const alert = await env.DB.prepare("SELECT text FROM alerts WHERE kind = 'linea'").first<{ text: string }>();
  assert.match(alert?.text ?? "", /Auto-Escudo/i);
});

test("greetingFor por hora local y buildOpener dynamic varía con spintax + audience/goal", () => {
  const utc15 = new Date("2026-12-01T15:00:00Z"); // 16h Madrid, 10h Bogotá, 09h CDMX
  assert.equal(greetingFor("34611223344", utc15), "Buenas tardes");
  assert.equal(greetingFor("573101112233", utc15), "Buenos días");
  assert.equal(greetingFor("34611223344", new Date("2026-12-01T20:00:00Z")), "Buenas noches");

  const offer = {
    niche: "inmobiliarias", result: "calificar compradores", timeframe: "30 días", pain: "perder leads",
    question_a: null, cta_b: null, audience: "compradores VIP", goal: "calificar compradores y agendar visitas",
  };
  const m1 = buildOpener({ name: "Inmobiliaria Chicó", phone: "573101112233" }, offer, "B", { dynamic: true, now: utc15 });
  const m2 = buildOpener({ name: "Inmobiliaria Chicó", phone: "573101112234" }, offer, "B", { dynamic: true, now: utc15 });
  assert.match(m1, /^Buenos días|^¡Buenos días/);
  assert.match(m1, /compradores VIP/);
  assert.notEqual(m1, m2);
});

test("fillToday mezcla 70/30 ganador/retador ordenado por icp_score DESC y topUpToday repone al descartar", async () => {
  const env = makeEnv();
  const now = new Date("2026-12-01T16:00:00Z");
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('daily_quota', '10')").run();
  env.DB.raw.prepare("INSERT INTO offers (niche_key, niche, result, timeframe, pain, status, updated_at) VALUES ('inmobiliarias', 'inmobiliarias', 'agendar visitas', '30 días', 'perder leads', 'aprobada', '2026-12-01')").run();

  for (let i = 0; i < 8; i++) {
    env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, confidence, rating, icp_score, created_at, updated_at) VALUES (?, ?, 'clínicas dentales', 'cola', 'alta', 4.8, ?, '2026-12-01', '2026-12-01')")
      .run(`5730000001${i}`, `Dental ${i}`, 60 + i * 5);
  }
  for (let i = 0; i < 5; i++) {
    env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, confidence, rating, icp_score, created_at, updated_at) VALUES (?, ?, 'inmobiliarias', 'cola', 'alta', 4.9, ?, '2026-12-01', '2026-12-01')")
      .run(`5730000002${i}`, `Inmob ${i}`, 70 + i * 5);
  }

  const picked = await fillToday(env, now);
  assert.equal(picked, 10);
  const winCount = (await env.DB.prepare("SELECT COUNT(*) n FROM leads WHERE status = 'hoy' AND niche = 'clínicas dentales'").first<{ n: number }>())?.n;
  const chalCount = (await env.DB.prepare("SELECT COUNT(*) n FROM leads WHERE status = 'hoy' AND niche = 'inmobiliarias'").first<{ n: number }>())?.n;
  assert.deepEqual({ winCount, chalCount }, { winCount: 7, chalCount: 3 });

  // Descartamos 1 por sin_wa y topUpToday debe reponer desde cola en el mismo día
  const one = await env.DB.prepare("SELECT phone FROM leads WHERE status = 'hoy' LIMIT 1").first<{ phone: string }>();
  await markLead(env, one!.phone, "descartado", undefined, "sin_wa");
  const topped = await topUpToday(env, now);
  assert.equal(topped, 1);
  const activeHoy = (await env.DB.prepare("SELECT COUNT(*) n FROM leads WHERE status = 'hoy'").first<{ n: number }>())?.n;
  assert.equal(activeHoy, 10);
});

test("pickVariant usa 50/50 <60 envíos y 80/20 >=60 envíos", async () => {
  const env = makeEnv();
  // <60 envíos -> 50/50
  for (let i = 0; i < 20; i++) {
    env.DB.raw.prepare("INSERT INTO leads (phone, name, status, variant, stage, created_at, updated_at) VALUES (?, 'L', 'enviado', ?, 'contactado', '2026-12-01', '2026-12-01')")
      .run(`57310000${String(i).padStart(4, "0")}`, i % 2 === 0 ? "A" : "B");
  }
  const early = [0, 1, 2, 3, 4].map(async (i) => pickVariant(env, i));
  assert.deepEqual(await Promise.all(early), ["A", "B", "A", "B", "A"]);

  // >=60 envíos (35 A con 10 respuestas positivas, 35 B con 2 respuestas) -> 80/20 a favor de A
  env.DB.raw.prepare("DELETE FROM leads").run();
  for (let i = 0; i < 35; i++) {
    env.DB.raw.prepare("INSERT INTO leads (phone, name, status, variant, stage, created_at, updated_at) VALUES (?, 'LA', 'enviado', 'A', ?, '2026-12-01', '2026-12-01')")
      .run(`57320000${String(i).padStart(4, "0")}`, i < 10 ? "respondio" : "contactado");
    env.DB.raw.prepare("INSERT INTO leads (phone, name, status, variant, stage, created_at, updated_at) VALUES (?, 'LB', 'enviado', 'B', ?, '2026-12-01', '2026-12-01')")
      .run(`57330000${String(i).padStart(4, "0")}`, i < 2 ? "respondio" : "contactado");
  }
  const batch = await Promise.all(Array.from({ length: 10 }, (_, i) => pickVariant(env, i)));
  assert.equal(batch.filter((v) => v === "A").length, 8);
  assert.equal(batch.filter((v) => v === "B").length, 2);
});

test("pickRescueLead elige solo 48–72h sin respuesta, respeta OFF y markRescueSent evita repetir", async () => {
  const env = makeEnv();
  const now = new Date("2026-12-04T15:00:00Z");
  // Muy reciente (24h) -> NO
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, sent_at, created_at, updated_at) VALUES ('573001110001', 'Reciente', 'enviado', 'contactado', '2026-12-03T15:00:00Z', '2026-12-01', '2026-12-01')").run();
  // Muy viejo (90h) -> NO
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, sent_at, created_at, updated_at) VALUES ('573001110002', 'Viejo', 'enviado', 'contactado', '2026-11-30T20:00:00Z', '2026-11-30', '2026-11-30')").run();
  // En ventana 55h sin respuesta -> SÍ
  env.DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, stage, sent_at, created_at, updated_at) VALUES ('573001110003', 'Clínica Ideal', 'clínicas dentales', 'enviado', 'contactado', '2026-12-02T08:00:00Z', '2026-12-01', '2026-12-01')").run();

  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('rescue_enabled', 'off')").run();
  assert.equal(await pickRescueLead(env, now), null);

  env.DB.raw.prepare("UPDATE settings SET value = 'on' WHERE key = 'rescue_enabled'").run();
  const pick = await pickRescueLead(env, now);
  assert.equal(pick?.lead.phone, "573001110003");
  assert.match(pick?.text ?? "", /Clínica Ideal/);

  await markRescueSent(env, "573001110003", now);
  assert.equal(await pickRescueLead(env, now), null);
});
