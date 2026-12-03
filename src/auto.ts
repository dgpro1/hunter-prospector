// Envío automático por el CRM Hunter AI (Paso 2 V3): reloj y cupo por línea QR,
// pausa mediodía, lock anti-duplicados, 11 países + 3 husos US, afinidad rescate y auditoría 60m.
import { CrmError, crmLines, messages, reply, startChat, type Env, type Line } from "./crm.ts";
import { lineDailyCap, lineLabel, shortNumber, triggerLineShield } from "./lines.ts";
import { notifySystem } from "./alerts.ts";
import { addNote } from "./store.ts";
import { OPENER_V, refreshOpenerGreeting } from "./offers.ts";
import { fillToday, markLead, markRescueSent, pickRescueLead, rewriteOpeners, today, topUpToday } from "./leads.ts";

const US_PACIFIC_AREAS = new Set([
  "213", "310", "323", "424", "562", "626", "661", "714", "747", "818", "909", "949",
  "619", "858", "408", "415", "510", "650", "702", "206", "503",
]);
const US_CENTRAL_AREAS = new Set([
  "281", "346", "713", "832", "214", "469", "682", "817", "972",
  "210", "512", "737", "956", "312", "773", "630", "847",
]);
const DO_AREAS = new Set(["809", "829", "849"]);

/** Zona horaria real según prefijo de país (11 países) + 3 husos horarios en EE. UU. */
export function zoneFor(phone: string): string {
  const d = String(phone ?? "").replace(/\D/g, "");
  if (d.startsWith("52")) return "America/Mexico_City";
  if (d.startsWith("34")) return "Europe/Madrid";
  if (d.startsWith("57")) return "America/Bogota";
  if (d.startsWith("56")) return "America/Santiago";
  if (d.startsWith("51")) return "America/Lima";
  if (d.startsWith("54")) return "America/Argentina/Buenos_Aires";
  if (d.startsWith("593")) return "America/Guayaquil";
  if (d.startsWith("506")) return "America/Costa_Rica";
  if (d.startsWith("507")) return "America/Panama";
  if (d.startsWith("1")) {
    const area = d.slice(1, 4);
    if (DO_AREAS.has(area)) return "America/Santo_Domingo";
    if (US_PACIFIC_AREAS.has(area)) return "America/Los_Angeles";
    if (US_CENTRAL_AREAS.has(area)) return "America/Chicago";
    return "America/New_York";
  }
  return "America/Bogota";
}

/** Horario de envío en la hora local del negocio: de "from" a "to" (horas 0–24) los días "days" (0 = domingo). */
export type Hours = { from: number; to: number; days: number[] };
export const DEFAULT_HOURS: Hours = { from: 9, to: 19, days: [1, 2, 3, 4, 5, 6] };
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Valida un horario que llega del panel; null si no tiene sentido. */
export function cleanHours(raw: any): Hours | null {
  const from = Number(raw?.from), to = Number(raw?.to);
  const days: number[] = [...new Set<number>((Array.isArray(raw?.days) ? raw.days : []).map(Number))]
    .filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort((a, b) => a - b);
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > 24 || from >= to || !days.length) return null;
  return { from, to, days };
}

export async function getHours(env: Env): Promise<Hours> {
  try { return cleanHours(JSON.parse((await setting(env, "send_hours")) || "null")) ?? DEFAULT_HOURS; } catch { return DEFAULT_HOURS; }
}

function localTimeParts(phone: string, date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zoneFor(phone), weekday: "short", hour: "numeric", minute: "numeric", hourCycle: "h23",
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const minute = Number(parts.find((p) => p.type === "minute")?.value);
  const day = WEEKDAY.indexOf(parts.find((p) => p.type === "weekday")?.value ?? "");
  return { day, hour, mins: hour * 60 + minute };
}

export function inWindow(phone: string, date = new Date(), hours: Hours = DEFAULT_HOURS): boolean {
  const { day, hour } = localTimeParts(phone, date);
  return hours.days.includes(day) && hour >= hours.from && hour < hours.to;
}

