import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { cleanThink, complete, modelsFor } from "../src/llm.ts";
import { compileDemoPrompt, nicheOf } from "../src/demoPrompt.ts";
import { createDemo, renderDemo } from "../src/demo.ts";
import {
  agentCases, agentCron, agentTurn, DEFAULT_AGENT_CASES, FOLLOWUP_HOURS, parseDecision, returnToAgent, sendDraft, SOMBRA_TARGET, systemPrompt,
} from "../src/agent.ts";
import { api } from "../src/api.ts";
import type { Msg } from "../src/timer.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = [
    "../schema.sql",
    ...["002_crm", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines", "010_auto_messages", "011_agent", "013_paso0_autohunt", "014_paso1_opener", "015_paso2_send", "016_paso3_webhook", "017_paso4_agent"]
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

const CONV = "44444444-4444-4444-4444-444444444444";
const LEAD = "5213399998888";
const AT = new Date("2026-11-20T18:00:00Z"); // Viernes 12:00 PM México / 1:00 PM Colombia
const realFetch = globalThis.fetch;

let crmMessages: Msg[] = [];
let availability: string[] = [];
let calls: { url: string; method: string; body: any }[] = [];
let replyFails = false;
let openRouterReply: string | ((model: string) => string) = "";
let aiFallbackReply = '{"action":"responder","message":"Fallback Workers AI","price":false,"reason":"ai"}';

function makeEnv(overrides: Record<string, unknown> = {}) {
  const DB = fakeD1();
  DB.raw.prepare("INSERT INTO leads (phone, name, niche, status, stage, created_at, updated_at, conversation_id) VALUES (?, ?, ?, 'enviado', 'respondio', ?, ?, ?)")
    .run(LEAD, "Espacio Inmobiliario", "inmobiliarias", "2026-11-19T10:00:00Z", "2026-11-19T10:00:00Z", CONV);
  DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_mode', 'sombra')").run();
  return {
    DB,
    CRM_BASE_URL: "https://crm.test",
    CRM_CLIENT_ID: "client-1",
    CRM_API_TOKEN: "tok",
    PUBLIC_URL: "https://cazador.test",
    OPENROUTER_API_KEY: "or-key",
    LLM_MODELS: "model-a:free,model-b:free",
    CLASSIFY_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    AI: { run: async () => ({ response: aiFallbackReply }) },
    ...overrides,
  } as any;
}

beforeEach(() => {
  crmMessages = [];
  calls = [];
  replyFails = false;
  availability = ["2026-11-21T15:00:00Z", "2026-11-21T20:00:00Z", "2026-11-22T15:00:00Z"];
  openRouterReply = JSON.stringify({ action: "responder", message: "¿Qué te pareció la demo?", price: false, reason: "ok" });
  aiFallbackReply = '{"action":"responder","message":"Fallback Workers AI","price":false,"reason":"ai"}';
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method ?? "GET", body });
    const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/appointments/availability")) return ok({ days: [{ date: "2026-11-21", slots: availability.map((s) => ({ start_time: s })) }] });
    if (url.endsWith("/appointments")) return ok({ id: "appt-1" }, 201);
    if (url.includes("/messages")) return ok({ data: crmMessages });
    if (url.includes("/reply")) return replyFails ? ok({ detail: "crm error" }, 500) : ok({ ok: true });
    if (url.includes("openrouter.ai")) {
      const content = typeof openRouterReply === "function" ? openRouterReply(body?.model ?? "") : openRouterReply;
      return ok({ choices: [{ message: { content } }] });
    }
    return ok({});
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

const msg = (role: string, content: string, created_at: string, sender_type = role === "user" ? "visitor" : "human"): Msg =>
  ({ role, content, created_at, sender_type, kind: "message" });

test("cleanThink y complete: limpia <think>, hace fallback entre modelos :free y hacia Workers AI, y tolera falta de API key", async () => {
  assert.equal(cleanThink("<think>razonamiento</think>\nHola"), "Hola");
  assert.equal(cleanThink("<think>truncado sin cierre"), "");

  const env = makeEnv();
  // Primer modelo devuelve solo <think>, segundo devuelve respuesta real
  openRouterReply = (m) => (m === "model-a:free" ? "<think>solo pensamiento</think>" : "<think>ok</think>Respuesta limpia");
  const out = await complete(env, [{ role: "user", content: "hola" }], 100);
  assert.equal(out, "Respuesta limpia");
  assert.equal(calls.filter((c) => c.url.includes("openrouter.ai")).length, 2);

  // Ambos OpenRouter devuelven <think> truncado -> cae a Workers AI (que también limpia <think>)
  calls = [];
  openRouterReply = "<think>truncado";
  aiFallbackReply = "<think>interno</think>Desde Workers AI";
  assert.equal(await complete(env, [{ role: "user", content: "hola" }], 100), "Desde Workers AI");

  // Sin OPENROUTER_API_KEY no intenta fetch a openrouter.ai y va directo a Workers AI
  calls = [];
  const noKeyEnv = makeEnv({ OPENROUTER_API_KEY: "", LLM_MODELS: undefined, OPENROUTER_MODEL: undefined });
  assert.deepEqual(modelsFor(noKeyEnv), []);
  assert.equal(await complete(noKeyEnv, [{ role: "user", content: "hola" }], 100), "Desde Workers AI");
  assert.equal(calls.filter((c) => c.url.includes("openrouter.ai")).length, 0);
});

test("parseDecision limpia <think> y fences markdown, y valida objeto JSON", () => {
  const raw = '<think>pensando...</think>\n```json\n{"action":"responder","message":"Hola, claro","slot":null,"price":false,"reason":"ok"}\n```';
  assert.deepEqual(parseDecision(raw, 2), { action: "responder", message: "Hola, claro", slot: null, price: false, reason: "ok" });
  assert.equal(parseDecision("[]", 2).action, "traspaso");
  assert.equal(parseDecision("<think>truncado", 2).action, "traspaso");
});

test("agent_cases reales por defecto en migración, agentTurn y simulateAgent", async () => {
  const env = makeEnv();
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'agent_cases'").first<{ value: string }>();
  assert.match(row?.value ?? "", /Dental Marbella/);
  assert.match(row?.value ?? "", /Entre Divas/);

  // Aunque alguien vacíe agent_cases en settings, usa DEFAULT_AGENT_CASES
  env.DB.raw.prepare("UPDATE settings SET value = '' WHERE key = 'agent_cases'").run();
  let capturedSystem = "";
  await agentTurn(env, {
    conversationId: CONV, lead: LEAD, history: [msg("user", "Hola", "2026-11-20T17:00:00Z")], text: "Hola", mode: "sombra", at: AT,
    llm: async (sys) => { capturedSystem = sys; return '{"action":"responder","message":"Hola!","price":false,"reason":"ok"}'; },
  });
  assert.match(capturedSystem, /Dental Marbella/);
  assert.match(capturedSystem, /Entre Divas/);

  // agentCases y api /state también devuelven DEFAULT_AGENT_CASES
  assert.equal(await agentCases(env), DEFAULT_AGENT_CASES);
  const res = await api(new Request("https://cazador.test/panel/api/state"), new URL("https://cazador.test/panel/api/state"), env);
  const st: any = await res.json();
  assert.equal(st.agent.cases, DEFAULT_AGENT_CASES);
  assert.equal(st.agent.sombraTarget, SOMBRA_TARGET);
});

test("slots estrictos: preserva agent_state.slots activos y bloquea slot manipulado en sendDraft", async () => {
  const env = makeEnv();
  const saved = ["2026-11-23T15:00:00Z", "2026-11-23T20:00:00Z"];
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify(saved), "2026-11-20T12:00:00Z", "2026-11-20T12:00:00Z");

  let usedSlots = 0;
  await agentTurn(env, {
    conversationId: CONV, lead: LEAD, history: [msg("user", "la segunda opción", "2026-11-20T17:50:00Z")], text: "la segunda opción", mode: "sombra", at: AT,
    llm: async (sys) => {
      usedSlots = calls.filter((c) => c.url.includes("/appointments/availability")).length;
      assert.match(sys, /23/);
      return '{"action":"agendar","message":"Agendado","slot":2,"price":false,"reason":"eligió"}';
    },
  });
  assert.equal(usedSlots, 0, "no debe regenerar slots cuando hay slots activos guardados");
  const draft: any = await env.DB.prepare("SELECT * FROM drafts WHERE conversation_id = ? AND status = 'pendiente'").bind(CONV).first();
  assert.equal(JSON.parse(draft.payload).start, saved[1]);

  // Si alguien manipula payload.start fuera de state.slots, sendDraft hace traspaso sin agendar ni responder
  const tampered = { ...draft, payload: JSON.stringify({ start: "2026-11-25T16:00:00Z" }) };
  assert.equal(await sendDraft(env, tampered, draft.text, AT), false);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 0);
  const st: any = await env.DB.prepare("SELECT stage, handoff_reason FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(st.stage, "traspaso");
  assert.match(st.handoff_reason, /slots guardados/);
});

