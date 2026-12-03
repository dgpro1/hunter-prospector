import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  agentCron, agentTurn, CALL_BUFFER_MINUTES, CALL_HOURS, CALL_MINUTES, callMinutes, callSlots,
  conflictsBuffer, formatBookingConfirmation, inCallHours, sendDraft, systemPrompt,
} from "../src/agent.ts";
import { accessCheck } from "../src/access.ts";
import { dailyPulse, notify } from "../src/alerts.ts";
import { bookCall } from "../src/crm.ts";
import type { Msg } from "../src/timer.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = [
    "../schema.sql",
    ...[
      "002_crm", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines",
      "010_auto_messages", "011_agent", "013_paso0_autohunt", "014_paso1_opener",
      "015_paso2_send", "016_paso3_webhook", "017_paso4_agent", "018_paso5_cal_tg",
    ].map((f) => `../migrations/${f}.sql`),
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

const CONV = "55555555-5555-5555-5555-555555555555";
const LEAD = "5213311112222";
const AT = new Date("2026-11-20T18:00:00Z"); // Viernes 13:00 COT / 12:00 México
const realFetch = globalThis.fetch;

type FetchCall = { url: string; method: string; body: any };
let calls: FetchCall[] = [];
let crmMessages: Msg[] = [];
let availability: string[] = [];
let availabilityHandler: ((url: string, attempt: number) => Response) | null = null;
let availabilityAttempts = 0;
let appointmentsHandler: ((url: string, body: any) => Response) | null = null;
let crmChannels: any[] = [];
let replyFails = false;
let clientsStatus = 200;
let calendarStatus = 200;
let openRouterReply = JSON.stringify({ action: "responder", message: "Hola!", price: false, reason: "ok" });

function makeEnv(overrides: Record<string, unknown> = {}) {
  const DB = fakeD1();
  DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, line, created_at, updated_at, conversation_id) VALUES (?, ?, 'enviado', 'respondio', ?, ?, ?, ?)")
    .run(LEAD, "Clínica Sonora", "573009998877", "2026-11-19T10:00:00Z", "2026-11-19T10:00:00Z", CONV);
  DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_mode', 'sombra')").run();
  DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('telegram_chat', '987654321')").run();
  return {
    DB,
    CRM_BASE_URL: "https://crm.test",
    CRM_CLIENT_ID: "client-1",
    CRM_API_TOKEN: "tok",
    PUBLIC_URL: "https://cazador.test",
    TELEGRAM_BOT_TOKEN: "tg-tok",
    OPENROUTER_API_KEY: "or-key",
    OPENROUTER_MODEL: "model-a:free",
    AI: { run: async () => ({ response: openRouterReply }) },
    ...overrides,
  } as any;
}

beforeEach(() => {
  calls = [];
  crmMessages = [];
  availability = ["2026-11-21T15:00:00Z", "2026-11-21T20:00:00Z", "2026-11-22T16:00:00Z"];
  availabilityHandler = null;
  availabilityAttempts = 0;
  appointmentsHandler = null;
  crmChannels = [{ id: "ch-1", type: "whatsapp_qr", label: "Línea 1", phone_number: "573009998877", connected: true }];
  replyFails = false;
  clientsStatus = 200;
  calendarStatus = 200;
  openRouterReply = JSON.stringify({ action: "responder", message: "Hola!", price: false, reason: "ok" });

  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method ?? "GET", body });
    const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/appointments/availability")) {
      availabilityAttempts++;
      if (availabilityHandler) return availabilityHandler(url, availabilityAttempts);
      return ok({ days: [{ date: "2026-11-21", slots: availability.map((s) => ({ start_time: s })) }] });
    }
    if (url.endsWith("/appointments")) {
      if (appointmentsHandler) return appointmentsHandler(url, body);
      return ok({ id: "appt-1", meet_url: "https://meet.google.com/abc-defg-hij" }, 201);
    }
    if (url.includes("/channels")) return ok({ data: crmChannels });
    if (url.includes("/clients?limit=")) {
      return clientsStatus >= 400
        ? ok({ detail: "auth error" }, clientsStatus)
        : ok({ data: [{ id: "client-1", name: "Hunter AI" }] });
    }
    if (url.includes("/calendar")) {
      return calendarStatus >= 400 ? ok({ detail: "calendar broken" }, calendarStatus) : ok({ members: [{ name: "Daniel", status: "connected" }] });
    }
    if (url.includes("/messages")) return ok({ data: crmMessages });
    if (url.includes("/reply")) return replyFails ? ok({ detail: "crm error" }, 500) : ok({ ok: true });
    if (url.includes("api.telegram.org")) return ok({ ok: true, result: {} });
    if (url.includes("openrouter.ai")) return ok({ choices: [{ message: { content: openRouterReply } }] });
    return ok({});
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