/** Horario frío estricto: L–V 09:00–18:30, Sáb 09:30–13:30, Dom OFF. */
export function inColdWindow(phone: string, date = new Date()): boolean {
  const { day, mins } = localTimeParts(phone, date);
  if (day === 0) return false;
  if (day === 6) return mins >= 570 && mins < 810; // 09:30–13:30
  return mins >= 540 && mins < 1110; // 09:00–18:30
}

export async function setting(env: Env, key: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

/** El envío sale por el CRM: basta con el token de la integración. */
export const sendReady = (env: Env) => Boolean(env.CRM_API_TOKEN);

type LineRow = {
  number: string;
  created_at?: string | null;
  warmup_started_at?: string | null;
  shield_factor?: number | null;
  shield_until?: string | null;
  next_send_at?: string | null;
  sent_day?: string | null;
  sent_today?: number | null;
  lunch_day?: string | null;
};

async function getLineRow(env: Env, number: string): Promise<LineRow | null> {
  if (!number) return null;
  try {
    return await env.DB.prepare(
      `SELECT number, created_at, warmup_started_at, shield_factor, shield_until, next_send_at, sent_day, sent_today, lunch_day
       FROM lines WHERE number = ?`,
    ).bind(number).first<LineRow>();
  } catch {
    return env.DB.prepare("SELECT number, created_at FROM lines WHERE number = ?").bind(number).first<LineRow>().catch(() => null);
  }
}

/**
 * Elige una línea QR conectada que haya cumplido su pausa y no haya topado su cupo diario.
 * Si `requiredNumber` viene definido (ej. rescate 48–72h), exige esa línea exacta sin rotar.
 */
export async function pickReadyLine(
  env: Env,
  connected: Line[],
  now = new Date(),
  requiredNumber?: string | null,
): Promise<Line | null> {
  if (!connected.length) return null;
  const day = today(now);

  for (const l of connected) {
    const clean = (l.number ?? "").replace(/\D/g, "");
    if (clean) {
      await env.DB.prepare("INSERT OR IGNORE INTO lines (number, label, created_at) VALUES (?, ?, ?)")
        .bind(clean, l.label || `Línea`, now.toISOString()).run().catch(() => {});
    }
  }

  let pool = connected;
  if (requiredNumber) {
    const req = requiredNumber.replace(/\D/g, "");
    pool = connected.filter((l) => (l.number ?? "").replace(/\D/g, "") === req);
  } else {
    const chosen = (await setting(env, "send_line")) || "rotar";
    if (chosen !== "rotar") pool = connected.filter((l) => l.id === chosen);
  }
  if (!pool.length) return null;

  const candidates: { line: Line; sentToday: number }[] = [];
  for (const l of pool) {
    const num = (l.number ?? "").replace(/\D/g, "");
    const row = num ? await getLineRow(env, num) : null;
    if (row?.next_send_at && Date.parse(row.next_send_at) > now.getTime()) continue;
    const sentToday = row?.sent_day === day ? Number(row?.sent_today ?? 0) : 0;
    const cap = row ? lineDailyCap(row, now) : 20;
    if (sentToday >= cap) continue;
    candidates.push({ line: l, sentToday });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.sentToday - b.sentToday);
  return candidates[0].line;
}

/** Programa el próximo envío independiente de la línea QR (22–38 min o descanso mediodía 35–50 min). */
export async function scheduleNextLineSend(
  env: Env,
  lineNumber: string,
  now = new Date(),
  rng = Math.random,
): Promise<{ nextAt: string; lunchBreak: boolean }> {
  const clean = lineNumber.replace(/\D/g, "");
  const day = today(now);
  const bogHour = Number(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Bogota", hour: "numeric", hourCycle: "h23",
  }).formatToParts(now).find((p) => p.type === "hour")?.value);
  const row = clean ? await getLineRow(env, clean) : null;
  const lunchBreak = (bogHour === 12 || bogHour === 13) && row?.lunch_day !== day;
  const gapMin = lunchBreak ? 35 + rng() * 15 : 22 + rng() * 16;
  const nextAt = new Date(now.getTime() + gapMin * 60_000).toISOString();
  const nextCount = row?.sent_day === day ? Number(row?.sent_today ?? 0) + 1 : 1;

  if (clean) {
    await env.DB.prepare(
      `UPDATE lines
       SET next_send_at = ?, sent_day = ?, sent_today = ?, lunch_day = CASE WHEN ? THEN ? ELSE lunch_day END
       WHERE number = ?`,
    ).bind(nextAt, day, nextCount, lunchBreak ? 1 : 0, day, clean).run().catch(() => {});
  }
  return { nextAt, lunchBreak };
}

