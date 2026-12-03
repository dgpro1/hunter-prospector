import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { effectiveDailyQuota, isPhoneLine, lineLabel } from "../src/lines.ts";
import { refreshOpenerGreeting } from "../src/offers.ts";
import { tick } from "../src/auto.ts";
import { createDemo, demoPublicUrl } from "../src/demo.ts";
import { analyze, canAgentRelay } from "../src/brain.ts";
import { agentTurn, handleAiAgentReply, sendDraft } from "../src/agent.ts";

function fakeD1() {
  const db = new DatabaseSync(":memory:");
  const files = [
    "../schema.sql",
    ...[
      "002_crm", "003_opener_v", "004_offers", "005_demos", "006_demo_booking", "007_alerts", "008_lines",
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

const realFetch = globalThis.fetch;
type FetchCall = { url: string; method: string; body: any };
let calls: FetchCall[] = [];
let vendermasOk = true;
let aiMode: "auto" | "json_ok" | "other" = "other";

function makeEnv(overrides: Record<string, unknown> = {}) {
  const DB = fakeD1();
  return {
    DB,
    CRM_BASE_URL: "https://crm.test",
    CRM_CLIENT_ID: "client-1",
    CRM_API_TOKEN: "tok",
    PUBLIC_URL: "https://cazador.test",
    DEMO_PUBLIC_URL: "https://vendermas.pages.dev",
    TELEGRAM_BOT_TOKEN: "tg-tok",
    OPENROUTER_API_KEY: "or-key",
    OPENROUTER_MODEL: "model-a:free",
    LLM_MODELS: "model-a:free",
    CLASSIFY_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    AI: {
      run: async () => {
        if (aiMode === "json_ok") {
          return {
            response: JSON.stringify({
              action: "responder",
              message: "Con gusto te cuento en 1 minuto cómo automatizamos las citas de la doctora.",
              slot: null,
              price: false,
              reason: "reintento workers ai",
            }),
          };
        }
        return { response: JSON.stringify({ auto: false, who: "equipo", intent: "otro", summary: "respondió" }) };
      },
    },
    ...overrides,
  } as any;
}

beforeEach(() => {
  calls = [];
  vendermasOk = true;
  aiMode = "other";
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method ?? "GET", body });
    const ok = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

    if (url.includes("/api/create-demo")) {
      if (!vendermasOk) return ok({ error: "down" }, 500);
      return ok({ success: true, slug: body.slug, demo_url: `https://vendermas.pages.dev/${body.slug}` });
    }
    if (url.includes("openrouter.ai")) {
      return ok({ choices: [{ message: { content: "Lo siento, aquí tengo un texto sin formato JSON válido." } }] });
    }
    if (url.includes("/channels")) {
      return ok({
        data: [
          { id: "ch-1", type: "whatsapp_qr", label: "QR 1", phone_number: "573508650502", connected: true },
          { id: "ch-2", type: "whatsapp_qr", label: "QR 2", phone_number: "573508650522", connected: true },
        ],
      });
    }
    if (url.includes("/conversations/start")) return ok({ id: "conv-start-1", line_number: "573508650502" });
    if (url.includes("/appointments/availability")) return ok({ days: [] });
    if (url.includes("/reply")) return ok({ ok: true });
    if (url.includes("api.telegram.org")) return ok({ ok: true, result: {} });
    return ok({});
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

test("H1: isPhoneLine bloquea números cortos de conversación y effectiveDailyQuota usa lines_state conectadas", async () => {
  assert.equal(isPhoneLine("48"), false);
  assert.equal(isPhoneLine("156"), false);
  assert.equal(isPhoneLine("573508650502"), true);

  const env = makeEnv();
  const label = await lineLabel(env, "156");
  assert.equal(label, "Línea");
  const badRow = await env.DB.prepare("SELECT * FROM lines WHERE number = '156'").first();
  assert.equal(badRow, null);

  const oldDate = "2026-11-01T10:00:00Z";
  for (const num of ["573508650502", "573508650522", "48", "69", "94", "156", "573001112233"]) {
    env.DB.raw.prepare("INSERT INTO lines (number, label, created_at) VALUES (?, ?, ?)").run(num, `L ${num}`, oldDate);
  }
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('lines_state', ?)").run(JSON.stringify({
    c1: { label: "QR 1", number: "573508650502", connected: true },
    c2: { label: "QR 2", number: "573508650522", connected: true },
    c3: { label: "QR Caída", number: "573001112233", connected: false },
  }));

  const quota = await effectiveDailyQuota(env, new Date("2026-12-03T15:00:00Z"));
  assert.equal(quota, 40);
});