test("F6: call_minutes configurable, ventana 10:00–18:00 COT y buffer 10 min entre citas", async () => {
  assert.equal(CALL_MINUTES, 15);
  assert.equal(CALL_BUFFER_MINUTES, 10);
  assert.deepEqual(CALL_HOURS, { from: 10, to: 18, days: [0, 1, 2, 3, 4, 5, 6] });

  const env = makeEnv();
  assert.equal(await callMinutes(env), 15);
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('call_minutes', '20')").run();
  assert.equal(await callMinutes(env), 20);
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('call_minutes', 'abc')").run();
  assert.equal(await callMinutes(env), 15);
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('call_minutes', '15')").run();

  // Ventana 10:00–18:00 COT (15:00Z–23:00Z)
  assert.equal(inCallHours("2026-11-21T14:50:00Z", 15), false); // 09:50 COT
  assert.equal(inCallHours("2026-11-21T15:00:00Z", 15), true);  // 10:00 COT
  assert.equal(inCallHours("2026-11-21T22:45:00Z", 15), true);  // 17:45 + 15 = 18:00 COT
  assert.equal(inCallHours("2026-11-21T22:50:00Z", 15), false); // 17:50 + 15 = 18:05 COT

  // Buffer 10 min contra cita confirmada 15:00Z..15:15Z
  const busy = [{ start_at: "2026-11-21T15:00:00Z", duration_minutes: 15 }];
  assert.equal(conflictsBuffer("2026-11-21T14:40:00Z", 15, busy), true);  // termina 14:55 (<10m antes)
  assert.equal(conflictsBuffer("2026-11-21T14:35:00Z", 15, busy), false); // termina 14:50 (10m antes)
  assert.equal(conflictsBuffer("2026-11-21T15:20:00Z", 15, busy), true);  // empieza 5m después
  assert.equal(conflictsBuffer("2026-11-21T15:25:00Z", 15, busy), false); // empieza 10m después

  env.DB.raw.prepare("INSERT INTO appointments (id, conversation_id, lead, start_at, duration_minutes, status, created_at) VALUES ('a1', 'c0', '57111', '2026-11-21T15:00:00Z', 15, 'confirmada', ?)").run(AT.toISOString());
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('call_minutes', '20')").run();
  availability = [
    "2026-11-21T14:30:00Z", // 09:30 COT -> fuera de 10:00-18:00
    "2026-11-21T15:20:00Z", // dentro de buffer 10m -> bloqueado
    "2026-11-21T22:45:00Z", // 17:45 + 20m = 18:05 COT -> fuera de 18:00
    "2026-11-21T20:00:00Z", // 15:00 COT -> válido
  ];
  const cal = await callSlots(env, AT);
  assert.equal(cal.source, "crm");
  assert.deepEqual(cal.slots, ["2026-11-21T20:00:00Z"]);
  const availUrl = calls.find((c) => c.url.includes("/appointments/availability"))!.url;
  assert.match(availUrl, /duration_minutes=20/);
  assert.match(systemPrompt({ business: "B", phone: LEAD, stage: "conversando", demoUrl: null, demoViewed: false, slots: [], followup: null, priceAsks: 0, callMinutes: 20 }), /20 minutos/);
});