/**
 * Línea por la que sale el próximo mensaje manual (ajuste "send_line" o rotación).
 */
export async function pickLine(env: Env): Promise<Line> {
  const lines = (await crmLines(env)).filter((l) => l.connected);
  if (!lines.length) throw new CrmError(0, "no_line", "No hay ninguna línea QR conectada en el CRM");
  const chosen = (await setting(env, "send_line")) || "rotar";
  if (chosen !== "rotar") {
    const line = lines.find((l) => l.id === chosen);
    if (!line) throw new CrmError(0, "line_off", "La línea elegida no está conectada en el CRM");
    return line;
  }
  const cursor = Number((await setting(env, "line_cursor")) || 0);
  await setSetting(env, "line_cursor", String(cursor + 1));
  return lines[cursor % lines.length];
}

/** Escribe primero por el CRM y deja la ficha unida a la conversación y a la línea. */
export async function sendFirst(env: Env, phone: string, text: string, forcedLine?: Line): Promise<string | null> {
  const line = forcedLine ?? (await pickLine(env));
  const { conversationId, lineNumber } = await startChat(env, line.id, phone, text, `apertura-${phone}`);
  const num = lineNumber ?? line.number;
  await env.DB.prepare("UPDATE leads SET conversation_id = COALESCE(?, conversation_id), line = COALESCE(line, ?) WHERE phone = ?")
    .bind(conversationId || null, num, phone).run();
  const label = num ? await lineLabel(env, num) : line.label;
  await addNote(env, phone, `📞 Primer mensaje por ${label}${num ? ` (…${num.slice(-4)})` : ""}, vía CRM`);
  return num;
}

/** Traduce un error de envío a algo que se entienda en el panel. */
export function sendErrorText(e: unknown): string {
  if (e instanceof CrmError && e.status === 404 && /conversations\/start/.test(e.message) && !/line/i.test(e.message)) {
    return "El CRM todavía no tiene el endpoint para escribir primero (POST /conversations/start). Mientras, usa “Abrir en WhatsApp”.";
  }
  if (e instanceof CrmError && e.code === "no_line") return "No hay ninguna línea QR conectada en el CRM. Los envíos esperan hasta que reconectes una.";
  if (e instanceof CrmError && e.code === "line_off") return "La línea elegida está desconectada en el CRM. Los envíos esperan; no se usa otro número.";
  if (e instanceof CrmError && e.status === 404) return "La línea elegida ya no existe en el CRM. Elige otra en Envíos.";
  if (e instanceof CrmError && e.status === 403) return "La integración del CRM no tiene permiso (necesita inbox.reply y channels.read).";
  return String(e instanceof Error ? e.message : e);
}