test("Demo IA inmobiliaria: nicheOf sin colisión spa, propagación lead.niche y UI renderDemo", async () => {
  assert.equal(nicheOf("Asesoría", "Espacio Inmobiliario"), "inmobiliaria");
  assert.equal(nicheOf("Bienes raíces", "Despacho Central"), "inmobiliaria");
  assert.equal(nicheOf("Dentista", "MedSpa Sonrisa"), "salud");

  const p = compileDemoPrompt({ business: "Grupo Hábitat", category: "Inmobiliaria", city: "Monterrey", rating: 4.9, services: null, hours: null, knowledge: null }, "TONO");
  assert.match(p, /visita o asesoría/);
  assert.match(p, /cualificación inmobiliaria/);
  assert.match(p, /Nunca inventes precios, metros cuadrados/);

  const env = makeEnv();
  const demo = await createDemo(env, LEAD);
  assert.equal(demo.category, "inmobiliarias");
  const html = renderDemo(demo, "573001234567");
  assert.match(html, /Escribe como si fueras un comprador interesado\./);
  assert.match(html, /Busco propiedad en venta/);
  assert.doesNotMatch(html, /como si fueras un paciente/);
});

test("gatillo único +15 min post-demo en sombra y auto (con rollback si falla reply y dedupe)", async () => {
  const env = makeEnv();
  const viewAt = "2026-11-20T17:30:00Z";
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, last_in_at, last_out_at, created_at, updated_at) VALUES (?, ?, 'demo_enviada', ?, ?, ?, ?)")
    .run(CONV, LEAD, "2026-11-20T17:00:00Z", "2026-11-20T17:10:00Z", "2026-11-20T16:50:00Z", "2026-11-20T17:10:00Z");
  env.DB.raw.prepare("INSERT INTO agent_sent (conversation_id, content, created_at) VALUES (?, ?, ?)")
    .run(CONV, "Aquí tienes tu demo", "2026-11-20T17:10:00Z");
  env.DB.raw.prepare("INSERT INTO demos (slug, lead, business, category, views, last_view_at, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)")
    .run("espacio-1", LEAD, "Espacio Inmobiliario", "inmobiliaria", viewAt, "2026-11-20T17:10:00Z");
  crmMessages = [msg("assistant", "Aquí tienes tu demo", "2026-11-20T17:10:00Z")];

  // A los +10 min aún no dispara
  await agentCron(env, new Date("2026-11-20T17:40:00Z"));
  assert.equal(((await env.DB.prepare("SELECT COUNT(*) n FROM drafts").first<any>())?.n) ?? 0, 0);

  // A los +20 min en sombra deja borrador pendiente sin pisar last_in_at ni followups
  openRouterReply = JSON.stringify({ action: "enviar_demo", message: "¿Pudiste ver las opciones?", price: false, reason: "post_demo" });
  await agentCron(env, new Date("2026-11-20T17:50:00Z"));
  const draft1: any = await env.DB.prepare("SELECT * FROM drafts WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(draft1.status, "pendiente");
  assert.equal(draft1.action, "responder");
  const stAfter: any = await env.DB.prepare("SELECT last_in_at, followups FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(stAfter.last_in_at, "2026-11-20T17:00:00Z");
  assert.equal(stAfter.followups, 0);
  const demoAfter: any = await env.DB.prepare("SELECT post_demo_sent_at FROM demos WHERE slug = 'espacio-1'").first();
  assert.ok(demoAfter.post_demo_sent_at);

  // No vuelve a disparar aunque se descarte el borrador
  env.DB.raw.prepare("UPDATE drafts SET status = 'descartado'").run();
  await agentCron(env, new Date("2026-11-20T18:10:00Z"));
  assert.equal(((await env.DB.prepare("SELECT COUNT(*) n FROM drafts WHERE status = 'pendiente'").first<any>())?.n) ?? 0, 0);

  // En modo auto: si reply falla hace rollback de post_demo_sent_at; si funciona envía y marca enviado
  env.DB.raw.prepare("UPDATE settings SET value = 'auto' WHERE key = 'agent_mode'").run();
  env.DB.raw.prepare("UPDATE demos SET post_demo_sent_at = NULL WHERE slug = 'espacio-1'").run();
  replyFails = true;
  await agentCron(env, new Date("2026-11-20T18:15:00Z"));
  const rolledBack: any = await env.DB.prepare("SELECT post_demo_sent_at FROM demos WHERE slug = 'espacio-1'").first();
  assert.equal(rolledBack.post_demo_sent_at, null);

  replyFails = false;
  const resAuto = await agentCron(env, new Date("2026-11-20T18:20:00Z"));
  assert.match(resAuto, /1 enviados/);
  const sentRow: any = await env.DB.prepare("SELECT post_demo_sent_at FROM demos WHERE slug = 'espacio-1'").first();
  assert.ok(sentRow.post_demo_sent_at);
});

test("seguimientos D1/D3/D7 diferenciados en prompt y bloqueados los domingos (Dom OFF)", async () => {
  const p1 = systemPrompt({ business: "B", phone: LEAD, stage: "demo_enviada", demoUrl: "u", demoViewed: false, slots: [], followup: 0, priceAsks: 0 });
  const p3 = systemPrompt({ business: "B", phone: LEAD, stage: "demo_enviada", demoUrl: "u", demoViewed: false, slots: [], followup: 1, priceAsks: 0, cases: DEFAULT_AGENT_CASES });
  const p7 = systemPrompt({ business: "B", phone: LEAD, stage: "demo_enviada", demoUrl: "u", demoViewed: false, slots: [], followup: 2, priceAsks: 0 });
  assert.match(p1, /SEGUIMIENTO D1/);
  assert.match(p3, /SEGUIMIENTO D3/);
  assert.match(p7, /SEGUIMIENTO D7/);
  assert.deepEqual(FOLLOWUP_HOURS.days, [1, 2, 3, 4, 5, 6]);

  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, followups, last_in_at, last_out_at, created_at, updated_at) VALUES (?, ?, 'demo_enviada', 0, ?, ?, ?, ?)")
    .run(CONV, LEAD, "2026-11-20T10:00:00Z", "2026-11-20T15:00:00Z", "2026-11-20T10:00:00Z", "2026-11-20T15:00:00Z");

  // Domingo 2026-11-22 18:00Z (12:00 PM México): han pasado >24h pero es domingo -> 0 seguimientos
  const sun = await agentCron(env, new Date("2026-11-22T18:00:00Z"));
  assert.match(sun, /0 seguimientos/);

  // Lunes 2026-11-23 18:00Z (12:00 PM México): sí dispara seguimiento D1
  const mon = await agentCron(env, new Date("2026-11-23T18:00:00Z"));
  assert.match(mon, /1 seguimientos/);
});