test("F7: accessCheck diario automático con dedupe, call_minutes y alerta Telegram si falla o da 0 huecos", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('call_minutes', '25')").run();
  availability = []; // 0 slots -> alerta Telegram

  await accessCheck(env, AT);
  const dayRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'access_check_day'").first<{ value: string }>();
  assert.equal(dayRow?.value, "2026-11-20");
  const availCall = calls.find((c) => c.url.includes("/appointments/availability"))!;
  assert.match(availCall.url, /duration_minutes=25/);
  assert.match(availCall.url, /date_from=2026-11-21&date_to=2026-11-23/);
  const tg1 = calls.filter((c) => c.url.includes("api.telegram.org"));
  assert.equal(tg1.length, 1);
  assert.match(tg1[0].body.text, /0 huecos/);

  // Segundo run automático en el mismo día COT no repite ni re-alerta
  calls = [];
  await accessCheck(env, new Date("2026-11-20T23:30:00Z"));
  assert.equal(calls.length, 0);

  // Manual 'pedido' sí corre y alerta ante error 500
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('access_check', 'pedido')").run();
  clientsStatus = 500;
  availabilityHandler = () => new Response(JSON.stringify({ detail: "down" }), { status: 500 });
  await accessCheck(env, new Date("2026-11-20T23:35:00Z"));
  const tg2 = calls.filter((c) => c.url.includes("api.telegram.org"));
  assert.equal(tg2.length, 1);
  assert.match(tg2[0].body.text, /500/);
  const statusAfter = await env.DB.prepare("SELECT value FROM settings WHERE key = 'access_check'").first<{ value: string }>();
  assert.equal(statusAfter?.value, "hecho");

  // Token limitado a un cliente (/clients -> 403) con crm_client_id válido no genera falsa alarma en Telegram
  calls = [];
  clientsStatus = 403;
  availabilityHandler = null;
  availability = ["2026-11-21T15:00:00Z"];
  calendarStatus = 200;
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('crm_client_id', 'client-1')").run();
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('access_check', 'pedido')").run();
  await accessCheck(env, new Date("2026-11-20T23:40:00Z"));
  const tg3 = calls.filter((c) => c.url.includes("api.telegram.org"));
  assert.equal(tg3.length, 0);
});