test("H2: refreshOpenerGreeting actualiza '¡Buenas noches!' según la hora local real del envío en tick()", async () => {
  const openerNight = "¡Buenas noches! ¿Hablo con Dra Tatiana? Preparé una demo rápida.";
  const at10am = new Date("2026-12-03T15:00:00Z"); // 10:00 COT
  const at2pm = new Date("2026-12-03T19:00:00Z");  // 14:00 COT
  assert.match(refreshOpenerGreeting(openerNight, "573205574802", at10am), /^¡Buenos días!/);
  assert.match(refreshOpenerGreeting(openerNight, "573205574802", at2pm), /^¡Buenas tardes!/);

  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('auto', 'on')").run();
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('filled_day', '2026-12-03')").run();
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, day, opener, opener_v, created_at, updated_at) VALUES (?, ?, 'hoy', '2026-12-03', ?, 5, ?, ?)")
    .run("573205574802", "Dra Tatiana", openerNight, at10am.toISOString(), at10am.toISOString());

  const res = await tick(env, at2pm, { rng: () => 0.5 });
  assert.equal(res, "enviado 573205574802");
  const startCall = calls.find((c) => c.url.includes("/conversations/start"));
  assert.ok(startCall);
  assert.match(startCall.body.content, /^¡Buenas tardes!/);
});

test("H3: createDemo publica en vendermas.pages.dev/{slug}, hace fallback si falla y sendDraft no trunca URL en nota", async () => {
  const env = makeEnv();
  env.DB.raw.prepare("INSERT INTO leads (phone, name, city, niche, status, stage, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'enviado', 'respondio', ?, ?, ?)")
    .run("573205574802", "Dra Tatiana Vásquez", "Medellín", "Clínica Dental", "conv-demo-1", "2026-12-03T14:00:00Z", "2026-12-03T14:00:00Z");

  assert.equal(demoPublicUrl(env, "mi-slug-1"), "https://vendermas.pages.dev/mi-slug-1");
  const d1 = await createDemo(env, "573205574802");
  assert.match(d1.url, /^https:\/\/vendermas\.pages\.dev\/dra-tatiana-vasquez-[a-f0-9]{4}$/);
  const extCall = calls.find((c) => c.url === "https://vendermas.pages.dev/api/create-demo");
  assert.ok(extCall);
  assert.equal(extCall.body.slug, d1.slug);

  const noteUrl = await env.DB.prepare("SELECT text FROM notes WHERE lead = '573205574802' ORDER BY rowid DESC LIMIT 1").first<{ text: string }>();
  assert.ok(noteUrl?.text.includes(d1.url));

  // Fallback limpio si vendermas cae (500)
  vendermasOk = false;
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, created_at, updated_at) VALUES (?, ?, 'enviado', ?, ?)")
    .run("573001234567", "Clínica Norte", "2026-12-03T14:00:00Z", "2026-12-03T14:00:00Z");
  const d2 = await createDemo(env, "573001234567");
  assert.equal(d2.url, `https://cazador.test/demo/${d2.slug}`);

  // sendDraft no corta el link al guardar en notes
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('agent_mode', 'auto')").run();
  env.DB.raw.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload) VALUES ('dr-1', 'conv-demo-1', 'agente:enviar_demo', ?, 'pendiente', ?, 'enviar_demo', '{}')")
    .run(`Aquí tienes una demo pensada para tu clínica con todos los flujos de atención listos para probar cuando quieras: ${d1.url}`, "2026-12-03T15:00:00Z");
  await sendDraft(env, { id: "dr-1", conversation_id: "conv-demo-1", action: "enviar_demo", payload: "{}", created_at: "2026-12-03T15:00:00Z" },
    `Aquí tienes una demo pensada para tu clínica con todos los flujos de atención listos para probar cuando quieras: ${d1.url}`, new Date("2026-12-03T15:01:00Z"));
  const sentNote = await env.DB.prepare("SELECT text FROM notes WHERE lead = '573205574802' ORDER BY rowid DESC LIMIT 1").first<{ text: string }>();
  assert.ok(sentNote?.text.includes(d1.url), `Nota truncó la URL: ${sentNote?.text}`);
});