test("traspaso reversible (resumed_at) y contador validaciones en sombra (0/3 -> auto)", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, handoff_reason, created_at, updated_at) VALUES (?, ?, 'traspaso', 'tú escribiste en el chat', ?, ?)")
    .run(CONV, LEAD, "2026-11-20T12:00:00Z", "2026-11-20T12:00:00Z");
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at) VALUES ('d-old', ?, 'agente:traspaso', 'sug', 'pendiente', ?)")
    .run(CONV, "2026-11-20T12:05:00Z");

  // Bloquea pasar a auto con 0/3 en sombra
  const badAuto = await api(new Request("https://cazador.test/panel/api/settings", {
    method: "POST", body: JSON.stringify({ agent_mode: "auto" }),
  }), new URL("https://cazador.test/panel/api/settings"), env);
  assert.equal(badAuto.status, 400);
  const badJson: any = await badAuto.json();
  assert.equal(badJson.sombraCount, 0);
  assert.equal(badJson.sombraTarget, 3);

  // Permite con force: true
  const forced = await api(new Request("https://cazador.test/panel/api/settings", {
    method: "POST", body: JSON.stringify({ agent_mode: "auto", force: true }),
  }), new URL("https://cazador.test/panel/api/settings"), env);
  assert.equal(forced.status, 200);
  env.DB.raw.prepare("UPDATE settings SET value = 'sombra' WHERE key = 'agent_mode'").run();

  // Devolver chat al agente vía endpoint HTTP
  const resumeAt = new Date("2026-11-20T17:00:00Z");
  const resState = await returnToAgent(env, LEAD, resumeAt);
  assert.equal(resState?.stage, "conversando");
  assert.equal(resState?.resumed_at, resumeAt.toISOString());

  const resumeHttp = await api(new Request(`https://cazador.test/panel/api/lead/${LEAD}/agent-resume`, { method: "POST" }),
    new URL(`https://cazador.test/panel/api/lead/${LEAD}/agent-resume`), env);
  assert.equal(resumeHttp.status, 200);
  const detail: any = await resumeHttp.json();
  assert.equal(detail.agent.stage, "conversando");

  // Un mensaje viejo de Daniel anterior a resumed_at NO vuelve a disparar traspaso
  crmMessages = [
    msg("assistant", "Hola, soy Daniel manual", "2026-11-20T12:10:00Z"),
    msg("user", "Ya, entiendo", "2026-11-20T17:55:00Z"),
  ];
  const d = await agentTurn(env, {
    conversationId: CONV, lead: LEAD, history: crmMessages, text: "Ya, entiendo", mode: "sombra", at: AT,
    llm: async () => '{"action":"responder","message":"Genial, seguimos","price":false,"reason":"ok"}',
  });
  assert.equal(d?.action, "responder");

  // Aprobar 3 borradores en sombra sube agent_sombra_ok a 3 y ya permite activar auto sin force
  for (let i = 1; i <= 3; i++) {
    const id = `dr-${i}`;
    env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES (?, ?, 'agente:responder', ?, 'pendiente', ?, 'responder', '{}')")
      .run(id, CONV, `Respuesta ${i}`, AT.toISOString());
    assert.equal(await sendDraft(env, { id, conversation_id: CONV, action: "responder", payload: "{}" }, `Respuesta ${i}`, AT), true);
  }
  const okAuto = await api(new Request("https://cazador.test/panel/api/settings", {
    method: "POST", body: JSON.stringify({ agent_mode: "auto" }),
  }), new URL("https://cazador.test/panel/api/settings"), env);
  assert.equal(okAuto.status, 200);

  // Enviar en auto NO incrementa agent_sombra_ok
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('dr-auto', ?, 'agente:responder', 'Auto', 'programado', ?, 'responder', '{}')")
    .run(CONV, AT.toISOString());
  assert.equal(await sendDraft(env, { id: "dr-auto", conversation_id: CONV, action: "responder", payload: "{}" }, "Auto", AT), true);
  const sombraRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'agent_sombra_ok'").first<{ value: string }>();
  assert.equal(sombraRow?.value, "3");
});