test("F8: sin fallback gridTimes, 1 reintento, cal_error + Telegram <1 min, pre-validación y 409 con 2 alternativas", async () => {
  // 1) Error persistente en freeTimes -> 2 intentos, source='error', 0 slots (sin gridTimes), handoff cal_error + Telegram
  const env1 = makeEnv();
  availabilityHandler = () => new Response(JSON.stringify({ detail: "gcal down" }), { status: 503 });
  const badCal = await callSlots(env1, AT);
  assert.equal(availabilityAttempts, 2);
  assert.equal(badCal.source, "error");
  assert.deepEqual(badCal.slots, []);

  // Flujo conversacional normal ('responder') sigue funcionando aunque el calendario falle
  const respOk = await agentTurn(env1, {
    conversationId: CONV, lead: LEAD, history: [{ role: "user", content: "Hola", created_at: "2026-11-20T17:50:00Z", sender_type: "visitor", kind: "message" }],
    text: "Hola", mode: "sombra", at: AT,
    llm: async () => JSON.stringify({ action: "responder", message: "¡Hola! ¿Quieres ver la demo?", price: false, reason: "saludo" }),
  });
  assert.equal(respOk?.action, "responder");

  // Si intenta proponer_llamada con calendario caído -> cal_error + traspaso + Telegram
  calls = [];
  const calStop = await agentTurn(env1, {
    conversationId: CONV, lead: LEAD, history: [{ role: "user", content: "Quiero llamada", created_at: "2026-11-20T17:55:00Z", sender_type: "visitor", kind: "message" }],
    text: "Quiero llamada", mode: "sombra", at: AT,
    llm: async () => JSON.stringify({ action: "proponer_llamada", message: "Te propongo", price: false, reason: "pidió llamada" }),
  });
  assert.equal(calStop, null);
  const st1: any = await env1.DB.prepare("SELECT stage, handoff_reason FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(st1.stage, "traspaso");
  assert.match(st1.handoff_reason, /^cal_error:/);
  assert.equal(calls.filter((c) => c.url.includes("api.telegram.org")).length, 1);

  // 2) Pre-validación en sendDraft: si freeTimes falla tras reintento -> cal_error + Telegram; si el hueco desaparece -> 2 alternativas
  const env2 = makeEnv();
  const s0 = "2026-11-21T15:00:00Z";
  const s1 = "2026-11-21T20:00:00Z";
  const s2 = "2026-11-22T16:00:00Z";
  env2.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify([s0, s1]), AT.toISOString(), AT.toISOString());
  env2.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-err', ?, 'agente:agendar', 'Confirmado', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, AT.toISOString(), JSON.stringify({ start: s0, slots: [s0, s1] }));
  calls = [];
  availabilityAttempts = 0;
  assert.equal(await sendDraft(env2, { id: "d-err", conversation_id: CONV, action: "agendar", payload: JSON.stringify({ start: s0, slots: [s0, s1] }), created_at: AT.toISOString() }, "Confirmado", AT), false);
  assert.equal(availabilityAttempts, 2);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  assert.equal(calls.filter((c) => c.url.includes("api.telegram.org")).length, 1);

  availabilityHandler = null;
  env2.DB.raw.prepare("UPDATE agent_state SET stage = 'llamada_propuesta', handoff_reason = NULL WHERE conversation_id = ?").run(CONV);
  env2.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-pre', ?, 'agente:agendar', 'Confirmado', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, AT.toISOString(), JSON.stringify({ start: s0, slots: [s0, s1] }));
  availability = [s1, s2]; // s0 ya fue tomado antes del POST
  calls = [];
  assert.equal(await sendDraft(env2, { id: "d-pre", conversation_id: CONV, action: "agendar", payload: JSON.stringify({ start: s0, slots: [s0, s1] }), created_at: AT.toISOString() }, "Confirmado", AT), false);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  const repPre = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(repPre.length, 1);
  assert.match(repPre[0].body.content, /ocupar/);
  const st2: any = await env2.DB.prepare("SELECT stage, slots FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(st2.stage, "llamada_propuesta");
  assert.deepEqual(JSON.parse(st2.slots), [s1, s2]);

  // 3) 409 en POST /appointments -> re-consulta freeTimes y ofrece 2 alternativas; si 0 alternativas -> cal_error traspaso
  const env3 = makeEnv();
  env3.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify([s0, s1]), AT.toISOString(), AT.toISOString());
  env3.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-409', ?, 'agente:agendar', 'Listo', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, AT.toISOString(), JSON.stringify({ start: s0, slots: [s0, s1] }));
  availability = [s0, s1, s2];
  appointmentsHandler = () => {
    availability = [s1, s2]; // tras 409 quedan 2 reales
    return new Response(JSON.stringify({ detail: "slot taken" }), { status: 409 });
  };
  calls = [];
  assert.equal(await sendDraft(env3, { id: "d-409", conversation_id: CONV, action: "agendar", payload: JSON.stringify({ start: s0, slots: [s0, s1] }), created_at: AT.toISOString() }, "Listo", AT), false);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 1);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 1);
  const st3: any = await env3.DB.prepare("SELECT stage, slots FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(st3.stage, "llamada_propuesta");
  assert.deepEqual(JSON.parse(st3.slots), [s1, s2]);

  // 409 con 0 alternativas -> cal_error traspaso + Telegram
  env3.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-409-empty', ?, 'agente:agendar', 'Listo', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, AT.toISOString(), JSON.stringify({ start: s1, slots: [s1, s2] }));
  availability = [s1];
  appointmentsHandler = () => {
    availability = [];
    return new Response(JSON.stringify({ detail: "slot taken" }), { status: 409 });
  };
  calls = [];
  assert.equal(await sendDraft(env3, { id: "d-409-empty", conversation_id: CONV, action: "agendar", payload: JSON.stringify({ start: s1, slots: [s1, s2] }), created_at: AT.toISOString() }, "Listo", AT), false);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 0);
  const st3b: any = await env3.DB.prepare("SELECT stage, handoff_reason FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(st3b.stage, "traspaso");
  assert.match(st3b.handoff_reason, /^cal_error:/);
  assert.equal(calls.filter((c) => c.url.includes("api.telegram.org")).length, 1);
});