test("H4: detecta agente_ia (Lumina + W SMILE), deja max 1 recado sin bucle, y agentTurn reintenta con Workers AI", async () => {
  const env = makeEnv();
  const lumina = "¡Hola, Daniel! 👋 Soy el asistente virtual de Lumina Dental Studio JM. Gracias por tu interés y por compartir tu demo. Por este canal solo puedo recibir solicitudes para el consultorio, pero le puedo pasar tu mensaje al equipo.";
  const wsmile = "Hola, un gusto saludarte. Por ahora yo me encargo de ayudar a los pacientes con sus citas e información de la clínica, así que no tengo los detalles sobre cómo recibir propuestas externas por este medio. ¿Con quién tengo el gusto? Estoy tomando nota de lo que me comentas para que un colega te responda después 😊";
  const strictBot = "Soy el asistente virtual de Clínica X. Por este canal solo puedo recibir solicitudes de pacientes.";

  const a1 = await analyze(env, [], lumina, 11);
  assert.equal(a1.auto, false);
  assert.equal(a1.intent, "agente_ia");
  assert.equal(canAgentRelay(lumina), true);

  const a2 = await analyze(env, [], wsmile, 44);
  assert.equal(a2.auto, false);
  assert.equal(a2.intent, "agente_ia");
  assert.equal(canAgentRelay(wsmile), true);

  const a3 = await analyze(env, [], strictBot, 5);
  assert.equal(a3.auto, false);
  assert.equal(a3.intent, "agente_ia");
  assert.equal(canAgentRelay(strictBot), false);

  // Recado único en auto + bloqueo anti-bucle en segundo mensaje del bot
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('agent_mode', 'auto')").run();
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('daniel_wa', '573152517139')").run();
  env.DB.raw.prepare("INSERT INTO settings (key, value) VALUES ('telegram_chat', '777411998')").run();
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, conversation_id, created_at, updated_at) VALUES (?, ?, 'enviado', 'respondio', ?, ?, ?)")
    .run("573226780602", "W SMILE", "conv-bot-1", "2026-12-03T19:00:00Z", "2026-12-03T19:00:00Z");

  const r1 = await handleAiAgentReply(env, { conversationId: "conv-bot-1", lead: "573226780602", content: wsmile, at: new Date("2026-12-03T19:11:00Z") });
  assert.equal(r1, "relayed");
  const replies1 = calls.filter((c) => c.url.includes("/conversations/conv-bot-1/reply"));
  assert.equal(replies1.length, 1);
  assert.match(replies1[0].body.content, /vendermas\.pages\.dev\/w-smile-/);
  assert.match(replies1[0].body.content, /wa\.me\/573152517139/);

  const r2 = await handleAiAgentReply(env, { conversationId: "conv-bot-1", lead: "573226780602", content: "¡Claro! ¿Cuál es tu correo?", at: new Date("2026-12-03T19:12:00Z") });
  assert.equal(r2, "skipped");
  const turnBlocked = await agentTurn(env, {
    conversationId: "conv-bot-1",
    lead: "573226780602",
    history: [{ role: "user", content: "¡Claro!", created_at: "2026-12-03T19:12:00Z", sender_type: "visitor", kind: "message" }],
    text: "¡Claro!",
    mode: "auto",
  });
  assert.equal(turnBlocked, null);
  assert.equal(calls.filter((c) => c.url.includes("/conversations/conv-bot-1/reply")).length, 1);

  // Bot sin permiso de recado no responde
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, conversation_id, created_at, updated_at) VALUES (?, ?, 'enviado', 'respondio', ?, ?, ?)")
    .run("573000000099", "Bot Estricto", "conv-bot-2", "2026-12-03T19:00:00Z", "2026-12-03T19:00:00Z");
  const r3 = await handleAiAgentReply(env, { conversationId: "conv-bot-2", lead: "573000000099", content: strictBot });
  assert.equal(r3, "muted");
  assert.equal(calls.filter((c) => c.url.includes("/conversations/conv-bot-2/reply")).length, 0);

  // Reintento automático con Workers AI si OpenRouter devolvió texto no-JSON
  aiMode = "json_ok";
  env.DB.raw.prepare("INSERT INTO leads (phone, name, status, stage, conversation_id, created_at, updated_at) VALUES (?, ?, 'enviado', 'respondio', ?, ?, ?)")
    .run("573146024619", "Periodoncia Dra Calderon", "conv-human-1", "2026-12-03T15:27:00Z", "2026-12-03T15:27:00Z");
  const dec = await agentTurn(env, {
    conversationId: "conv-human-1",
    lead: "573146024619",
    history: [{ role: "user", content: "Buen día, te habla Laura Cortes auxiliar de la Dra Johanna Calderon, con quién tenemos el gusto de hablar?", created_at: "2026-12-03T15:28:00Z", sender_type: "visitor", kind: "message" }],
    text: "Buen día, te habla Laura Cortes auxiliar de la Dra Johanna Calderon, con quién tenemos el gusto de hablar?",
    mode: "auto",
    at: new Date("2026-12-03T15:29:00Z"),
  });
  assert.equal(dec?.action, "responder");
  assert.match(dec?.message ?? "", /automatizamos las citas/i);
});