/** Envía 1 toque de rescate 48–72h SOLO por la misma línea QR original del lead. */
export async function sendRescueIfDue(
  env: Env,
  connected: Line[],
  now = new Date(),
  rng = Math.random,
): Promise<string | null> {
  const pick = await pickRescueLead(env, now);
  if (!pick || !pick.lead.line) return null;
  if (!inColdWindow(pick.lead.phone, now)) return null;
  const line = await pickReadyLine(env, connected, now, pick.lead.line);
  if (!line) return null;

  if (pick.lead.conversation_id) {
    await reply(env, pick.lead.conversation_id, pick.text, `rescue-${pick.lead.phone}`);
  } else {
    const { conversationId } = await startChat(env, line.id, pick.lead.phone, pick.text, `rescue-${pick.lead.phone}`);
    if (conversationId) {
      await env.DB.prepare("UPDATE leads SET conversation_id = ? WHERE phone = ?").bind(conversationId, pick.lead.phone).run();
    }
  }
  await markRescueSent(env, pick.lead.phone, now);
  await scheduleNextLineSend(env, (line.number ?? pick.lead.line), now, rng);
  return `rescate ${pick.lead.phone}`;
}

async function handleCrmSendError(env: Env, e: unknown, date: Date): Promise<string> {
  const msg = sendErrorText(e);
  await setSetting(env, "last_error", `${date.toISOString()} ${msg}`);

  if (e instanceof CrmError && (e.status === 401 || e.status === 403)) {
    await setSetting(env, "auto", "off");
    await notifySystem(env, "envio", `🚨 Envío automático pausado (${e.status}): ${msg}`).catch(() => {});
    return "error auth";
  }

  const streak = Number((await setting(env, "send_5xx_streak")) || 0) + 1;
  await setSetting(env, "send_5xx_streak", String(streak));
  const waitMin = streak === 1 ? 5 : streak === 2 ? 15 : 30;
  await setSetting(env, "send_backoff_until", new Date(date.getTime() + waitMin * 60_000).toISOString());
  if (streak >= 3) {
    await setSetting(env, "auto", "off");
    await notifySystem(env, "envio", `⏸️ Envío pausado tras ${streak} fallos seguidos del CRM: ${msg}`).catch(() => {});
  }
  return "backoff 5xx";
}