test("F9: Meet link, confirmación TZ local + Bogotá, tabla appointments y recordatorio -2h único por lead.line", async () => {
  const env = makeEnv();
  appointmentsHandler = () => new Response(JSON.stringify({ appointment: { id: "appt-meet-9", hangoutLink: "https://meet.google.com/xyz-1234-abc" } }), { status: 201 });
  const booked = await bookCall(env, { title: "T", start: "2026-11-21T15:00:00Z", minutes: 15, conversationId: CONV, notes: "n" });
  assert.equal(booked.id, "appt-meet-9");
  assert.equal(booked.meetUrl, "https://meet.google.com/xyz-1234-abc");

  const formatted = formatBookingConfirmation("¡Quedó lista!", "2026-11-21T15:00:00Z", LEAD, booked.meetUrl);
  assert.match(formatted, /hora de México/);
  assert.match(formatted, /hora de Colombia/);
  assert.match(formatted, /https:\/\/meet\.google\.com\/xyz-1234-abc/);

  // sendDraft persiste appointments y envía confirmación con TZ + Meet
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify(["2026-11-21T15:00:00Z"]), AT.toISOString(), AT.toISOString());
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-ok', ?, 'agente:agendar', 'Listo, te espero', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, AT.toISOString(), JSON.stringify({ start: "2026-11-21T15:00:00Z", slots: ["2026-11-21T15:00:00Z"] }));
  calls = [];
  assert.equal(await sendDraft(env, { id: "d-ok", conversation_id: CONV, action: "agendar", payload: JSON.stringify({ start: "2026-11-21T15:00:00Z", slots: ["2026-11-21T15:00:00Z"] }), created_at: AT.toISOString() }, "Listo, te espero", AT), true);

  const rep = calls.find((c) => c.url.includes("/reply"))!;
  assert.match(rep.body.content, /hora de México/);
  assert.match(rep.body.content, /hora de Colombia/);
  assert.match(rep.body.content, /meet\.google\.com\/xyz-1234-abc/);
  const appt: any = await env.DB.prepare("SELECT * FROM appointments WHERE id = 'appt-meet-9'").first();
  assert.equal(appt.status, "confirmada");
  assert.equal(appt.line, "573009998877");
  assert.equal(appt.meet_url, "https://meet.google.com/xyz-1234-abc");

  // Recordatorio -2h (2026-11-21T13:05:00Z = 115 min antes): si lead.line desconectada -> espera sin rotar
  const reminderAt = new Date("2026-11-21T13:05:00Z");
  crmChannels = [
    { id: "ch-1", type: "whatsapp_qr", label: "Línea 1", phone_number: "573009998877", connected: false },
    { id: "ch-2", type: "whatsapp_qr", label: "Línea 2", phone_number: "573001110000", connected: true },
  ];
  calls = [];
  await agentCron(env, reminderAt);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 0);
  const notSentYet: any = await env.DB.prepare("SELECT reminder_sent_at FROM appointments WHERE id = 'appt-meet-9'").first();
  assert.equal(notSentYet.reminder_sent_at, null);

  // Si reply falla al conectar, hace rollback de reminder_sent_at
  crmChannels[0].connected = true;
  replyFails = true;
  await agentCron(env, reminderAt);
  const rolledBack: any = await env.DB.prepare("SELECT reminder_sent_at FROM appointments WHERE id = 'appt-meet-9'").first();
  assert.equal(rolledBack.reminder_sent_at, null);

  // Si reply funciona, envía 1 recordatorio con Meet + TZ y es idempotente en la siguiente pasada
  replyFails = false;
  calls = [];
  const res1 = await agentCron(env, reminderAt);
  assert.match(res1, /1 enviados/);
  const remReply = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(remReply.length, 1);
  assert.match(remReply[0].body.content, /2 horas/);
  assert.match(remReply[0].body.content, /meet\.google\.com\/xyz-1234-abc/);

  calls = [];
  const res2 = await agentCron(env, new Date("2026-11-21T13:10:00Z"));
  assert.match(res2, /0 enviados/);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 0);
});

