import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  autoHunt, checkCountryWaRate, ensureHuntTargets, findWaOnWebsite, isInstitution, parseWaFromHtml, pickNextTarget, scoreIcp,
} from "../src/hunt.ts";
import { importLeads, markLead } from "../src/leads.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = ["../schema.sql", ...["002_crm", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines", "011_agent", "013_paso0_autohunt"].map((f) => `../migrations/${f}.sql`)];
  for (let pass = 0; pass < 2; pass++) {
    for (const f of files) {
      for (const stmt of readFileSync(new URL(f, import.meta.url), "utf8").split(";")) {
        try { db.exec(stmt); } catch { /* repetida o pendiente de otra tabla */ }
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

test("isInstitution bloquea instituciones y deja pasar clínicas privadas e inmobiliarias", () => {
  assert.equal(isInstitution("Hospital San Ignacio", "Hospital"), true);
  assert.equal(isInstitution("EPS Sura Sede Norte"), true);
  assert.equal(isInstitution("IMSS Clínica 14"), true);
  assert.equal(isInstitution("Alcaldía de Medellín"), true);
  assert.equal(isInstitution("Clínica Dental Sonrisa Perfecta", "Dentista"), false);
  assert.equal(isInstitution("Tips Dental Studio", "Clínica dental"), false);
  assert.equal(isInstitution("Inmobiliaria El Poblado", "Agencia inmobiliaria"), false);
});

test("scoreIcp calcula puntos 0–100 con tope en 100", () => {
  assert.equal(scoreIcp({ name: "Clínica Dental Implantes", category: "Clínica dental", web: "https://a.com", phone: "573001112233", rating: 4.8 }), 100);
  assert.equal(scoreIcp({ name: "Barrio Café", category: "Cafetería", web: null, phone: "573001112233", rating: 3.9 }), 35);
  assert.equal(scoreIcp({ name: "Inmobiliaria Chicó", category: "Bienes raíces", web: "https://b.com", phone: null, rating: 4.1 }), 65);
});

test("parseWaFromHtml y findWaOnWebsite detectan wa.me y api.whatsapp.com", async () => {
  assert.equal(parseWaFromHtml('<a href="https://wa.me/13055551234">Chat</a>', "US"), "13055551234");
  assert.equal(parseWaFromHtml('<a href="https://wa.me/3055551234">Chat</a>', "US"), "13055551234");
  assert.equal(parseWaFromHtml('<a href="https://api.whatsapp.com/send/?phone=%2B573105551234&text=Hola">WA</a>', "CO"), "573105551234");
  assert.equal(parseWaFromHtml('<a href="tel:3055551234">Llamanos</a>', "US"), null);

  const mockFetch = (async (u: string) => {
    if (u.includes("con-wa")) return new Response('<a href="https://wa.me/13055559876">WhatsApp</a>', { status: 200 });
    return new Response("<html><body>Solo formulario</body></html>", { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(await findWaOnWebsite("https://con-wa.test", mockFetch, "US"), "13055559876");
  assert.equal(await findWaOnWebsite("https://sin-wa.test", mockFetch, "US"), null);
});

test("importLeads bloquea daniel_wa y lines propias, guarda icp_score y markLead guarda discard_reason", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('daniel_wa', '+57 315 268 7848')").run();
  env.DB.raw.prepare("INSERT INTO lines (number, label, created_at) VALUES ('573508650502', 'L1', '2026-12-01T00:00:00Z')").run();

  const r = await importLeads(env, [
    { phone: "573152687848", name: "Daniel Personal", niche: "test", city: "Bogotá", web: null, category: null, rating: 5, confidence: "alta", maps_url: null, icp_score: 90 },
    { phone: "573508650502", name: "QR Propia", niche: "test", city: "Bogotá", web: null, category: null, rating: 5, confidence: "alta", maps_url: null, icp_score: 90 },
    { phone: "573009998877", name: "Clínica Real", niche: "clínicas dentales", city: "Bogotá", web: "https://c.com", category: "Dentista", rating: 4.9, confidence: "alta", maps_url: null, icp_score: 100 },
  ], "test-batch");

  assert.deepEqual(r, { added: 1, repeated: 0, blocked: 2 });
  const row = await env.DB.prepare("SELECT icp_score FROM leads WHERE phone = '573009998877'").first<{ icp_score: number }>();
  assert.equal(row?.icp_score, 100);

  await markLead(env, "573009998877", "descartado", undefined, "sin_wa");
  const d = await env.DB.prepare("SELECT status, discard_reason FROM leads WHERE phone = '573009998877'").first<any>();
  assert.deepEqual({ status: d.status, discard_reason: d.discard_reason }, { status: "descartado", discard_reason: "sin_wa" });
});

test("autoHunt respeta cola>=60, cooldown 30m, tope 4/día, backoff 429, mezcla 70/30 y alerta <5", async () => {
  const env = makeEnv();
  const calls: string[] = [];
  const fakeRun = async (_e: any, id: string, tid?: string) => {
    calls.push(`${id}:${tid}`);
    if (tid) env.DB.raw.prepare("UPDATE hunt_targets SET status = 'cazado', last_hunted_at = '2026-12-01T15:00:00Z' WHERE id = ?").run(tid);
  };

  // 1) Con cola >= 60 no dispara
  for (let i = 0; i < 60; i++) {
    env.DB.raw.prepare("INSERT INTO leads (phone, name, status, created_at, updated_at) VALUES (?, ?, 'cola', '2026-12-01', '2026-12-01')")
      .run(`57300000${String(i).padStart(4, "0")}`, `Lead ${i}`);
  }
  assert.equal(await autoHunt(env, new Date("2026-12-01T15:00:00Z"), fakeRun), "cola suficiente");

  // Vaciamos cola para probar ejecución
  env.DB.raw.prepare("DELETE FROM leads").run();
  const r1 = await autoHunt(env, new Date("2026-12-01T15:00:00Z"), fakeRun);
  assert.match(r1, /^cazado /);
  assert.equal(calls.length, 1);

  // 2) En <30 min bloquea
  assert.equal(await autoHunt(env, new Date("2026-12-01T15:15:00Z"), fakeRun), "esperando 30m");

  // 3) Backoff 429 bloquea aunque pasen 30m
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('hunt_backoff_until', '2026-12-01T16:30:00Z')").run();
  assert.equal(await autoHunt(env, new Date("2026-12-01T15:40:00Z"), fakeRun), "en backoff 429");
  env.DB.raw.prepare("DELETE FROM settings WHERE key = 'hunt_backoff_until'").run();

  // 4) Tope 4/día (ya hubo 1, corremos 3 más cada 35 min)
  await autoHunt(env, new Date("2026-12-01T15:35:00Z"), fakeRun);
  await autoHunt(env, new Date("2026-12-01T16:10:00Z"), fakeRun);
  await autoHunt(env, new Date("2026-12-01T16:45:00Z"), fakeRun);
  assert.equal(calls.length, 4);
  assert.equal(await autoHunt(env, new Date("2026-12-01T17:20:00Z"), fakeRun), "tope diario 4");

  // 5) Día siguiente (Bogotá) vuelve a disparar y tras 7 ganadores toca retador (70/30)
  env.DB.raw.prepare("UPDATE hunt_targets SET status = 'pendiente'").run();
  const rows = env.DB.raw.prepare("SELECT id FROM hunt_targets WHERE tier = 'ganador' LIMIT 7").all() as { id: string }[];
  for (const x of rows) env.DB.raw.prepare("UPDATE hunt_targets SET status = 'cazado' WHERE id = ?").run(x.id);
  const picked = await pickNextTarget(env);
  assert.equal(picked?.tier, "retador");

  // 6) Alerta cuando quedan <5 pendientes
  const pend = env.DB.raw.prepare("SELECT id FROM hunt_targets WHERE status = 'pendiente'").all() as { id: string }[];
  for (const x of pend.slice(3)) env.DB.raw.prepare("UPDATE hunt_targets SET status = 'cazado' WHERE id = ?").run(x.id);
  await autoHunt(env, new Date("2026-12-02T15:00:00Z"), fakeRun);
  const alert = await env.DB.prepare("SELECT text FROM alerts WHERE kind = 'caza'").first<{ text: string }>();
  assert.match(alert?.text ?? "", /quedan solo 3 barrios/i);
});

test("checkCountryWaRate auto-pausa país si últimas 3 zonas (>=10 fichas) bajan de 40 % WA", async () => {
  const env = makeEnv();
  await ensureHuntTargets(env);
  const rows = env.DB.raw.prepare("SELECT id FROM hunt_targets WHERE country = 'US' LIMIT 3").all() as { id: string }[];
  for (const [i, r] of rows.entries()) {
    env.DB.raw.prepare("UPDATE hunt_targets SET status = 'cazado', last_hunted_at = ?, last_found = 20, last_wa = 3, wa_rate = 0.15 WHERE id = ?")
      .run(`2026-12-01T1${i}:00:00Z`, r.id);
  }
  const paused = await checkCountryWaRate(env, "US");
  assert.equal(paused, true);
  const left = await env.DB.prepare("SELECT COUNT(*) n FROM hunt_targets WHERE country = 'US' AND status = 'pendiente'").first<{ n: number }>();
  assert.equal(left?.n, 0);
});
