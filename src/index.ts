// Hunter Prospector · worker v1 (Canal 2: tú escribes desde el anuncio, el worker toma el relevo).
import { type Env, holdForWorker, messages, moveStage, reply, verifySignature } from "./crm.ts";
import { analyze, classify, detectAutoType, draft, pickBranch, TONE } from "./brain.ts";
import { colorFor, prospectingStart, responseMinutes } from "./timer.ts";
import APP from "./app.html";
import { api } from "./api.ts";
import { dailyPulse, notify } from "./alerts.ts";
import { isPhoneLine, lineLabel, triggerLineShield } from "./lines.ts";
import { accessCheck } from "./access.ts";
import { sendTest, verifySent } from "./auto.ts";
import { watchLines } from "./linewatch.ts";
import { authorized, login, loginPage, pwaAsset } from "./pwa.ts";
import { demoChat, getDemo, renderDemo, trackView } from "./demo.ts";
import { addNote, leadForChat, setStage } from "./store.ts";
import { renderChat, renderQueue, renderSim } from "./views.ts";
import { fillToday, rewriteOpeners, getQuota, importLeads, markLead, parseHunt, setQuota, today } from "./leads.ts";
import { autoHunt, PAISES, runHunt } from "./hunt.ts";
import { generateOne, runOrder, panelRoute as websPanel, publicRoute as webPublic } from "./webdemos.ts";
import { auditDeliveries, sendErrorText, sendFirst, sendReady, setSetting, setting, tick } from "./auto.ts";
import type { Msg } from "./timer.ts";
import { agentCases, agentCron, agentMode, agentTurn, callMinutes, decide, handleAiAgentReply, openRouter, sendDraft, callSlots, type AgentStage } from "./agent.ts";
import { humanDuration } from "./timer.ts";
import { complete } from "./llm.ts";
import { addDncBoth, enqueueWebhookDebounce, inspectInboundMedia, isBlockedDnc, processPendingWebhooks, retryWebhookFailures } from "./webhook.ts";