test("F10: Telegram filtrado y dailyPulse a las 20:00 COT con métricas del día Bogotá y dedupe", async () => {
  const env = makeEnv();
  // Filtrado en notify()
  await notify(env, LEAD, "respondio", "hola");
  await notify(env, LEAD, "demo_abierta", "abrió");
  await notify(env, LEAD, "demo_chat", "preguntó");
  assert.equal(calls.filter((c) => c.url.includes("api.telegram.org")).length, 0);
  await notify(env, LEAD, "traspaso", "ayuda");
  await notify(env, LEAD, "cita", "lunes");
  await notify(env, LEAD, "agente", "borrador");
  assert.equal(calls.filter((c) => c.url.includes("api.telegram.org")).length, 3);
  const bellCount: any = await env.DB.prepare("SELECT COUNT(*) n FROM alerts").first();
  assert.equal(bellCount.n, 6);

  // Sembrar actividad del día 2026-11-20 COT (incluyendo 2026-11-21T00:30Z = 19:30 COT del 20)
  env.DB.raw.prepare("UPDATE leads SET sent_at = '2026-11-20T15:00:00Z', replied_at = '2026-11-21T00:30:00Z' WHERE phone = ?").run(LEAD);
  env.DB.raw.prepare("INSERT INTO demos (slug, lead, business, views, last_view_at, created_at) VALUES ('d1', ?, 'Clínica', 2, '2026-11-20T22:00:00Z', '2026-11-20T20:00:00Z')").run(LEAD);
  env.DB.raw.prepare("INSERT INTO appointments (id, conversation_id, lead, start_at, status, created_at) VALUES ('ap-p', ?, ?, '2026-11-21T15:00:00Z', 'confirmada', '2026-11-21T00:40:00Z')").run(CONV, LEAD);
  env.DB.raw.prepare("INSERT INTO lines (number, label, created_at, shield_until) VALUES ('573009998877', 'Línea 1', '2026-11-01T00:00:00Z', '2026-11-22T00:00:00Z')").run();
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lines_state', ?)").run(JSON.stringify({
    "ch-1": { label: "Línea 1", number: "573009998877", connected: true },
    "ch-2": { label: "Línea 2", number: "573001110000", connected: false },
  }));

  // 19:59 COT (2026-11-21T00:59:00Z) -> no dispara
  calls = [];
  assert.equal(await dailyPulse(env, new Date("2026-11-21T00:59:00Z")), null);
  assert.equal(calls.length, 0);

  // 20:05 COT (2026-11-21T01:05:00Z) -> dispara con métricas exactas del 2026-11-20 COT
  const pulse = await dailyPulse(env, new Date("2026-11-21T01:05:00Z"));
  assert.ok(pulse);
  assert.match(pulse, /2026-11-20/);
  assert.match(pulse, /Envíos: 1/);
  assert.match(pulse, /Respuestas: 1/);
  assert.match(pulse, /Demos abiertas: 1/);
  assert.match(pulse, /Citas agendadas: 1/);
  assert.match(pulse, /1\/2 conectadas \(caídas: Línea 2\), 1 en escudo/);
  const tgPulse = calls.filter((c) => c.url.includes("api.telegram.org"));
  assert.equal(tgPulse.length, 1);
  assert.ok(tgPulse[0].body.text.includes("https://cazador.test/panel"));

  // Dedupe: segunda llamada el mismo día COT retorna null
  calls = [];
  assert.equal(await dailyPulse(env, new Date("2026-11-21T02:00:00Z")), null);
  assert.equal(calls.length, 0);
});

