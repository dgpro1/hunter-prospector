// API JSON del panel (la app de una sola página la consume).
import type { Env } from "./crm.ts";
import { cleanHours, getHours, sendErrorText, sendReady, setSetting, setting } from "./auto.ts";
import { crmLines } from "./crm.ts";
import { getQuota, normalizePhone, today } from "./leads.ts";
import { addNote, setStage, STAGES, STAGE_LABEL, type Stage } from "./store.ts";
import { PAISES } from "./hunt.ts";
import { buildOpener, listOffers, saveOffer, suggestOffer } from "./offers.ts";
import { rewriteOpeners } from "./leads.ts";
import { createDemo, demoPublicUrl } from "./demo.ts";
import { listLines, renameLine } from "./lines.ts";
import { linkTelegram, listAlerts, markSeen } from "./alerts.ts";
import { pushAll, saveSubscription, vapidPublic } from "./push.ts";
import { agentCases, agentMode, returnToAgent, SOMBRA_TARGET } from "./agent.ts";

const now = () => new Date().toISOString();
const BOG = "'-5 hours'"; // Bogotá no tiene horario de verano
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

export async function api(req: Request, url: URL, env: Env): Promise<Response> {
  const path = url.pathname.replace(/^\/panel\/api/, "");
  if (path === "/state") return json(await state(env));
  if (path === "/lines" && req.method === "POST") { const b: any = await req.json(); await renameLine(env, String(b.number ?? ""), String(b.label ?? "")); return json(await listLines(env)); }
  if (path === "/send-lines" && req.method === "GET") {
    try { return json({ lines: await crmLines(env), chosen: (await setting(env, "send_line")) || "rotar" }); }
    catch (e) { return json({ lines: [], chosen: "rotar", error: sendErrorText(e) }); }
  }
  if (path === "/send-lines" && req.method === "POST") {
    const b: any = await req.json().catch(() => ({}));
    await setSetting(env, "send_line", String(b.line || "rotar").slice(0, 64));
    return json({ ok: true });
  }
  if (path === "/send-gap" && req.method === "POST") {
    const b: any = await req.json().catch(() => ({}));
    const g = Math.round(Number(b.gap));
    if (!(g >= 5 && g <= 120)) return json({ error: "Elige entre 5 y 120 minutos" }, 400);
    await setSetting(env, "send_gap", String(g));
    return json({ ok: true, gap: g });
  }
  if (path === "/send-hours" && req.method === "POST") {
    const h = cleanHours(await req.json().catch(() => null));
    if (!h) return json({ error: "Revisa el horario: la hora de inicio va antes que la de fin y elige al menos un día" }, 400);
    await setSetting(env, "send_hours", JSON.stringify(h));
    return json({ ok: true, hours: h });
  }
  if (path === "/alerts" && req.method === "GET") return json(await listAlerts(env));
  if (path === "/alerts/seen" && req.method === "POST") { await markSeen(env); return json({ ok: true }); }
  if (path === "/push/key") return json({ key: vapidPublic(env) });
  if (path === "/push/sub" && req.method === "POST") { await saveSubscription(env, await req.json()); return json({ ok: true }); }
  if (path === "/push/test" && req.method === "POST") {
    await env.DB.prepare("INSERT INTO alerts (id, lead, kind, text, created_at) VALUES (?, '', 'prueba', ?, ?)").bind(crypto.randomUUID(), "✅ Notificaciones activas: así te avisaré de cada prospecto caliente", new Date().toISOString()).run();
    return json({ sent: await pushAll(env) });
  }
  if (path === "/telegram" && req.method === "POST") return json(await linkTelegram(env, String(((await req.json().catch(() => ({}))) as any)?.chat ?? "")));
  if (path === "/leads") return json(await leads(env));
  if (path === "/today") {
    // Los descartados (sin WhatsApp, saltados) no se muestran: ya no van a salir.
    const r = await env.DB.prepare("SELECT * FROM leads WHERE day = ? AND status IN ('hoy','enviado') ORDER BY status = 'enviado', rowid").bind(today()).all();
    return json(r.results ?? []);
  }
  if (path === "/drafts") {
    const r = await env.DB.prepare(
      `SELECT d.*, l.phone AS lead, l.name, l.city, l.color, l.response_minutes FROM drafts d
       LEFT JOIN leads l ON l.conversation_id = d.conversation_id
       WHERE d.status = 'pendiente' ORDER BY d.created_at DESC LIMIT 50`,
    ).all();
    return json(r.results ?? []);
  }
  if (path === "/offers" && req.method === "GET") return json(await listOffers(env));
  if (path === "/offers" && req.method === "POST") {
    const b: any = await req.json().catch(() => ({}));
    if (!String(b.niche ?? "").trim() || !b.result || !b.timeframe || !b.pain) return json({ error: "Completa nicho, resultado, plazo y lo que más odian." }, 400);
    const o = await saveOffer(env, { ...b, status: "aprobada" });
    await rewriteOpeners(env, 100);
    return json({ offer: o, preview: buildOpener({ name: "Clínica Ejemplo" }, o, "A") });
  }
  if (path === "/offers/suggest" && req.method === "POST") {
    const b: any = await req.json().catch(() => ({}));
    try { return json(await suggestOffer(env, String(b.niche ?? "").trim())); }
    catch (e) { return json({ error: String(e) }, 502); }
  }
  if (path === "/lead" && req.method === "POST") return createLead(req, env);
  const dm = path.match(/^\/lead\/([\w-]+)\/demo$/);
  if (dm && req.method === "POST") {
    const b: any = await req.json().catch(() => ({}));
    try {
      const d = await createDemo(env, dm[1], { services: b.services || undefined, hours: b.hours || undefined });
      return json({ demo: d, url: d.url ?? demoPublicUrl(env, d.slug), ...(await leadDetail(env, dm[1])) });
    } catch (e) { return json({ error: String(e) }, 400); }
  }
  const ar = path.match(/^\/lead\/([\w-]+)\/agent-resume$/);
  if (ar && req.method === "POST") {
    const st = await returnToAgent(env, ar[1]);
    if (!st) return json({ error: "Este chat no tiene estado de agente todavía" }, 404);
    return json({ ok: true, ...(await leadDetail(env, ar[1])) });
  }
  if (path === "/settings" && req.method === "POST") {
    const b: any = await req.json().catch(() => ({}));
    if ("agent_mode" in b) {
      const mode = ["apagado", "sombra", "auto"].includes(b.agent_mode) ? b.agent_mode : "apagado";
      if (mode === "auto") {
        const sombraCount = Number(await setting(env, "agent_sombra_ok")) || 0;
        if (sombraCount < SOMBRA_TARGET && !b.force) {
          return json({
            error: `Antes de pasar a Automático aprueba al menos ${SOMBRA_TARGET} respuestas en Sombra (${sombraCount}/${SOMBRA_TARGET}).`,
            sombraCount,
            sombraTarget: SOMBRA_TARGET,
          }, 400);
        }
      }
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('agent_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(mode).run();
    }
    if ("agent_cases" in b) {
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('agent_cases', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(b.agent_cases ?? "").slice(0, 1500)).run();
    }
    if ("daniel_wa" in b) {
      const wa = String(b.daniel_wa ?? "").replace(/\D/g, "");
      await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('daniel_wa', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(wa).run();
    }
    return json({ ok: true });
  }
  const m = path.match(/^\/lead\/([\w-]+)$/);
  if (m) return req.method === "POST" ? updateLead(req, env, m[1]) : json(await leadDetail(env, m[1]));
  return json({ error: "No encontrado" }, 404);
}

async function state(env: Env) {
  const db = env.DB;
  const day = today();
  const [stages, k, series, colors, variants, niches, activity, agenda, hunts, drafts, sentToday] = await Promise.all([
    db.prepare("SELECT stage, COUNT(*) n, COALESCE(SUM(value),0) v FROM leads WHERE status != 'descartado' GROUP BY stage").all<any>(),
    db.prepare(
      `SELECT COUNT(*) total,
         SUM(CASE WHEN sent_at IS NOT NULL OR stage != 'nuevo' THEN 1 ELSE 0 END) contacted,
         SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) replied,
         SUM(CASE WHEN stage IN ('demo','llamada','propuesta') THEN 1 ELSE 0 END) hot,
         SUM(CASE WHEN stage = 'ganado' THEN 1 ELSE 0 END) won,
         COALESCE(SUM(CASE WHEN stage = 'ganado' THEN value END),0) won_value,
         COALESCE(SUM(CASE WHEN stage NOT IN ('ganado','perdido') THEN value END),0) pipeline_value,
         SUM(CASE WHEN status = 'cola' THEN 1 ELSE 0 END) queued,
         SUM(CASE WHEN next_at IS NOT NULL AND next_at < ? AND stage NOT IN ('ganado','perdido') THEN 1 ELSE 0 END) overdue,
         AVG(response_minutes) avg_response
       FROM leads WHERE status != 'descartado'`,
    ).bind(now()).first<any>(),
    db.prepare(
      `SELECT d, SUM(s) sent, SUM(r) replies FROM (
         SELECT date(sent_at, ${BOG}) d, 1 s, 0 r FROM leads WHERE sent_at >= date('now','-14 days')
         UNION ALL SELECT date(replied_at, ${BOG}) d, 0 s, 1 r FROM leads WHERE replied_at >= date('now','-14 days')
       ) GROUP BY d ORDER BY d`,
    ).all<any>(),
    db.prepare("SELECT color, COUNT(*) n FROM leads WHERE color IS NOT NULL GROUP BY color").all<any>(),
    db.prepare(
      `SELECT variant, COUNT(*) sent, SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) replied
       FROM leads WHERE variant IS NOT NULL AND sent_at IS NOT NULL GROUP BY variant`,
    ).all<any>(),
    db.prepare(
      `SELECT COALESCE(niche,'(sin nicho)') niche, COUNT(*) n, SUM(CASE WHEN replied_at IS NOT NULL THEN 1 ELSE 0 END) replied
       FROM leads WHERE status != 'descartado' GROUP BY niche ORDER BY n DESC LIMIT 6`,
    ).all<any>(),
    db.prepare(
      `SELECT n.text, n.kind, n.created_at, n.lead, l.name FROM notes n LEFT JOIN leads l ON l.phone = n.lead
       ORDER BY n.created_at DESC LIMIT 12`,
    ).all<any>(),
    db.prepare(
      `SELECT phone, name, next_at, next_text, stage FROM leads
       WHERE next_at IS NOT NULL AND stage NOT IN ('ganado','perdido') ORDER BY next_at LIMIT 8`,
    ).all<any>(),
    db.prepare("SELECT * FROM hunts ORDER BY created_at DESC LIMIT 8").all<any>(),
    db.prepare("SELECT COUNT(*) n FROM drafts WHERE status = 'pendiente'").first<any>(),
    db.prepare("SELECT COUNT(*) n FROM leads WHERE day = ? AND status = 'enviado'").bind(day).first<any>(),
  ]);
  return {
    day,
    stages: STAGES.map((s) => {
      const row = (stages.results ?? []).find((r: any) => r.stage === s);
      return { key: s, label: STAGE_LABEL[s], n: row?.n ?? 0, value: row?.v ?? 0 };
    }),
    kpis: k,
    series: series.results ?? [],
    colors: colors.results ?? [],
    variants: variants.results ?? [],
    niches: niches.results ?? [],
    lines: await listLines(env),
    activity: activity.results ?? [],
    agenda: agenda.results ?? [],
    hunts: hunts.results ?? [],
    drafts: drafts?.n ?? 0,
    sending: {
      sentToday: sentToday?.n ?? 0,
      quota: await getQuota(env),
      auto: (await setting(env, "auto")) === "on",
      ready: sendReady(env),
      line: (await setting(env, "send_line")) || "rotar",
      hours: await getHours(env),
      gap: Number((await setting(env, "send_gap")) || 15),
      nextAt: (await setting(env, "next_send_at")) || null,
      lastError: (await setting(env, "last_error")) || null,
    },
    countries: Object.values(PAISES).map((p) => [p.code, p.name]),
    danielWa: (await setting(env, "daniel_wa")) || "",
    agent: await agentSummary(env),
  };
}

async function leads(env: Env) {
  const r = await env.DB.prepare(
    `SELECT l.phone, l.name, l.city, l.niche, l.rating, l.stage, l.origin, l.color, l.value, l.next_at, l.next_text, l.status, l.sent_at,
            l.replied_at, l.response_minutes, l.variant, l.conversation_id, l.updated_at, d.views AS demo_views, d.messages AS demo_messages,
            l.line, li.label AS line_label, ag.stage AS agent_stage, ag.handoff_reason
     FROM leads l LEFT JOIN demos d ON d.lead = l.phone LEFT JOIN lines li ON li.number = l.line LEFT JOIN agent_state ag ON ag.conversation_id = l.conversation_id
     WHERE l.status != 'descartado' ORDER BY l.updated_at DESC LIMIT 1500`,
  ).all();
  return r.results ?? [];
}

async function leadDetail(env: Env, id: string) {
  const lead = await env.DB.prepare("SELECT l.*, li.label AS line_label FROM leads l LEFT JOIN lines li ON li.number = l.line WHERE l.phone = ?").bind(id).first<any>();
  if (!lead) return { error: "No existe" };
  const notes = await env.DB.prepare("SELECT * FROM notes WHERE lead = ? ORDER BY created_at DESC LIMIT 100").bind(id).all();
  const draft = lead.conversation_id
    ? await env.DB.prepare("SELECT * FROM drafts WHERE conversation_id = ? AND status = 'pendiente' ORDER BY created_at DESC").bind(lead.conversation_id).first()
    : null;
  const demo = await env.DB.prepare("SELECT slug, views, messages, last_view_at, services, hours, knowledge IS NOT NULL AS has_web FROM demos WHERE lead = ?").bind(id).first();
  const agent = lead.conversation_id
    ? await env.DB.prepare("SELECT * FROM agent_state WHERE conversation_id = ?").bind(lead.conversation_id).first()
    : await env.DB.prepare("SELECT * FROM agent_state WHERE lead = ?").bind(id).first();
  return { lead, notes: notes.results ?? [], draft, demo, agent };
}

async function updateLead(req: Request, env: Env, id: string): Promise<Response> {
  const b: any = await req.json().catch(() => ({}));
  const exists = await env.DB.prepare("SELECT phone FROM leads WHERE phone = ?").bind(id).first();
  if (!exists) return json({ error: "No existe" }, 404);
  if (b.stage && (STAGES as readonly string[]).includes(b.stage)) await setStage(env, id, b.stage as Stage);
  const sets: string[] = [], vals: unknown[] = [];
  if ("value" in b) { sets.push("value = ?"); vals.push(b.value === "" || b.value == null ? null : Number(b.value)); }
  if ("next_at" in b) { sets.push("next_at = ?"); vals.push(b.next_at || null); }
  if ("next_text" in b) { sets.push("next_text = ?"); vals.push(String(b.next_text ?? "").slice(0, 200) || null); }
  if ("name" in b && String(b.name).trim()) { sets.push("name = ?"); vals.push(String(b.name).trim().slice(0, 120)); }
  if (sets.length) {
    await env.DB.prepare(`UPDATE leads SET ${sets.join(", ")}, updated_at = ? WHERE phone = ?`).bind(...vals, now(), id).run();
    if ("next_at" in b && b.next_at) await addNote(env, id, `Próxima acción: ${b.next_text || "seguimiento"} · ${String(b.next_at).slice(0, 16).replace("T", " ")}`);
    if ("value" in b && b.value) await addNote(env, id, `Valor del trato: ${Number(b.value).toLocaleString("es-CO")} USD`);
  }
  if (b.note && String(b.note).trim()) await addNote(env, id, String(b.note).trim().slice(0, 2000), "nota");
  return json(await leadDetail(env, id));
}

async function createLead(req: Request, env: Env): Promise<Response> {
  const b: any = await req.json().catch(() => ({}));
  const name = String(b.name ?? "").trim();
  const phone = normalizePhone(b.phone);
  if (!name || !phone) return json({ error: "Pon nombre y un WhatsApp con código de país." }, 400);
  const at = now();
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO leads (phone, name, city, niche, origin, stage, status, batch, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'manual', 'nuevo', 'cola', 'manual', ?, ?)`,
  ).bind(phone, name, b.city || null, b.niche || null, at, at).run();
  if (!r.meta.changes) return json({ error: "Ese número ya está en tu CRM." }, 409);
  await addNote(env, phone, "Ficha creada a mano");
  return json(await leadDetail(env, phone));
}

/** Tarjeta del Agente Cerrador: modo, casos que puede citar y cómo va. */
async function agentSummary(env: Env) {
  const r = await env.DB.prepare("SELECT stage, COUNT(*) n FROM agent_state GROUP BY stage").all<{ stage: string; n: number }>();
  const by = Object.fromEntries((r.results ?? []).map((x) => [x.stage, x.n]));
  const pending = await env.DB.prepare("SELECT COUNT(*) n FROM drafts WHERE status = 'pendiente' AND action IS NOT NULL").first<{ n: number }>();
  const sombraCount = Number(await setting(env, "agent_sombra_ok")) || 0;
  return {
    mode: await agentMode(env),
    cases: await agentCases(env),
    stages: by,
    pending: pending?.n ?? 0,
    sombraCount,
    sombraTarget: SOMBRA_TARGET,
  };
}