const now = () => new Date().toISOString();
const WEBS_CRON = "*/3 * * * *";

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/") return Response.redirect(new URL("/panel", url).toString(), 302);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/webhooks/crm" && req.method === "POST") return webhook(req, env, ctx);
    const demo = url.pathname.match(/^\/demo\/([a-z0-9-]+)(\/chat)?$/);
    if (demo) return demoRoute(req, env, ctx, demo[1], Boolean(demo[2]));
    const web = url.pathname.match(/^\/w\/([a-z0-9-]+)(\/visto|\/quiero)?\/?$/);
    if (web) return webPublic(req, env, web[1], web[2]);
    const asset = pwaAsset(url.pathname);
    if (asset) return asset;
    if (url.pathname === "/panel/login" && req.method === "POST") return login(req, env);
    if (url.pathname.startsWith("/panel")) {
      if (!(await authorized(req, env))) {
        if (url.pathname === "/panel" || url.pathname === "/panel/") return new Response(loginPage(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
        return new Response("Acceso restringido", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Prospector"' } });
      }
      return panel(req, url, env);
    }
    return new Response("No encontrado", { status: 404 });
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // Canal 3: una web demo por vuelta (cada web en su propia invocación, con su propio presupuesto de CPU)
    if (event.cron === WEBS_CRON) {
      // Cada 3 min: foto de las líneas del CRM y aviso si alguna se cae.
      ctx.waitUntil(watchLines(env).then((s) => s.length && console.log("lines", s)).catch((e) => console.error("lines", e)));
      ctx.waitUntil(sendTest(env).then((r) => r && console.log("send_test", r)).catch((e) => console.error("send_test", e)));
      ctx.waitUntil(reanalyze(env).catch((e) => console.error("reanalyze", e)));
      ctx.waitUntil(verifySent(env).catch((e) => console.error("verify_sent", e)));
      // Agente Cerrador: lo programado que ya toca y los seguimientos del día 1, 3 y 7.
      ctx.waitUntil(agentCron(env).then((r) => console.log("agent", r)).catch((e) => console.error("agent", e)));
      // Paso 0: auto-cacería cuando cola < 60 (máx. 1 cada 30 min, 4/día).
      ctx.waitUntil(autoHunt(env).then((r) => console.log("auto_hunt", r)).catch((e) => console.error("auto_hunt", e)));
      // Paso 2: auditoría de entregas cada 60 min por línea QR.
      ctx.waitUntil(auditDeliveries(env).then((r) => console.log("audit_deliveries", r)).catch((e) => console.error("audit_deliveries", e)));
      // Paso 3: reintento de webhooks fallidos (máx. 2 veces cada 3 min).
      ctx.waitUntil(retryWebhookFailures(env, handleReply).then((n) => n && console.log("wh_retry", n)).catch((e) => console.error("wh_retry", e)));
      ctx.waitUntil((async () => {
        const order = await runOrder(env);
        if (order) return console.log("webdemo", order);   // traer altas ya gasta su vuelta
        const r = await generateOne(env);
        if (r.slug) console.log("webdemo", r);
      })().catch((e) => console.error("webdemo", e)));
      return;
    }
    ctx.waitUntil((async () => {
      // Cacerías dejadas en cola (p. ej. creadas por otra vía): una por vuelta.
      const h = await env.DB.prepare("SELECT id FROM hunts WHERE status = 'pendiente' ORDER BY created_at LIMIT 1").first<{ id: string }>();
      if (h) await runHunt(env, h.id);
    })().catch((e) => console.error("hunt", e)));
    // Paso 3: webhooks cuya ventana de debounce (20 s) ya venció.
    ctx.waitUntil(processPendingWebhooks(env, handleReply).then((n) => n && console.log("wh_pending", n)).catch((e) => console.error("wh_pending", e)));
    ctx.waitUntil(tick(env).then((r) => console.log("tick", r)).catch((e) => console.error("tick", e)));
    ctx.waitUntil(accessCheck(env).catch((e) => console.error("access", e)));
    ctx.waitUntil(dailyPulse(env).catch((e) => console.error("pulse", e)));
    ctx.waitUntil(sendTest(env).then((r) => r && console.log("send_test", r)).catch((e) => console.error("send_test", e)));
  },
};


async function webhook(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await req.arrayBuffer();
  if (!(await verifySignature(env.CRM_WEBHOOK_SECRET, raw, req.headers.get("X-Signature")))) {
    return new Response("Firma inválida", { status: 401 });
  }
  const event = JSON.parse(new TextDecoder().decode(raw));
  if (event.event !== "message.received" || !(await sameClient(env, event.data?.client_id))) return new Response("ignorado");
  // Entrega al menos una vez: cada aviso se procesa una sola vez.
  const fresh = await env.DB.prepare("INSERT OR IGNORE INTO events (id, received_at) VALUES (?, ?)").bind(event.id, now()).run();
  if (!fresh.meta.changes) return new Response("repetido");
  // Debounce 20 s en D1 para agrupar globos seguidos del mismo chat.
  ctx.waitUntil(enqueueWebhookDebounce(env, event.data).catch((e) => console.error("wh_enqueue", e)));
  return new Response("ok");
}

/**
 * El webhook solo llega firmado por la integración del cliente de prospección, así que si
 * CRM_CLIENT_ID no está configurado, el worker aprende el UUID del primer aviso y lo guarda.
 */
async function sameClient(env: Env, incoming: unknown): Promise<boolean> {
  if (typeof incoming !== "string" || !incoming) return false;
  await loadClientId(env);
  if (!env.CRM_CLIENT_ID) {
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('crm_client_id', ?)").bind(incoming).run();
    await loadClientId(env);
  }
  return env.CRM_CLIENT_ID === incoming;
}

async function loadClientId(env: Env): Promise<void> {
  if (env.CRM_CLIENT_ID) return;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'crm_client_id'").first<{ value: string }>();
  if (row?.value) env.CRM_CLIENT_ID = row.value;
}

/**
 * Vuelve a leer una conversación y rehace su análisis y su sugerencia: ajuste "reanalyze" con el id
 * de la conversación (lo consume el cron de 3 min).
 */
async function reanalyze(env: Env): Promise<void> {
  const conv = await setting(env, "reanalyze");
  if (!conv) return;
  await setSetting(env, "reanalyze", "");
  const p = await env.DB.prepare("SELECT * FROM prospects WHERE conversation_id = ?").bind(conv).first<any>();
  const history = await messages(env, conv);
  const last = [...history].reverse().find((m) => m.role === "user" && (m.kind ?? "message") === "message");
  if (!last) return;
  await handleReply(env, { conversation_id: conv, content: last.content, contact_id: p?.contact_id ?? null, contact_name: p?.contact_name ?? null, created_at: last.created_at });
  await setSetting(env, "reanalyze_result", `${new Date().toISOString()} ${conv}`);
}

export async function handleReply(env: Env, data: any): Promise<void> {
  const conversationId: string = data.conversation_id;
  if (await isBlockedDnc(env, [data.contact_id, conversationId])) return;

  const history = await messages(env, conversationId);
  const start = prospectingStart(history);
  const known = await env.DB.prepare("SELECT * FROM prospects WHERE conversation_id = ?").bind(conversationId).first<any>();
  if (!start && !known) return; // chat normal (te escribió el negocio primero): no es prospección

  const lead0 = await leadForChat(env, data);
  if (await isBlockedDnc(env, [data.contact_id, conversationId, lead0])) return;

  const firstOut = known?.first_out_at ?? start?.firstOut ?? null;
  const rawContent = String(data.content ?? "");
  // El mensaje que llegó, dentro del historial del CRM (el último del negocio con ese texto).
  const inbound = [...history].reverse().find((m) => m.role === "user" && (m.kind ?? "message") === "message" && m.content === rawContent)
    ?? [...history].reverse().find((m) => m.role === "user");

  const media = inspectInboundMedia(data, inbound);
  if (media.isAudio && !media.hasText) {
    if (!known) await holdForWorker(env, conversationId).catch(() => {});
    await env.DB.prepare(
      `INSERT INTO agent_state (conversation_id, lead, stage, handoff_reason, last_in_at, created_at, updated_at)
       VALUES (?1, ?2, 'traspaso', 'audio sin transcripción', ?3, ?3, ?3)
       ON CONFLICT(conversation_id) DO UPDATE SET stage = 'traspaso', handoff_reason = 'audio sin transcripción', updated_at = ?3`,
    ).bind(conversationId, lead0, now()).run().catch(() => {});
    await addNote(env, lead0, "🎙️ Envió un audio sin transcripción — traspaso directo a Telegram");
    await notify(env, lead0, "traspaso", "🎙️ Envió un audio sin transcripción — revísalo en el CRM");
    return;
  }

  const content = media.text || rawContent;
  const inAt: string = inbound?.created_at ?? data.created_at ?? now();
  const lastOurs = [...history].reverse().find((m) => m.role !== "user" && (m.kind ?? "message") === "message" && m.created_at <= inAt);
  const secs = lastOurs ? (Date.parse(inAt) - Date.parse(lastOurs.created_at)) / 1000 : null;
  const analysis = await analyze(env, history, content, secs);
  if (analysis.auto) {
    await env.DB.prepare("INSERT OR IGNORE INTO auto_messages (conversation_id, created_at, content, auto_type) VALUES (?, ?, ?, ?)")
      .bind(conversationId, inAt, content.slice(0, 500), analysis.autoType ?? "bienvenida").run();
  }
  // Los automáticos anteriores que se reconocen solos (menú 1/2/3, bienvenida, ausencias) también se marcan.
  for (const [i, m] of history.entries()) {
    if (m.role !== "user" || (m.kind ?? "message") !== "message") continue;
    const ours = [...history.slice(0, i)].reverse().find((o) => o.role !== "user" && (o.kind ?? "message") === "message");
    const pastType = detectAutoType(m.content, ours ? (Date.parse(m.created_at) - Date.parse(ours.created_at)) / 1000 : null);
    if (pastType) {
      await env.DB.prepare("INSERT OR IGNORE INTO auto_messages (conversation_id, created_at, content, auto_type) VALUES (?, ?, ?, ?)")
        .bind(conversationId, m.created_at, String(m.content).slice(0, 500), pastType).run();
    }
  }
  const autoRows = await env.DB.prepare("SELECT created_at FROM auto_messages WHERE conversation_id = ?").bind(conversationId).all<{ created_at: string }>();
  const autoTimes = (autoRows.results ?? []).map((r) => r.created_at);
  // La primera respuesta de una PERSONA (los automáticos no cuentan).
  const firstHuman = history.find((m, i) => {
    if (m.role !== "user" || (m.kind ?? "message") !== "message" || autoTimes.includes(m.created_at)) return false;
    const ours = [...history.slice(0, i)].reverse().find((o) => o.role !== "user" && (o.kind ?? "message") === "message");
    return !detectAutoType(m.content, ours ? (Date.parse(m.created_at) - Date.parse(ours.created_at)) / 1000 : null);
  })?.created_at ?? null;
  const firstIn = known?.first_in_at ?? (analysis.auto ? null : firstHuman ?? inAt);
  const isFirstReply = !analysis.auto && !known?.first_in_at;
  const minutes = firstIn ? responseMinutes(firstOut, firstIn) : null;
  const color = firstIn ? colorFor(minutes) : null;
  const { who, intent } = analysis;
  const branch = analysis.auto ? "automatico" : pickBranch({ isFirstReply, color: color ?? "verde", who, intent });

  if (analysis.auto) {
    await addNote(env, lead0, `🤖 Respuesta automática (${analysis.autoType ?? "auto"}): “${content.slice(0, 140)}”. Todavía no contesta una persona.`);
  }
  if (!known) await holdForWorker(env, conversationId);

  const prospectStatus = intent === "no_interesa" || intent === "hostil_spam" ? "no_contactar" : "activo";
  await env.DB.prepare(
    `INSERT INTO prospects (conversation_id, number, contact_id, contact_name, origin, first_out_at, first_in_at, response_minutes, color, who_replied, branch, status, updated_at)
     VALUES (?1, ?2, ?3, ?4, 'anuncio', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
     ON CONFLICT(conversation_id) DO UPDATE SET
       first_in_at = COALESCE(prospects.first_in_at, excluded.first_in_at),
       response_minutes = COALESCE(prospects.response_minutes, excluded.response_minutes),
       color = COALESCE(prospects.color, excluded.color),
       who_replied = CASE WHEN excluded.who_replied = 'desconocido' THEN prospects.who_replied ELSE excluded.who_replied END,
       branch = excluded.branch, status = excluded.status, updated_at = excluded.updated_at`,
  ).bind(
    conversationId, data.number ?? null, data.contact_id ?? null, data.contact_name ?? null,
    firstOut, firstIn, minutes, color, who, branch, prospectStatus, now(),
  ).run();

  // CRM: la respuesta queda en la ficha del prospecto.
  const lead = lead0;
  const rawLine = data.channel_phone ?? data.line_number ?? data.number;
  if (rawLine && isPhoneLine(rawLine)) {
    const label = await lineLabel(env, String(rawLine));
    const num = String(rawLine).replace(/\D/g, "");
    const had = await env.DB.prepare("SELECT line FROM leads WHERE phone = ?").bind(lead).first<{ line: string | null }>();
    if (!had?.line) {
      await env.DB.prepare("UPDATE leads SET line = ? WHERE phone = ?").bind(num, lead).run();
      await addNote(env, lead, `📞 Conversación por ${label} (…${num.slice(-4)})`);
    }
  }
  await env.DB.prepare(
    `UPDATE leads SET color = COALESCE(color, ?), response_minutes = COALESCE(response_minutes, ?), replied_at = COALESCE(replied_at, ?),
       who_replied = CASE WHEN ? = 'desconocido' THEN who_replied ELSE ? END, updated_at = ? WHERE phone = ?`,
  ).bind(color, minutes, firstIn, who, who, now(), lead).run();

  // Paso 3: si es automático (menu_bot, bienvenida, ausencia), solo anota y corta sin llamar LLM.
  if (analysis.auto) return;

  if (intent === "hostil_spam") {
    await addDncBoth(env, [lead, data.contact_id, conversationId], "hostil/spam", now());
    await env.DB.prepare("UPDATE leads SET discard_reason = 'hostil_spam', updated_at = ? WHERE phone = ?").bind(now(), lead).run();
    await setStage(env, lead, "perdido", "hostil/spam");
    await moveStage(env, conversationId, "perdido").catch(() => {});
    await env.DB.prepare("UPDATE agent_state SET stage = 'cerrado', handoff_reason = 'hostil_spam', updated_at = ? WHERE conversation_id = ?")
      .bind(now(), conversationId).run().catch(() => {});
    const lineRow = await env.DB.prepare("SELECT line FROM leads WHERE phone = ?").bind(lead).first<{ line: string | null }>();
    if (lineRow?.line) await triggerLineShield(env, lineRow.line, "respuesta hostil/spam", 48, 0.5);
    return;
  }

  if (isFirstReply && intent !== "no_interesa") {
    await addNote(env, lead, `Respondió${minutes !== null ? ` en ${humanDuration(minutes)}` : ""}: “${content.slice(0, 140)}”`);
    await notify(env, lead, "respondio", `respondió${minutes !== null ? ` en ${humanDuration(minutes)}` : ""}: “${content.slice(0, 120)}”`);
  }

  if (intent === "no_interesa") {
    await addDncBoth(env, [lead, data.contact_id, conversationId], "dijo que no le interesa", now());
    await env.DB.prepare("UPDATE leads SET discard_reason = 'no_interesa', updated_at = ? WHERE phone = ?").bind(now(), lead).run();
    await setStage(env, lead, "perdido", "dijo que no le interesa");
    await moveStage(env, conversationId, "perdido").catch(() => {});
  } else {
    const cur = await env.DB.prepare("SELECT stage FROM leads WHERE phone = ?").bind(lead).first<{ stage: string }>();
    if (cur && ["nuevo", "contactado"].includes(cur.stage)) await setStage(env, lead, "respondio");
    if (isFirstReply) await moveStage(env, conversationId, "respondio").catch(() => {});
  }

  if (intent === "derivacion") {
    await env.DB.prepare(
      `INSERT INTO agent_state (conversation_id, lead, stage, handoff_reason, last_in_at, created_at, updated_at)
       VALUES (?1, ?2, 'traspaso', 'derivó a otro contacto', ?3, ?3, ?3)
       ON CONFLICT(conversation_id) DO UPDATE SET stage = 'traspaso', handoff_reason = 'derivó a otro contacto', updated_at = ?3`,
    ).bind(conversationId, lead, now()).run().catch(() => {});
    await notify(env, lead, "traspaso", `📇 Derivó a otro contacto: “${content.slice(0, 120)}”`);
    return;
  }

  if (intent === "agente_ia") {
    await handleAiAgentReply(env, { conversationId, lead, content });
    return;
  }

  // Agente Cerrador: desde la primera respuesta de una persona, el agente lleva la conversación.
  const mode = await agentMode(env);
  if (mode !== "apagado") {
    if (intent === "no_interesa") {
      await env.DB.prepare("UPDATE agent_state SET stage = 'cerrado', updated_at = ? WHERE conversation_id = ?").bind(now(), conversationId).run();
      return;
    }
    await agentTurn(env, { conversationId, lead, history, text: content, summary: analysis.summary, autoTimes, mode });
    return;
  }

  const text = await draft(env, { branch, history, contactName: data.contact_name ?? null, firstOut, minutes, phone: lead, autoTimes, summary: analysis.summary });
  if (!text) return;
  // Un borrador pendiente por chat: el nuevo reemplaza al anterior.
  await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE conversation_id = ? AND status = 'pendiente'").bind(conversationId).run();
  await env.DB.prepare("INSERT INTO drafts (id, conversation_id, branch, text, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), conversationId, branch, text, now()).run();
}

async function panel(req: Request, url: URL, env: Env): Promise<Response> {
  if (url.pathname === "/panel" || url.pathname === "/panel/") {
    return new Response(APP, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (url.pathname.startsWith("/panel/api/")) return api(req, url, env);
  const match = url.pathname.match(/^\/panel\/drafts\/([\w-]+)\/(send|discard)$/);
  if (match && req.method === "POST") {
    const [, id, action] = match;
    const row = await env.DB.prepare("SELECT * FROM drafts WHERE id = ? AND status = 'pendiente'").bind(id).first<any>();
    if (row) {
      await loadClientId(env);
      if (action === "send" && row.action) {
        // Borrador del agente: se envía y aplica su acción (demo, horarios o cita).
        const form = await req.formData();
        await sendDraft(env, row, String(form.get("text") ?? row.text).trim());
      } else if (action === "send") {
        const form = await req.formData();
        const text = String(form.get("text") ?? row.text).trim();
        await reply(env, row.conversation_id, text, id);
        await env.DB.prepare("UPDATE drafts SET status = 'enviado', text = ?, sent_at = ? WHERE id = ?").bind(text, now(), id).run();
        const lead = await env.DB.prepare("SELECT phone FROM leads WHERE conversation_id = ?").bind(row.conversation_id).first<{ phone: string }>();
        if (lead) await addNote(env, lead.phone, `Le respondiste: “${text.slice(0, 140)}”`);
      } else {
        await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE id = ?").bind(id).run();
      }
    }
    const back = row ? `/panel/chat/${row.conversation_id}` : "/panel";
    const referer = req.headers.get("Referer") ?? "";
    return Response.redirect(new URL(referer.includes("/panel/chat/") ? back : "/panel", url).toString(), 303);
  }

  if (url.pathname.startsWith("/panel/cola")) return queue(req, url, env);
  if (url.pathname === "/panel/webs" || url.pathname.startsWith("/panel/webs/")) return websPanel(req, url, env);

  if (url.pathname === "/panel/simular") {
    return new Response(renderSim(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  if (url.pathname === "/panel/simular/api" && req.method === "POST") return simulate(req, env);
  if (url.pathname === "/panel/simular/negocio" && req.method === "POST") return fakeBusiness(req, env);
  if (url.pathname === "/panel/simular/agente" && req.method === "POST") return simulateAgent(req, env);

  const chat = url.pathname.match(/^\/panel\/chat\/([\w-]+)(\/messages\.json|\/reply)?$/);
  if (chat) {
    const [, conversationId, sub] = chat;
    await loadClientId(env);
    if (sub === "/messages.json") {
      try {
        return Response.json(await messages(env, conversationId));
      } catch (e) {
        return Response.json({ error: String(e) }, { status: 502 });
      }
    }
    if (sub === "/reply" && req.method === "POST") {
      const text = String((await req.formData()).get("text") ?? "").trim();
      if (text) await reply(env, conversationId, text, crypto.randomUUID());
      return Response.redirect(new URL(`/panel/chat/${conversationId}`, url).toString(), 303);
    }
    const prospect = await env.DB.prepare("SELECT * FROM prospects WHERE conversation_id = ?").bind(conversationId).first();
    const pending = await env.DB.prepare("SELECT * FROM drafts WHERE conversation_id = ? AND status = 'pendiente' ORDER BY created_at DESC").bind(conversationId).first();
    return new Response(renderChat(conversationId, prospect, pending), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  return Response.redirect(new URL("/panel", url).toString(), 302);
}

/** Corre el cerebro real (cronómetro, clasificador, rama y redactor) sobre una conversación inventada. */
async function simulate(req: Request, env: Env): Promise<Response> {
  const body: any = await req.json().catch(() => null);
  const history: Msg[] = Array.isArray(body?.messages) ? body.messages.slice(-40) : [];
  const start = prospectingStart(history);
  if (!start) return Response.json({ error: "El primer mensaje tiene que ser tuyo." }, { status: 400 });
  const last = history[history.length - 1];
  if (last?.role !== "user") return Response.json({ error: "El último mensaje tiene que ser del negocio." }, { status: 400 });
  const minutes = responseMinutes(start.firstOut, start.firstIn);
  const color = colorFor(minutes);
  const isFirstReply = history.filter((m) => m.role === "user").length === 1;
  const { who, intent } = await classify(env, String(last.content ?? ""));
  const branch = pickBranch({ isFirstReply, color, who, intent });
  try {
    const text = await draft(env, { branch, history, contactName: null, firstOut: start.firstOut, minutes });
    return Response.json({ color, time: minutes === null ? "sin respuesta" : `respondió en ${humanDuration(minutes)}`, who, intent, branch, draft: text });
  } catch (e) {
    return Response.json({ error: `No pude redactar: ${String(e)}` }, { status: 502 });
  }
}

async function queue(req: Request, url: URL, env: Env): Promise<Response> {
  const go = (flash?: string) =>
    req.headers.get("X-App")
      ? Response.json({ message: flash ?? "Listo" })
      : Response.redirect(new URL("/panel#envios", url).toString(), 303);
  if (req.method !== "POST") return Response.redirect(new URL("/panel#envios", url).toString(), 302);
  if (req.method === "POST") {
    if (url.pathname === "/panel/cola/import") {
      const file = (await req.formData()).get("file") as unknown as File | string | null;
      if (!file || typeof file === "string") return go("No llegó ningún archivo.");
      try {
        const leads = parseHunt(await file.text());
        const r = await importLeads(env, leads, file.name);
        return go(`${file.name}: ${r.added} nuevos, ${r.repeated} repetidos, ${r.blocked} en No contactar.`);
      } catch (e) {
        return go(`No pude leer ${file.name}: ${String(e)}`);
      }
    }
    if (url.pathname === "/panel/cola/hunt") {
      const f = await req.formData();
      const niche = String(f.get("niche") ?? "").trim().slice(0, 80);
      const city = String(f.get("city") ?? "").trim().slice(0, 80);
      const country = String(f.get("country") ?? "MX");
      const pages = Math.max(1, Math.min(5, Number(f.get("pages")) || 3));
      if (!niche || !city || !PAISES[country]) return go("Pon nicho, ciudad y país.");
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO hunts (id, niche, city, country, pages, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(id, niche, city, country, pages, now()).run();
      await runHunt(env, id);
      const h = await env.DB.prepare("SELECT * FROM hunts WHERE id = ?").bind(id).first<any>();
      return go(h?.status === "error"
        ? `Cacería fallida: ${h.error}`
        : `${niche} en ${city}: ${h?.found ?? 0} negocios, ${h?.mobiles ?? 0} con WhatsApp, ${h?.added ?? 0} nuevos a la cola.${h?.error ? " " + h.error : ""}`);
    }
    if (url.pathname === "/panel/cola/rewrite") {
      const left = await rewriteOpeners(env, 15);
      return go(left ? `Reescritas 15; faltan ${left}. Pulsa otra vez o espera unos minutos.` : "Aperturas de hoy reescritas.");
    }
    if (url.pathname === "/panel/cola/quota") {
      await setQuota(env, Number((await req.formData()).get("quota")));
      return go("Cupo guardado.");
    }
    if (url.pathname === "/panel/cola/fill") {
      const n = await fillToday(env);
      await setSetting(env, "filled_day", today());
      return go(n ? `${n} prospectos listos para hoy, con su apertura.` : "El cupo de hoy ya está lleno o la cola está vacía.");
    }
    if (url.pathname === "/panel/cola/auto") {
      const on = String((await req.formData()).get("on")) === "on";
      if (on && !sendReady(env)) return go("Primero conecta el CRM (CRM_API_TOKEN).");
      await setSetting(env, "auto", on ? "on" : "off");
      if (on) await setSetting(env, "last_error", "");
      return go(on ? "Envío automático encendido." : "Envío automático apagado.");
    }
    const m = url.pathname.match(/^\/panel\/cola\/lead\/(\d+)$/);
    if (m) {
      const form = await req.formData();
      const action = String(form.get("action"));
      const opener = String(form.get("opener") ?? "").trim() || undefined;
      if (action === "send") {
        if (!opener) return go("El mensaje está vacío.");
        try {
          await sendFirst(env, m[1], opener);
        } catch (e) {
          return go(`No se pudo enviar: ${sendErrorText(e)}`);
        }
        await markLead(env, m[1], "enviado", opener);
        return go("Enviado.");
      }
      if (action === "save_opener" && opener) {
        // Editado a mano: el envío automático usa este texto y las ofertas ya no lo pisan (opener_v 999).
        await env.DB.prepare("UPDATE leads SET opener = ?, opener_v = 999, updated_at = ? WHERE phone = ? AND status IN ('hoy','cola')").bind(opener, now(), m[1]).run();
        return go("✓ Mensaje guardado");
      }
      if (action === "enviado" || action === "descartado" || action === "no_contactar") await markLead(env, m[1], action, opener);
      return go();
    }
  }
  const day = today();
  const counts = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM leads GROUP BY status").all<{ status: string; n: number }>();
  const list = await env.DB.prepare("SELECT * FROM leads WHERE day = ? ORDER BY status = 'enviado', rowid").bind(day).all<any>();
  const html = renderQueue({
    counts: Object.fromEntries((counts.results ?? []).map((r) => [r.status, r.n])),
    quota: await getQuota(env),
    auto: (await setting(env, "auto")) === "on",
    ready: sendReady(env),
    lastError: (await setting(env, "last_error")) || null,
    nextAt: (await setting(env, "next_send_at")) || null,
    today: list.results ?? [],
    hunts: (await env.DB.prepare("SELECT * FROM hunts ORDER BY created_at DESC LIMIT 8").all<any>()).results ?? [],
    countries: Object.values(PAISES).map((p) => [p.code, p.name]),
    sentToday: (list.results ?? []).filter((l: any) => l.status === "enviado").length,
    flash: url.searchParams.get("m"),
  });
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

const PERSONAS: Record<string, string> = {
  recepcion: "Eres la recepcionista de una clínica dental. Contestas breve y algo desconfiada, preguntas quién es y qué quiere.",
  dueno: "Eres el dueño de una clínica dental. Contestas directo, con poco tiempo, curioso pero escéptico.",
  no: "Eres el encargado de un negocio. No te interesa y lo dices con educación en una frase.",
  interesado: "Eres el dueño de un negocio y te interesa; preguntas cómo funciona y cuánto cuesta.",
};

/** La IA hace de negocio en el simulador. */
async function fakeBusiness(req: Request, env: Env): Promise<Response> {
  const body: any = await req.json().catch(() => null);
  const history: Msg[] = Array.isArray(body?.messages) ? body.messages.slice(-20) : [];
  const persona = PERSONAS[String(body?.persona)] ?? PERSONAS.recepcion;
  try {
    const text = await complete(env, [
      { role: "system", content: `${persona} Te escribe por WhatsApp alguien que no conoces. Responde como por WhatsApp: una o dos frases, sin markdown. ${TONE} Devuelve solo tu mensaje.` },
      ...history.map((m) => ({ role: m.role === "user" ? "assistant" : "user", content: m.content })),
    ], 150);
    return Response.json({ text });
  } catch (e) {
    return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 502 });
  }
}

/** Demo pública: sin contraseña, con tope diario de mensajes. */
async function demoRoute(req: Request, env: Env, ctx: ExecutionContext, slug: string, chat: boolean): Promise<Response> {
  const d = await getDemo(env, slug);
  if (!d) return new Response("Esta demo ya no está disponible.", { status: 404 });
  if (chat && req.method === "POST") {
    const body: any = await req.json().catch(() => ({}));
    try {
      return Response.json(await demoChat(env, d, Array.isArray(body?.messages) ? body.messages : [], Boolean(body?.own)));
    } catch (e) {
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('llm_last_error', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(`${new Date().toISOString()} total: ${String((e as Error)?.message ?? e)}`.slice(0, 500)).run().catch(() => {});
      return Response.json({ text: "Perdón, tuve un problema técnico. ¿Me lo repites en un momento?" });
    }
  }
  const own = new URL(req.url).searchParams.has("yo"); // tus pruebas desde el panel no cuentan como visita
  if (!own) ctx.waitUntil(trackView(env, d).catch(() => {}));
  const contact = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'daniel_wa'").first<{ value: string }>())?.value ?? null;
  return new Response(renderDemo(d, contact), { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/**
 * Corre la decisión del Agente Cerrador sobre una conversación inventada, sin enviar nada,
 * sin crear demos ni citas: para probar casos (precio, "¿eres un bot?", silencio…).
 */
async function simulateAgent(req: Request, env: Env): Promise<Response> {
  const body: any = await req.json().catch(() => null);
  const history: Msg[] = Array.isArray(body?.messages) ? body.messages.slice(-40) : [];
  const stage: AgentStage = body?.stage ?? "conversando";
  const phone = String(body?.phone ?? "5213300000000");
  const { slots, source } = await callSlots(env);
  try {
    const d = await decide(openRouter(env), {
      business: String(body?.business ?? "Clínica Dental Ejemplo"), phone, stage, demoUrl: body?.demo ? `${env.PUBLIC_URL}/demo/ejemplo` : null,
      demoViewed: Boolean(body?.demoViewed), slots, followup: Number.isInteger(body?.followup) ? body.followup : null, priceAsks: Number(body?.priceAsks ?? 0),
      cases: await agentCases(env), callMinutes: await callMinutes(env),
    }, history);
    return Response.json({ ...d, slots, slotsFrom: source });
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 502 });
  }
}