test("regresión F8: si /reply falla tras bookCall(), el reintento reutiliza la cita confirmada sin re-agendar ni mandar falso ocupado", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_mode', 'auto')").run();
  const s0 = "2026-11-21T15:00:00Z";
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify([s0]), AT.toISOString(), AT.toISOString());
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload, send_at) VALUES ('d-reply-fail', ?, 'agente:agendar', 'Te espero', 'programado', ?, 'agendar', ?, ?)")
    .run(CONV, AT.toISOString(), JSON.stringify({ start: s0, slots: [s0] }), AT.toISOString());

  replyFails = true;
  availability = [s0];
  await assert.rejects(() => agentCron(env, AT), /500/);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 1);
  const apptAfterFail: any = await env.DB.prepare("SELECT status FROM appointments WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(apptAfterFail.status, "confirmada");
  const draftAfterFail: any = await env.DB.prepare("SELECT status FROM drafts WHERE id = 'd-reply-fail'").first();
  assert.equal(draftAfterFail.status, "programado");

  // Reintento 3 min después con /reply recuperado: no vuelve a llamar POST /appointments ni envía 'ocupar'
  replyFails = false;
  calls = [];
  const retryRes = await agentCron(env, new Date(AT.getTime() + 180_000));
  assert.match(retryRes, /1 enviados/);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  const rep = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(rep.length, 1);
  assert.doesNotMatch(rep[0].body.content, /ocupar/);
  assert.match(rep[0].body.content, /Confirmada:/);
  assert.match(rep[0].body.content, /meet\.google\.com/);
  const stAfter: any = await env.DB.prepare("SELECT stage FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(stAfter.stage, "agendada");

  // También en runPostDemoTrigger(): si /reply falla tras bookCall(), no descarta draft ni borra post_demo_sent_at
  const envPd = makeEnv();
  const CONV_PD = "66666666-6666-6666-6666-666666666666";
  const LEAD_PD = "5213311113333";
  envPd.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_mode', 'auto')").run();
  envPd.DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, line, created_at, updated_at, conversation_id) VALUES (?, 'Clínica Demo', 'enviado', 'demo', '573009998877', ?, ?, ?)")
    .run(LEAD_PD, AT.toISOString(), AT.toISOString(), CONV_PD);
  envPd.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, created_at, updated_at) VALUES (?, ?, 'demo_enviada', ?, ?)")
    .run(CONV_PD, LEAD_PD, "2026-11-20T16:00:00Z", "2026-11-20T16:00:00Z");
  envPd.DB.raw.prepare("INSERT INTO demos (slug, lead, business, views, last_view_at, created_at) VALUES ('slug-pd', ?, 'Clínica Demo', 1, '2026-11-20T17:30:00Z', '2026-11-20T16:00:00Z')")
    .run(LEAD_PD);
  availability = [s0];
  openRouterReply = JSON.stringify({ action: "agendar", message: "Listo, agendamos", slot: 1, price: false, reason: "post_demo" });
  replyFails = true;
  calls = [];
  await agentCron(envPd, AT);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 1);
  const demoAfterFail: any = await envPd.DB.prepare("SELECT post_demo_sent_at FROM demos WHERE slug = 'slug-pd'").first();
  assert.ok(demoAfterFail.post_demo_sent_at, "no debe limpiar post_demo_sent_at si ya se confirmó la cita");
  const pdDraftFail: any = await envPd.DB.prepare("SELECT status FROM drafts WHERE conversation_id = ?").bind(CONV_PD).first();
  assert.equal(pdDraftFail.status, "programado");

  replyFails = false;
  calls = [];
  const pdRetry = await agentCron(envPd, new Date(AT.getTime() + 180_000));
  assert.match(pdRetry, /1 enviados/);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  const pdRep = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(pdRep.length, 1);
  assert.match(pdRep[0].body.content, /Confirmada:/);
});