/** Cada minuto: gestiona rescates 48–72h, reloj por QR, lock 'enviando', 3 saltos en sin_wa y backoff 5xx. */
export async function tick(env: Env, date = new Date(), opts: { rng?: () => number } = {}): Promise<string> {
  const rng = opts.rng ?? Math.random;
  const pendingRewrite = await env.DB.prepare("SELECT 1 FROM leads WHERE status = 'hoy' AND (opener_v IS NULL OR opener_v < ?) LIMIT 1").bind(OPENER_V).first();
  if (pendingRewrite) return `reescribiendo, faltan ${await rewriteOpeners(env, 40)}`;
  if ((await setting(env, "auto")) !== "on") return "apagado";
  if (!sendReady(env)) return "sin CRM";

  const backoffUntil = await setting(env, "send_backoff_until");
  if (backoffUntil && Date.parse(backoffUntil) > date.getTime()) return "en backoff 5xx";

  // Recuperar locks colgados >5 min
  const staleAt = new Date(date.getTime() - 5 * 60_000).toISOString();
  await env.DB.prepare("UPDATE leads SET status = 'hoy', locked_at = NULL WHERE status = 'enviando' AND (locked_at IS NULL OR locked_at <= ?)")
    .bind(staleAt).run().catch(() => {});

  const day = today(date);
  if ((await setting(env, "filled_day")) !== day) {
    await fillToday(env, date);
    await setSetting(env, "filled_day", day);
  } else {
    const hasHoy = await env.DB.prepare("SELECT 1 FROM leads WHERE status = 'hoy' AND day = ? LIMIT 1").bind(day).first();
    if (!hasHoy) await topUpToday(env, date);
  }

  let connected: Line[] = [];
  try {
    connected = (await crmLines(env)).filter((l) => l.connected);
  } catch (e) {
    return handleCrmSendError(env, e, date);
  }
  if (!connected.length) {
    await setSetting(env, "last_error", `${date.toISOString()} No hay ninguna línea QR conectada en el CRM.`);
    return "línea caída, en pausa";
  }

  try {
    const rescued = await sendRescueIfDue(env, connected, date, rng);
    if (rescued) {
      await setSetting(env, "send_5xx_streak", "0");
      return rescued;
    }
  } catch (e) {
    if (e instanceof CrmError && e.code === "not_on_whatsapp") {
      // No debería ocurrir en un contacto ya enviado, pero lo manejamos seguro sin romper el cron.
      await setSetting(env, "last_error", `${date.toISOString()} rescate sin_wa`);
    } else {
      return handleCrmSendError(env, e, date);
    }
  }

  const line = await pickReadyLine(env, connected, date);
  if (!line) return "esperando pausa";

  const rawCustomHours = await setting(env, "send_hours");
  let customHours: Hours | null = null;
  if (rawCustomHours) {
    try { customHours = cleanHours(JSON.parse(rawCustomHours)); } catch { customHours = null; }
  }
  const canSendNow = (phone: string) => customHours ? inWindow(phone, date, customHours) : inColdWindow(phone, date);

  for (let attempt = 0; attempt < 3; attempt++) {
    const pending = await env.DB.prepare("SELECT * FROM leads WHERE status = 'hoy' AND day = ? ORDER BY rowid").bind(day).all<any>();
    const lead = (pending.results ?? []).find((l: any) => canSendNow(l.phone));
    if (!lead) return attempt > 0 ? "repuesto, sin horario" : "nadie en horario";

    const lock = await env.DB.prepare("UPDATE leads SET status = 'enviando', locked_at = ? WHERE phone = ? AND status = 'hoy'")
      .bind(date.toISOString(), lead.phone).run();
    if (!lock.meta.changes) continue;

    try {
      const openerText = refreshOpenerGreeting(lead.opener, lead.phone, date);
      if (openerText !== lead.opener) {
        await env.DB.prepare("UPDATE leads SET opener = ? WHERE phone = ?").bind(openerText, lead.phone).run().catch(() => {});
      }
      const usedNum = await sendFirst(env, lead.phone, openerText, line);
      await markLead(env, lead.phone, "enviado");
      await env.DB.prepare("UPDATE leads SET locked_at = NULL WHERE phone = ?").bind(lead.phone).run().catch(() => {});
      await setSetting(env, "send_5xx_streak", "0");
      await scheduleNextLineSend(env, usedNum ?? line.number ?? "", date, rng);
      return `enviado ${lead.phone}`;
    } catch (e) {
      await env.DB.prepare("UPDATE leads SET locked_at = NULL WHERE phone = ?").bind(lead.phone).run().catch(() => {});
      if (e instanceof CrmError && e.code === "not_on_whatsapp") {
        await markLead(env, lead.phone, "descartado", undefined, "sin_wa");
        await addNote(env, lead.phone, "Sin WhatsApp (comprobado por el CRM)");
        await topUpToday(env, date);
        continue;
      }
      await env.DB.prepare("UPDATE leads SET status = 'hoy' WHERE phone = ? AND status = 'enviando'").bind(lead.phone).run().catch(() => {});
      return handleCrmSendError(env, e, date);
    }
  }
  return "3 sin_wa en vuelta";
}