test("regresión slots: returnToAgent y llamada_propuesta con slots vencidos permiten agendar con callSlots frescos", async () => {
  // 1) llamada_propuesta -> traspaso -> returnToAgent -> fresh agendar succeeds in sendDraft
  const env1 = makeEnv();
  const oldSlots = ["2026-11-19T15:00:00Z", "2026-11-19T20:00:00Z"];
  env1.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, handoff_reason, created_at, updated_at) VALUES (?, ?, 'traspaso', ?, 'tú escribiste', ?, ?)")
    .run(CONV, LEAD, JSON.stringify(oldSlots), "2026-11-19T10:00:00Z", "2026-11-19T12:00:00Z");
  const resumed = await returnToAgent(env1, LEAD, new Date("2026-11-20T17:00:00Z"));
  assert.equal(resumed?.stage, "conversando");
  assert.equal(resumed?.slots, null);

  crmMessages = [msg("user", "Quiero agendar para el sábado a las 9 am", "2026-11-20T17:55:00Z")];
  await agentTurn(env1, {
    conversationId: CONV, lead: LEAD, history: crmMessages, text: "Quiero agendar para el sábado a las 9 am", mode: "sombra", at: AT,
    llm: async () => '{"action":"agendar","message":"Listo, sábado 9am","slot":1,"price":false,"reason":"eligió"}',
  });
  const d1: any = await env1.DB.prepare("SELECT * FROM drafts WHERE conversation_id = ? AND status = 'pendiente'").bind(CONV).first();
  assert.equal(await sendDraft(env1, d1, d1.text, AT), true);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 1);
  const st1: any = await env1.DB.prepare("SELECT stage, slots FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(st1.stage, "agendada");
  assert.equal(st1.slots, null);

  // 2) llamada_propuesta con todos los slots vencidos -> agentTurn (callSlots fallback, agendar) -> sendDraft agenda el slot fresco (y bloquea manipulado)
  calls = [];
  const env2 = makeEnv();
  env2.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify(oldSlots), "2026-11-18T10:00:00Z", "2026-11-18T10:00:00Z");
  await agentTurn(env2, {
    conversationId: CONV, lead: LEAD, history: [msg("user", "El sábado a las 9 am por favor", "2026-11-20T17:55:00Z")], text: "El sábado a las 9 am por favor", mode: "sombra", at: AT,
    llm: async () => '{"action":"agendar","message":"Agendado sábado 9am","slot":1,"price":false,"reason":"eligió"}',
  });
  const d2: any = await env2.DB.prepare("SELECT * FROM drafts WHERE conversation_id = ? AND status = 'pendiente'").bind(CONV).first();
  const p2 = JSON.parse(d2.payload);
  assert.equal(p2.start, availability[0]);
  assert.ok(Array.isArray(p2.slots) && p2.slots.includes(availability[0]));

  // Tampered payload.start still fails even when expired state.slots fell back to payload.slots
  const tampered2 = { ...d2, payload: JSON.stringify({ ...p2, start: "2026-11-29T16:00:00Z" }) };
  assert.equal(await sendDraft(env2, tampered2, d2.text, AT), false);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 0);

  // Valid fresh slot succeeds
  env2.DB.raw.prepare("UPDATE agent_state SET stage = 'llamada_propuesta', handoff_reason = NULL WHERE conversation_id = ?").run(CONV);
  assert.equal(await sendDraft(env2, d2, d2.text, AT), true);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 1);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 1);
});