test("regresión F8: sendDraft() rechaza slot en el pasado (start <= at) y ofrece alternativas futuras o cal_error", async () => {
  const env = makeEnv();
  const pastSlot = "2026-11-20T17:00:00Z"; // anterior a AT (18:00Z)
  const future1 = "2026-11-21T15:00:00Z";
  const future2 = "2026-11-21T20:00:00Z";
  env.DB.raw.prepare("INSERT INTO agent_state (conversation_id, lead, stage, slots, created_at, updated_at) VALUES (?, ?, 'llamada_propuesta', ?, ?, ?)")
    .run(CONV, LEAD, JSON.stringify([pastSlot, future1]), "2026-11-20T15:00:00Z", "2026-11-20T15:00:00Z");
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-past-alts', ?, 'agente:agendar', 'Confirmado', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, "2026-11-20T15:00:00Z", JSON.stringify({ start: pastSlot, slots: [pastSlot, future1] }));

  // Incluso si availability devuelve el slot pasado en caché, no debe agendarlo; ofrece alternativas futuras
  availability = [pastSlot, future1, future2];
  calls = [];
  const resAlts = await sendDraft(env, {
    id: "d-past-alts", conversation_id: CONV, action: "agendar",
    payload: JSON.stringify({ start: pastSlot, slots: [pastSlot, future1] }),
    created_at: "2026-11-20T15:00:00Z",
  }, "Confirmado", AT);
  assert.equal(resAlts, false);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  const rep = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(rep.length, 1);
  assert.match(rep[0].body.content, /ocupar/);
  const stAlts: any = await env.DB.prepare("SELECT stage, slots FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(stAlts.stage, "llamada_propuesta");
  assert.deepEqual(JSON.parse(stAlts.slots), [future1, future2]);

  // Si solo existe el slot pasado (0 alternativas futuras) -> cal_error traspaso + Telegram
  env.DB.raw.prepare("UPDATE agent_state SET stage = 'llamada_propuesta', slots = ? WHERE conversation_id = ?")
    .run(JSON.stringify([pastSlot]), CONV);
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('d-past-empty', ?, 'agente:agendar', 'Confirmado', 'pendiente', ?, 'agendar', ?)")
    .run(CONV, "2026-11-20T15:00:00Z", JSON.stringify({ start: pastSlot, slots: [pastSlot] }));
  availability = [pastSlot];
  calls = [];
  const resEmpty = await sendDraft(env, {
    id: "d-past-empty", conversation_id: CONV, action: "agendar",
    payload: JSON.stringify({ start: pastSlot, slots: [pastSlot] }),
    created_at: "2026-11-20T15:00:00Z",
  }, "Confirmado", AT);
  assert.equal(resEmpty, false);
  assert.equal(calls.filter((c) => c.url.endsWith("/appointments")).length, 0);
  assert.equal(calls.filter((c) => c.url.includes("/reply")).length, 0);
  const stEmpty: any = await env.DB.prepare("SELECT stage, handoff_reason FROM agent_state WHERE conversation_id = ?").bind(CONV).first();
  assert.equal(stEmpty.stage, "traspaso");
  assert.match(stEmpty.handoff_reason, /^cal_error:/);
  assert.equal(calls.filter((c) => c.url.includes("api.telegram.org")).length, 1);
});

test("regresión F9: recordatorio -2h incluye start_at sin '.000' ('2026-11-21T15:00:00Z') en el límite exacto de 125 min", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('agent_mode', 'auto')").run();
  env.DB.raw.prepare("INSERT INTO appointments (id, conversation_id, lead, start_at, duration_minutes, meet_url, line, status, created_at) VALUES ('appt-no-ms', ?, ?, '2026-11-21T15:00:00Z', 15, 'https://meet.google.com/no-ms-test', '573009998877', 'confirmada', ?)")
    .run(CONV, LEAD, AT.toISOString());

  calls = [];
  const exact125m = new Date("2026-11-21T12:55:00.000Z");
  const res = await agentCron(env, exact125m);
  assert.match(res, /1 enviados/);
  const rem = calls.filter((c) => c.url.includes("/reply"));
  assert.equal(rem.length, 1);
  assert.match(rem[0].body.content, /2 horas/);
  const row: any = await env.DB.prepare("SELECT reminder_sent_at FROM appointments WHERE id = 'appt-no-ms'").first();
  assert.equal(row.reminder_sent_at, exact125m.toISOString());
});