/** Auditor de entregas cada 60 min: si >=30 % de envíos recientes de una línea fallan en el CRM, activa Auto-Escudo 50 %. */
export async function auditDeliveries(env: Env, now = new Date()): Promise<string> {
  const lastAt = await setting(env, "last_delivery_audit_at");
  if (lastAt && now.getTime() - Date.parse(lastAt) < 60 * 60_000) return "reciente";
  await setSetting(env, "last_delivery_audit_at", now.toISOString());

  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT phone, conversation_id, line FROM leads
     WHERE status = 'enviado' AND conversation_id IS NOT NULL AND line IS NOT NULL AND sent_at >= ?
     ORDER BY sent_at DESC LIMIT 25`,
  ).bind(since).all<{ phone: string; conversation_id: string; line: string }>();
  const list = rows.results ?? [];
  if (!list.length) return "sin envíos recientes";

  const stats = new Map<string, { total: number; failed: number }>();
  for (const l of list) {
    try {
      const msgs: any[] = await messages(env, l.conversation_id);
      const first = msgs.find((m) => m.role !== "user" && (m.kind ?? "message") === "message");
      if (!first) continue;
      const st = String(first.delivery_status ?? "").toLowerCase();
      const cur = stats.get(l.line) ?? { total: 0, failed: 0 };
      cur.total++;
      if (["failed", "undelivered", "error"].includes(st)) cur.failed++;
      stats.set(l.line, cur);
    } catch { /* ignorar fallo individual de lectura */ }
  }

  const summary: any[] = [];
  for (const [lineNum, s] of stats.entries()) {
    const failRate = s.total > 0 ? s.failed / s.total : 0;
    summary.push({ line: lineNum, total: s.total, failed: s.failed, failRate });
    if (s.total >= 5 && failRate >= 0.3) {
      await triggerLineShield(env, lineNum, `fallo de entrega ${Math.round(failRate * 100)}% (>=30%) en CRM`, 48, 0.5, now);
    }
  }
  await setSetting(env, "delivery_audit_result", JSON.stringify({ at: now.toISOString(), lines: summary }));
  return `auditadas ${stats.size} líneas`;
}

/**
 * One-off test send: the "send_test" setting names one lead's phone. The cron sends that
 * lead's opener once, clears the setting before sending, and leaves the outcome in "send_test_result".
 */
export async function sendTest(env: Env): Promise<string | null> {
  const phone = await setting(env, "send_test");
  if (!phone) return null;
  await setSetting(env, "send_test", "");
  const lead = await env.DB.prepare("SELECT phone, opener FROM leads WHERE phone = ?").bind(phone).first<any>();
  let result: string;
  if (!lead) result = `sin lead ${phone}`;
  else {
    try {
      await sendFirst(env, lead.phone, lead.opener);
      await markLead(env, lead.phone, "enviado");
      const row = await env.DB.prepare("SELECT conversation_id, line FROM leads WHERE phone = ?").bind(phone).first<any>();
      result = `enviado ${phone} conv=${row?.conversation_id ?? ""} line=${row?.line ?? ""}`;
    } catch (e) {
      result = `error ${e instanceof CrmError ? `${e.status} ${e.code} ` : ""}${sendErrorText(e)}`;
    }
  }
  await setSetting(env, "send_test_result", `${new Date().toISOString()} ${result}`);
  return result;
}

/**
 * Revisión pedida a mano (ajuste "verify_sent" = "pedido"): para cada lead enviado por el CRM mira
 * cómo quedó su primer mensaje (delivery_status de WhatsApp) y deja el resultado en "verify_sent_result".
 */
export async function verifySent(env: Env): Promise<void> {
  if ((await setting(env, "verify_sent")) !== "pedido") return;
  await setSetting(env, "verify_sent", "hecho");
  const rows = await env.DB.prepare("SELECT phone, name, conversation_id FROM leads WHERE conversation_id IS NOT NULL AND status = 'enviado'").all<any>();
  const out: any[] = [];
  for (const l of rows.results ?? []) {
    try {
      const msgs: any[] = await messages(env, l.conversation_id);
      const first = msgs.find((m) => m.role !== "user" && (m.kind ?? "message") === "message");
      out.push({ phone: l.phone, name: l.name, status: first?.delivery_status ?? null, error: first?.delivery_error ?? null, ext: Boolean(first?.external_message_id), replies: msgs.filter((m) => m.role === "user").length });
    } catch (e) {
      out.push({ phone: l.phone, name: l.name, fail: String(e instanceof Error ? e.message : e).slice(0, 120) });
    }
  }
  await setSetting(env, "verify_sent_result", JSON.stringify({ at: new Date().toISOString(), out }));
}