test("regresión <think> anidado, parseDecision (slot boolean y {prose} antes de ```json) y sombraCount NaN guard", async () => {
  const nested = '<think>outer <think>inner</think> {"action":"agendar","message":"FAKE","slot":1,"price":false,"reason":"fake"} </think> Hola!';
  assert.equal(cleanThink(nested), "Hola!");
  assert.notEqual(parseDecision(nested, 3).action, "agendar");
  assert.equal(parseDecision(nested, 3).action, "traspaso");

  // slot: true NO se convierte en slot 1
  const boolSlotAgendar = '{"action":"agendar","message":"Listo","slot":true,"price":false,"reason":"ok"}';
  assert.equal(parseDecision(boolSlotAgendar, 3).action, "traspaso");
  const boolSlotResp = '{"action":"responder","message":"Hola","slot":true,"price":false,"reason":"ok"}';
  assert.equal(parseDecision(boolSlotResp, 3).slot, null);

  // Prosa con {revisar} antes de bloque ```json
  const proseFenced = 'Nota {revisar}:\n```json\n{"action":"responder","message":"Hola!","slot":null,"price":false,"reason":"ok"}\n```';
  assert.deepEqual(parseDecision(proseFenced, 3), { action: "responder", message: "Hola!", slot: null, price: false, reason: "ok" });

  // agent_sombra_ok = 'abc' no permite pasar a auto sin force (HTTP 400)
  const env = makeEnv();
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_sombra_ok', 'abc')").run();
  const res = await api(new Request("https://cazador.test/panel/api/settings", {
    method: "POST", body: JSON.stringify({ agent_mode: "auto" }),
  }), new URL("https://cazador.test/panel/api/settings"), env);
  assert.equal(res.status, 400);
  const body: any = await res.json();
  assert.equal(body.sombraCount, 0);
});
