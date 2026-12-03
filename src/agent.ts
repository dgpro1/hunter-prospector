// Agente Cerrador: desde la primera respuesta de una persona toma el chat, envía la demo y lleva a una llamada con Daniel.
// Escribe como Daniel. Todo sale por el CRM (/reply) y la cita queda en el calendario del CRM, que la sube a Google Calendar.
import type { Env, Line } from "./crm.ts";
import { bookCall, CrmError, crmLines, freeTimes, messages, reply, startChat } from "./crm.ts";
import type { Msg } from "./timer.ts";
import { canAgentRelay, toneFor } from "./brain.ts";
import { cleanHours, inWindow, setting, zoneFor, type Hours } from "./auto.ts";
import { addNote, setStage } from "./store.ts";
import { notify } from "./alerts.ts";
import { createDemo, demoPublicUrl } from "./demo.ts";
import { cleanThink, complete } from "./llm.ts";
import { today } from "./leads.ts";

export type Mode = "apagado" | "sombra" | "auto";
export type AgentStage = "conversando" | "demo_enviada" | "llamada_propuesta" | "agendada" | "traspaso" | "agente_ia" | "dormido" | "cerrado";
export type Action = "responder" | "enviar_demo" | "proponer_llamada" | "agendar" | "traspaso";
export type Decision = { action: Action; message: string; slot: number | null; price: boolean; reason: string };
export type State = {
  conversation_id: string; lead: string | null; stage: AgentStage; followups: number; price_asks: number;
  slots: string | null; handoff_reason: string | null; last_in_at: string | null; last_out_at: string | null;
  resumed_at?: string | null; created_at: string; updated_at: string;
};

export const SOMBRA_TARGET = 3;
export const DEFAULT_AGENT_CASES =
  "Dental Marbella (clínica dental en España): atiende consultas 24/7 y agenda valoraciones directo en calendario. Entre Divas (salón de uñas y belleza): filtra preguntas frecuentes y agenda citas en automático sin saturar recepción.";
export const MODE_LABEL: Record<Mode, string> = { apagado: "Apagado", sombra: "Sombra (tú apruebas)", auto: "Automático" };
const ACTIONS: Action[] = ["responder", "enviar_demo", "proponer_llamada", "agendar", "traspaso"];
/** Días de espera antes de cada seguimiento sin respuesta: día 1, día 3 y día 7. */
export const FOLLOWUP_GAP_DAYS = [1, 2, 4];
/** Horario en que el agente escribe, en la hora del negocio. */
export const AGENT_HOURS: Hours = { from: 8, to: 21, days: [0, 1, 2, 3, 4, 5, 6] };
/** Horario de seguimientos D1/D3/D7 en hora del negocio: lunes a sábado (Dom OFF). */
export const FOLLOWUP_HOURS: Hours = { from: 8, to: 21, days: [1, 2, 3, 4, 5, 6] };
/** Horario de llamadas de Daniel (hora de Bogotá): 10 a 18 h, todos los días. */
export const CALL_HOURS: Hours = { from: 10, to: 18, days: [0, 1, 2, 3, 4, 5, 6] };
export const CALL_BUFFER_MINUTES = 10;
export const CALL_MINUTES = 15;
const DANIEL_TZ = "America/Bogota";
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export async function callMinutes(env: Env): Promise<number> {
  const raw = await setting(env, "call_minutes");
  const n = raw?.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n >= 5 && n <= 120 ? n : CALL_MINUTES;
}

const now = (at = new Date()) => at.toISOString();
const ts = (s: string | null | undefined) => (s ? Date.parse(s) : NaN);

function parseSlots(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string" && !Number.isNaN(Date.parse(x))) : [];
  } catch {
    return [];
  }
}

export async function agentMode(env: Env): Promise<Mode> {
  const m = await setting(env, "agent_mode");
  return m === "sombra" || m === "auto" ? m : "apagado";
}

export async function agentCases(env: Env): Promise<string> {
  return (await setting(env, "agent_cases"))?.trim() || DEFAULT_AGENT_CASES;
}

// ── Reglas sin IA ───────────────────────────────────────────────────────────

const BOT_QUESTION = /\b(eres|sos|es usted|hablo con|estoy hablando con|me responde|me contesta)\b[^?\n]{0,30}\b(un |una )?(bot|robot|ia|i\.a\.|inteligencia artificial|m[aá]quina|autom[aá]tico|chatbot|persona real|humano)\b|^\s*¿?\s*(bot|robot|chatbot)\s*\??\s*$/i;
const WANTS_PERSON = /(hablar|comunicarme|hablo|contactar)\s+con\s+(una persona|un humano|alguien real|un asesor|daniel en persona)/i;
const HOSTILE = /(denunci|abogad|demanda(r|rte|rlos)?\b|acoso|estafa|fraude|polic[ií]a|profeco|te voy a reportar|los voy a reportar|reportarte)/i;
export const PRICE = /(precio|cu[aá]nto (cuesta|cobra|vale|sale|es)|costo|tarifa|inversi[oó]n|mensualidad|cotizaci[oó]n|presupuesto)/i;

/** Casos en que el agente se calla y te pasa el chat, sin preguntarle a la IA. */
export function hardRule(text: string, state: Pick<State, "stage" | "price_asks">): string | null {
  if (state.stage === "agendada") return "escribió después de agendar la llamada";
  if (BOT_QUESTION.test(text)) return "preguntó si habla con un bot";
  if (WANTS_PERSON.test(text)) return "pidió hablar con una persona";
  if (HOSTILE.test(text)) return "mensaje molesto o legal";
  if (PRICE.test(text) && state.price_asks >= 2) return "insiste en el precio";
  return null;
}

const norm = (s: string) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 80);

/**
 * ¿Escribió Daniel en el chat? Un mensaje nuestro (saliente) posterior a que el agente tomó el chat
 * que no es ninguno de los que envió el agente. Mientras el CRM no avise de los mensajes enviados,
 * esta es la forma de no pisarte.
 */
export function danielSpoke(history: Msg[], since: string, ours: string[]): boolean {
  const mine = new Set(ours.map(norm));
  const from = ts(since);
  return history.some((m) =>
    (m.kind ?? "message") === "message" && m.role !== "user" && m.sender_type !== "ai" &&
    ts(m.created_at) > from && !mine.has(norm(m.content)));
}

// ── Horarios para la llamada ────────────────────────────────────────────────

function localParts(iso: string, tz: string) {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "numeric", minute: "numeric", hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  return {
    day: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: WEEKDAY.indexOf(get("weekday")),
    hour,
    minute,
    mins: hour * 60 + minute,
  };
}

export function inCallHours(iso: string, mins: number, hours: Hours = CALL_HOURS): boolean {
  if (Number.isNaN(ts(iso))) return false;
  const p = localParts(iso, DANIEL_TZ);
  return hours.days.includes(p.weekday) && p.mins >= hours.from * 60 && p.mins + mins <= hours.to * 60;
}

export function conflictsBuffer(
  startIso: string, durationMins: number, busy: { start_at: string; duration_minutes?: number | null }[],
): boolean {
  const cStart = ts(startIso);
  if (Number.isNaN(cStart)) return true;
  const cEnd = cStart + durationMins * 60_000;
  const buf = CALL_BUFFER_MINUTES * 60_000;
  return busy.some((b) => {
    const bStart = ts(b.start_at);
    if (Number.isNaN(bStart)) return false;
    const bDur = Number.isFinite(Number(b.duration_minutes)) && Number(b.duration_minutes) > 0 ? Number(b.duration_minutes) : CALL_MINUTES;
    const bEnd = bStart + bDur * 60_000;
    return cStart < bEnd + buf && cEnd + buf > bStart;
  });
}

/** Elige hasta n horarios repartidos: el primero con al menos 90 min de margen y luego otras mitades del día. */
export function pickSlots(
  free: string[],
  at: Date,
  n = 3,
  opts?: { hours?: Hours; minutes?: number; busy?: { start_at: string; duration_minutes?: number | null }[] },
): string[] {
  const min = at.getTime() + 90 * 60_000;
  const mins = opts?.minutes ?? CALL_MINUTES;
  const picked: string[] = [];
  const used = new Set<string>();
  for (const s of [...free].sort((a, b) => ts(a) - ts(b))) {
    if (Number.isNaN(ts(s)) || ts(s) < min) continue;
    if (opts?.hours && !inCallHours(s, mins, opts.hours)) continue;
    if (opts?.busy?.length && conflictsBuffer(s, mins, opts.busy)) continue;
    const { day, hour } = localParts(s, DANIEL_TZ);
    const half = `${day}-${hour < 14 ? "am" : "pm"}`;
    if (used.has(half)) continue;
    used.add(half);
    picked.push(s);
    if (picked.length >= n) break;
  }
  return picked;
}

/** Cuadrícula de 30 min en el horario de llamadas de Daniel (Bogotá, UTC-5 sin horario de verano). */
export function gridTimes(at: Date, days: number, hours: Hours = CALL_HOURS): string[] {
  const out: string[] = [];
  const startDay = new Date(at.getTime() - 5 * 3600_000);
  for (let d = 0; d < days; d++) {
    const base = Date.UTC(startDay.getUTCFullYear(), startDay.getUTCMonth(), startDay.getUTCDate() + d);
    const weekday = new Date(base).getUTCDay();
    if (!hours.days.includes(weekday)) continue;
    for (let h = hours.from; h < hours.to; h += 0.5) out.push(new Date(base + (h + 5) * 3600_000).toISOString());
  }
  return out;
}

/** "jueves 26 de nov., 3:30 p. m." en la hora de quien lo lee. */
export function slotLabel(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("es-MX", { timeZone: tz, weekday: "long", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

export function zoneName(tz: string): string {
  return ({ "America/Mexico_City": "hora de México", "Europe/Madrid": "hora de España", "America/New_York": "hora del Este de EE. UU.", "America/Bogota": "hora de Colombia" } as Record<string, string>)[tz] ?? tz;
}

async function callHours(env: Env): Promise<Hours> {
  try { return cleanHours(JSON.parse((await setting(env, "agent_call_hours")) || "null")) ?? CALL_HOURS; } catch { return CALL_HOURS; }
}

async function busyAppointments(env: Env, fromIso: string, toIso: string) {
  const r = await env.DB.prepare(
    "SELECT start_at, duration_minutes FROM appointments WHERE status = 'confirmada' AND start_at >= ? AND start_at <= ?",
  ).bind(fromIso, toIso).all<{ start_at: string; duration_minutes: number }>().catch(() => ({ results: [] }));
  return r.results ?? [];
}

async function fetchFreeTimes(env: Env, from: string, to: string, mins: number): Promise<string[]> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await freeTimes(env, from, to, mins);
    } catch (e) {
      lastErr = e;
      console.error(`freeTimes attempt ${attempt + 1}`, e);
    }
  }
  throw lastErr;
}

/** Huecos libres reales para la llamada (sin fallback ciego): 1 reintento si falla el CRM. */
export async function callSlots(env: Env, at = new Date()): Promise<{ slots: string[]; source: "crm" | "empty" | "error"; error?: string }> {
  const mins = await callMinutes(env);
  const hours = await callHours(env);
  const from = today(at);
  const to = today(new Date(at.getTime() + 4 * 86400_000));
  let free: string[];
  try {
    free = await fetchFreeTimes(env, from, to, mins);
  } catch (e) {
    return { slots: [], source: "error", error: (e as Error)?.message ?? String(e) };
  }
  const busy = await busyAppointments(env, new Date(at.getTime() - 86400_000).toISOString(), new Date(at.getTime() + 6 * 86400_000).toISOString());
  const slots = pickSlots(free, at, 3, { hours, minutes: mins, busy });
  if (!slots.length) return { slots: [], source: "empty" };
  return { slots, source: "crm" };
}

export function formatBookingConfirmation(
  baseText: string, startIso: string, leadPhone: string, meetUrl: string | null,
): string {
  const tz = zoneFor(leadPhone);
  const localText = `${slotLabel(startIso, tz)} (${zoneName(tz)})`;
  const cotText = `${slotLabel(startIso, DANIEL_TZ)} (${zoneName(DANIEL_TZ)})`;
  const tzLine = tz === DANIEL_TZ
    ? `📅 Confirmada: ${cotText}`
    : `📅 Confirmada: ${localText} / ${cotText}`;
  const parts = [baseText.trim(), tzLine];
  if (meetUrl) parts.push(`🔗 Google Meet: ${meetUrl}`);
  return parts.filter(Boolean).join("\n");
}

// ── Decidir ─────────────────────────────────────────────────────────────────

export type Llm = (system: string, convo: { role: string; content: string }[]) => Promise<string>;

export const openRouter = (env: Env): Llm => (system, convo) => complete(env, [{ role: "system", content: system }, ...convo], 500);

const workersAiLlm = (env: Env): Llm => async (system, convo) => {
  const out: any = await env.AI.run((env.DEMO_FALLBACK_MODEL || env.CLASSIFY_MODEL) as any, {
    messages: [{ role: "system", content: `${system}\nCRÍTICO: responde ÚNICAMENTE con un objeto JSON válido, sin texto adicional.` }, ...convo],
    max_tokens: 500,
  });
  return cleanThink(typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? ""));
};

export type Context = {
  business: string; phone: string; stage: AgentStage; demoUrl: string | null; demoViewed: boolean;
  slots: string[]; followup: number | null; summary?: string; priceAsks: number; cases?: string; postDemo?: boolean;
  callMinutes?: number;
};

const STAGE_GOAL: Record<AgentStage, string> = {
  conversando: "Todavía no tiene la demo. Resuelve lo que pregunte y llévalo a aceptar ver su demo personalizada.",
  demo_enviada: "Ya tiene el link de su demo. Pregunta qué le pareció o anímalo a abrirla, y cuando muestre interés propón la llamada.",
  llamada_propuesta: "Ya le ofreciste horarios para la llamada. Ayúdalo a elegir uno; si elige, agenda.",
  agendada: "La llamada ya está agendada.",
  traspaso: "Daniel lleva este chat.",
  agente_ia: "Respondió un asistente virtual del negocio.",
  dormido: "No respondía; volvió a escribir. Retoma con calidez desde donde quedó.",
  cerrado: "Dijo que no le interesa.",
};

export function systemPrompt(c: Context): string {
  const tz = zoneFor(c.phone);
  const slots = c.slots.map((s, i) => `${i + 1}) ${slotLabel(s, tz)} (${zoneName(tz)})`).join("\n");
  return [
    "Eres Daniel, fundador de Hunter AI, y escribes tú mismo por WhatsApp a un negocio al que le escribiste primero.",
    "Vendes asistentes de IA para WhatsApp que responden en segundos 24/7, agendan citas directo en el calendario y hacen seguimiento a quien no responde, con un CRM detrás.",
    toneFor(c.phone),
    `Negocio: ${c.business}.`,
    `Meta de esta conversación: que acepte ver su demo personalizada y después agendar una llamada de ${c.callMinutes ?? CALL_MINUTES} minutos contigo.`,
    `Etapa: ${STAGE_GOAL[c.stage]}`,
    `Demo: ${c.demoUrl ? `ya se la enviaste (${c.demoViewed ? "ya la abrió" : "todavía no la abre"})` : "todavía no se la envías"}.`,
    c.followup !== null
      ? c.followup === 0
        ? (c.demoUrl
          ? "SEGUIMIENTO D1 (primer toque tras silencio): retoma la demo personalizada que ya le enviaste; pregunta con naturalidad si la pudo probar o qué le pareció."
          : "SEGUIMIENTO D1 (primer toque tras silencio): retoma la charla con amabilidad y pregúntale si quiere ver su demo personalizada.")
        : c.followup === 1
          ? "SEGUIMIENTO D3 (segundo toque): aporta un dato breve de un caso real parecido del sector (usa los datos reales disponibles) sin presionar ni reclamar."
          : "SEGUIMIENTO D7 (último toque): haz una despedida limpia, breve y cordial dejando la puerta abierta por si más adelante lo retoman."
      : "",
    c.postDemo
      ? "ACCIÓN +15 MIN POST-DEMO: acaba de abrir su demo hace unos minutos y no ha vuelto a WhatsApp. Escribe 1 frase corta y natural preguntando qué le pareció o si le gustaría ver una llamada rápida, sin presionar."
      : "",
    c.summary ? `Lo último que dijo el negocio: ${c.summary}` : "",
    c.cases ? `Datos verdaderos que puedes usar si vienen al caso: ${c.cases}` : "",
    "",
    "Reglas:",
    "- Responde a lo que realmente dijo. Corto: 1 a 3 frases, una sola pregunta o acción, máximo 1–2 emojis, sin listas ni markdown.",
    "- No repitas lo que ya dijiste en mensajes anteriores ni vuelvas a presentarte.",
    `- Nunca des precios por chat: di que depende de lo que necesite y que en la llamada de ${c.callMinutes ?? CALL_MINUTES} minutos le das números exactos.${c.priceAsks >= 1 ? " Ya preguntó el precio antes: propón la llamada con horarios." : ""}`,
    "- Nunca inventes clientes, nombres, cifras, integraciones ni garantías. Si no sabes algo con certeza, di que se lo confirmas en la llamada.",
    "- Si propones la llamada, ofrece 2 de los horarios disponibles, escritos tal cual.",
    "",
    "Acciones (elige UNA):",
    "- responder: contestar y avanzar hacia la meta.",
    `- enviar_demo: cuando acepta ver la demo o muestra interés claro${c.demoUrl ? " o pide que se la reenvíes" : ""}. Escribe una frase cálida y {DEMO} donde va el link.`,
    "- proponer_llamada: cuando ya tiene la demo y muestra interés, pregunta el precio o pide hablar. Ofrece 2 horarios.",
    "- agendar: SOLO si eligió claramente uno de los horarios disponibles. Pon su número en \"slot\" y confirma día y hora en el mensaje. Si pide otro horario que no está en la lista, usa proponer_llamada con los más cercanos y NO confirmes nada.",
    "- traspaso: si se molesta, pide algo que no puedes resolver o el tema se sale de la venta. Deja \"message\" vacío.",
    "",
    slots ? `Horarios disponibles para la llamada:\n${slots}` : "No hay horarios disponibles ahora: si quiere llamada, dile que le confirmas el horario en un rato y usa traspaso.",
    "",
    'Responde SOLO con JSON: {"action":"responder|enviar_demo|proponer_llamada|agendar|traspaso","message":"texto listo para enviar","slot":null,"price":false,"reason":"por qué, en pocas palabras"}',
    '"price": true si en su último mensaje pregunta por precio o costo.',
  ].filter((l) => l !== "").join("\n");
}

/** Lee la respuesta JSON de la IA; cualquier cosa rara se vuelve un traspaso (mejor callar que decir algo malo). */
/** Cuando la IA confirma un horario sin decir su número: lo busca por día y hora en el texto (solo si es uno). */
export function matchSlot(message: string, slots: string[], tz: string): number | null {
  const hits = slots.map((s, i) => {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h12" }).formatToParts(new Date(s));
    const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
    const time = new RegExp(`\\b${g("hour")}(:${g("minute")})?\\s*(a\\.?\\s?m|p\\.?\\s?m|h\\b)`, "i");
    return new RegExp(`\\b${g("day")}\\b`).test(message) && time.test(message) ? i + 1 : 0;
  }).filter(Boolean);
  return hits.length === 1 ? hits[0] : null;
}

export function parseDecision(raw: string, slotCount: number, guess?: (message: string) => number | null): Decision {
  try {
    const base = cleanThink(raw);
    const fenced = [...base.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)]
      .map((m) => m[1].trim())
      .find((s) => s.includes("{") && s.includes("}"));
    const cleaned = (fenced ?? base.replace(/```(?:json)?/gi, "").replace(/```/g, "")).trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("sin json");
    const json = JSON.parse(cleaned.slice(start, end + 1));
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("json inválido");
    const action: Action = ACTIONS.includes(json.action) ? json.action : "traspaso";
    const message = String(json.message ?? "").trim();
    const n = typeof json.slot === "boolean" ? NaN : Number(json.slot);
    let slot = Number.isInteger(n) && n >= 1 && n <= slotCount ? n : null;
    if (json.action === "agendar" && slot === null && guess) slot = guess(message);
    const d: Decision = { action, message, slot, price: Boolean(json.price), reason: String(json.reason ?? "").slice(0, 200) };
    // Quiso agendar pero no dijo cuál horario: no se confirma nada sin cita; lo revisas tú.
    if (d.action === "agendar" && d.slot === null) return { ...d, action: "traspaso", reason: "quiso agendar un horario que no está en la lista" };
    if (d.action !== "traspaso" && !d.message) return { ...d, action: "traspaso", reason: "la IA no escribió mensaje" };
    return d;
  } catch {
    return { action: "traspaso", message: "", slot: null, price: false, reason: "la IA respondió algo ilegible" };
  }
}

export async function decide(llm: Llm, c: Context, history: Msg[], autoTimes: string[] = []): Promise<Decision> {
  const convo = history
    .filter((m) => (m.kind ?? "message") === "message")
    .slice(-16)
    .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: autoTimes.includes(m.created_at) ? `[AUTOMÁTICO] ${m.content}` : String(m.content ?? "") }));
  if (c.followup !== null) convo.push({ role: "user", content: "[Sin respuesta. Escribe el seguimiento.]" });
  else if (c.postDemo) convo.push({ role: "user", content: "[El contacto abrió su demo hace ~15 min y no volvió a WhatsApp. Escribe el toque post-demo.]" });
  return parseDecision(await llm(systemPrompt(c), convo), c.slots.length, (m) => matchSlot(m, c.slots, zoneFor(c.phone)));
}

/** Pone el link de la demo en el mensaje. */
export function withDemo(message: string, url: string): string {
  if (message.replaceAll("{DEMO}", "").trim().length < 12) return `¡Listo! Aquí tienes tu demo personalizada 👇\n${url}`;
  return message.includes("{DEMO}") ? message.replaceAll("{DEMO}", url) : `${message}\n${url}`;
}

// ── Estado ──────────────────────────────────────────────────────────────────

export async function getState(env: Env, conversationId: string): Promise<State | null> {
  return env.DB.prepare("SELECT * FROM agent_state WHERE conversation_id = ?").bind(conversationId).first<State>();
}

async function ensureState(env: Env, conversationId: string, lead: string, at = new Date()): Promise<State> {
  const stamp = now(at);
  await env.DB.prepare("INSERT OR IGNORE INTO agent_state (conversation_id, lead, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .bind(conversationId, lead, stamp, stamp).run();
  return (await getState(env, conversationId))!;
}

async function patch(env: Env, conversationId: string, fields: Partial<State>, at = new Date()): Promise<void> {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE agent_state SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE conversation_id = ?`)
    .bind(...keys.map((k) => (fields as any)[k]), now(at), conversationId).run();
}

async function ourTexts(env: Env, conversationId: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT content FROM agent_sent WHERE conversation_id = ?").bind(conversationId).all<{ content: string }>();
  return (r.results ?? []).map((x) => x.content);
}

/** El agente se calla en este chat y te avisa (con lo que sugeriría responder, si lo hay). */
export async function handoff(env: Env, conversationId: string, lead: string, reason: string, suggestion = "", at = new Date()): Promise<void> {
  await patch(env, conversationId, { stage: "traspaso", handoff_reason: reason }, at);
  await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE conversation_id = ? AND status IN ('pendiente', 'programado')").bind(conversationId).run();
  if (suggestion) {
    await env.DB.prepare("INSERT INTO drafts (id, conversation_id, branch, text, created_at) VALUES (?, ?, 'agente:traspaso', ?, ?)")
      .bind(crypto.randomUUID(), conversationId, suggestion, now(at)).run();
  }
  await addNote(env, lead, `🙋 El agente te pasó el chat: ${reason}`);
  await notify(env, lead, "traspaso", `el agente te pasó el chat (${reason})${suggestion ? `. Sugiere: “${suggestion.slice(0, 160)}”` : ""}`);
}

/** Maneja una respuesta de un agente IA del negocio: deja máximo 1 recado si lo admite y bloquea bucles futuros. */
export async function handleAiAgentReply(
  env: Env,
  opts: { conversationId: string; lead: string; content: string; at?: Date },
): Promise<"skipped" | "relayed" | "drafted" | "muted"> {
  const stamp = now(opts.at);
  const existingState = await env.DB.prepare("SELECT stage FROM agent_state WHERE conversation_id = ?")
    .bind(opts.conversationId).first<{ stage: string }>();
  if (existingState?.stage === "agente_ia") return "skipped";

  await env.DB.prepare(
    `INSERT INTO agent_state (conversation_id, lead, stage, handoff_reason, last_in_at, created_at, updated_at)
     VALUES (?1, ?2, 'agente_ia', 'respondió agente IA del negocio', ?3, ?3, ?3)
     ON CONFLICT(conversation_id) DO UPDATE SET stage = 'agente_ia', handoff_reason = 'respondió agente IA del negocio', last_in_at = ?3, updated_at = ?3`,
  ).bind(opts.conversationId, opts.lead, stamp).run().catch(() => {});

  if (!canAgentRelay(opts.content)) {
    await addNote(env, opts.lead, "🤖 Respondió un agente IA del negocio (no admite recados comerciales; sin respuesta automática)");
    await notify(env, opts.lead, "traspaso", `🤖 Agente IA detectado (sin recado): “${opts.content.slice(0, 120)}”`);
    return "muted";
  }

  const mode = await agentMode(env);
  const demo = await createDemo(env, opts.lead).catch(() => null);
  const demoUrl = demo?.url ?? "";
  const danielWa = (await setting(env, "daniel_wa"))?.replace(/\D/g, "") || "";
  const relayText =
    `Hola, soy Daniel García de Hunter AI. Te dejo el recado para dirección/gerencia: les preparé una demo personalizada de cómo optimizar su atención y agendamiento por WhatsApp` +
    `${demoUrl ? ` aquí: ${demoUrl}` : ""}${danielWa ? ` — si desean verlo en 15 min, me escriben directo al wa.me/${danielWa}` : ""}. ¡Gracias!`;

  if (mode === "auto") {
    await reply(env, opts.conversationId, relayText, `agente-ia-${opts.conversationId}`);
    await env.DB.prepare("INSERT INTO agent_sent (conversation_id, content, created_at) VALUES (?, ?, ?)").bind(opts.conversationId, relayText, stamp).run();
    await env.DB.prepare("UPDATE agent_state SET last_out_at = ?, updated_at = ? WHERE conversation_id = ?").bind(stamp, stamp, opts.conversationId).run().catch(() => {});
    await addNote(env, opts.lead, "🤖 Respondió un agente IA del negocio — se dejó 1 recado para dirección (sin bucle)");
    await notify(env, opts.lead, "traspaso", `🤖 Agente IA detectado (recado enviado): “${opts.content.slice(0, 120)}”`);
    return "relayed";
  }

  await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE conversation_id = ? AND status IN ('pendiente', 'programado')").bind(opts.conversationId).run();
  await env.DB.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at) VALUES (?, ?, 'agente:responder', ?, 'pendiente', ?)")
    .bind(crypto.randomUUID(), opts.conversationId, relayText, stamp).run();
  await addNote(env, opts.lead, "🤖 Respondió un agente IA del negocio — recado listo en panel para aprobar");
  await notify(env, opts.lead, "agente", `🤖 Agente IA detectado. Borrador de recado: “${relayText.slice(0, 160)}”`);
  return "drafted";
}

/** Devuelve un chat de traspaso al Agente Cerrador y fija `resumed_at` para no re-disparar por mensajes viejos de Daniel. */
export async function returnToAgent(env: Env, leadOrConvId: string, at = new Date()): Promise<State | null> {
  let st = await env.DB.prepare("SELECT * FROM agent_state WHERE conversation_id = ? OR lead = ? LIMIT 1").bind(leadOrConvId, leadOrConvId).first<State>();
  if (!st) {
    const l = await env.DB.prepare("SELECT conversation_id FROM leads WHERE phone = ?").bind(leadOrConvId).first<{ conversation_id: string | null }>();
    if (l?.conversation_id) st = await getState(env, l.conversation_id);
  }
  if (!st) return null;
  await patch(env, st.conversation_id, { stage: "conversando", handoff_reason: null, slots: null, resumed_at: now(at) }, at);
  await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE conversation_id = ? AND status IN ('pendiente', 'programado')").bind(st.conversation_id).run();
  if (st.lead) await addNote(env, st.lead, "🤖 Chat devuelto al Agente Cerrador");
  return getState(env, st.conversation_id);
}

// ── Turno del agente ────────────────────────────────────────────────────────

export type Turn = {
  conversationId: string; lead: string; history: Msg[]; text: string; summary?: string; autoTimes?: string[];
  mode: Mode; llm?: Llm; followup?: number | null; at?: Date; postDemo?: boolean;
};

async function leadInfo(env: Env, lead: string) {
  const l = await env.DB.prepare("SELECT name, phone FROM leads WHERE phone = ?").bind(lead).first<{ name: string; phone: string }>();
  const d = await env.DB.prepare("SELECT slug, views FROM demos WHERE lead = ?").bind(lead).first<{ slug: string; views: number }>();
  return { business: l?.name ?? "el negocio", demoUrl: d ? demoPublicUrl(env, d.slug) : null, demoViewed: Boolean(d?.views) };
}

/**
 * Responde un mensaje de una persona (o escribe un seguimiento). En modo sombra deja un borrador
 * para que lo apruebes; en automático lo programa con una pausa humana de 1 a 4 minutos.
 */
export async function agentTurn(env: Env, t: Turn): Promise<Decision | null> {
  const at = t.at ?? new Date();
  const state = await ensureState(env, t.conversationId, t.lead, at);
  if (state.stage === "traspaso" || state.stage === "cerrado" || state.stage === "agente_ia") return null;
  const isFollowup = t.followup !== undefined && t.followup !== null;
  if (!isFollowup && !t.postDemo) {
    await patch(env, t.conversationId, { last_in_at: now(at), followups: 0, ...(state.stage === "dormido" ? { stage: "conversando" as AgentStage, slots: null } : {}) }, at);
  }
  if (danielSpoke(t.history, state.resumed_at || state.created_at, await ourTexts(env, t.conversationId))) {
    await handoff(env, t.conversationId, t.lead, "tú escribiste en el chat", "", at);
    return null;
  }
  if (!isFollowup && !t.postDemo) {
    const rule = hardRule(t.text, state);
    if (rule) {
      await handoff(env, t.conversationId, t.lead, rule, "", at);
      return null;
    }
  }
  const info = await leadInfo(env, t.lead);
  const savedSlots = state.stage === "llamada_propuesta" ? parseSlots(state.slots) : [];
  const activeSaved = savedSlots.filter((s) => ts(s) > at.getTime());
  const cal = activeSaved.length > 0 ? { slots: activeSaved, source: "crm" as const, error: undefined } : await callSlots(env, at);
  const slots = cal.slots;
  const mins = await callMinutes(env);
  const cases = await agentCases(env);
  const ctx: Context = {
    business: info.business, phone: t.lead, stage: state.stage === "dormido" ? "conversando" : state.stage, demoUrl: info.demoUrl,
    demoViewed: info.demoViewed, slots, followup: isFollowup ? t.followup! : null, summary: t.summary, priceAsks: state.price_asks, cases,
    postDemo: t.postDemo, callMinutes: mins,
  };
  let d = await decide(t.llm ?? openRouter(env), ctx, t.history, t.autoTimes);
  if (!t.llm && d.action === "traspaso" && d.reason === "la IA respondió algo ilegible") {
    d = await decide(workersAiLlm(env), ctx, t.history, t.autoTimes).catch(() => d);
  }
  if (d.price) await patch(env, t.conversationId, { price_asks: state.price_asks + 1 }, at);
  if (cal.source !== "crm" && (d.action === "proponer_llamada" || d.action === "agendar" || d.action === "traspaso")) {
    const detail = cal.error ? cal.error.slice(0, 120) : "sin horarios disponibles en el calendario";
    await handoff(env, t.conversationId, t.lead, `cal_error: ${detail}`, "", at);
    return null;
  }
  if (d.action === "traspaso") {
    await handoff(env, t.conversationId, t.lead, d.reason || "la IA prefirió no responder", d.message, at);
    return d;
  }
  let text = d.message;
  const payload: Record<string, unknown> = { reason: d.reason };
  if (d.action === "enviar_demo") {
    const demo = await createDemo(env, t.lead);
    text = withDemo(text, demo.url);
  }
  if (d.action === "proponer_llamada") payload.slots = slots;
  if (d.action === "agendar") {
    const chosen = slots[d.slot! - 1];
    if (!chosen || Number.isNaN(Date.parse(chosen)) || (activeSaved.length > 0 && !activeSaved.includes(chosen))) {
      await handoff(env, t.conversationId, t.lead, "horario fuera de slots guardados", "", at);
      return null;
    }
    payload.start = chosen;
    if (activeSaved.length === 0) payload.slots = slots;
  }
  await queue(env, t.conversationId, t.lead, d.action, text, payload, t.mode, at);
  return { ...d, message: text };
}

async function queue(env: Env, conversationId: string, lead: string, action: Action, text: string, payload: Record<string, unknown>, mode: Mode, at = new Date()) {
  await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE conversation_id = ? AND status IN ('pendiente', 'programado')").bind(conversationId).run();
  const auto = mode === "auto";
  const delay = (60 + Math.floor(Math.random() * 180)) * 1000;
  await env.DB.prepare("INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload, send_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), conversationId, `agente:${action}`, text, auto ? "programado" : "pendiente", now(at), action, JSON.stringify(payload), new Date(at.getTime() + delay).toISOString()).run();
  if (!auto) await notify(env, lead, "agente", `el agente propone (${action.replace("_", " ")}): “${text.slice(0, 200)}”. Apruébalo en el panel`);
}

function selectAlternatives(
  free: string[], takenIso: string, at: Date, mins: number, hours: Hours, busy: { start_at: string; duration_minutes?: number | null }[],
): string[] {
  const takenMs = ts(takenIso);
  const candidates = [...free]
    .filter((s) => ts(s) !== takenMs && ts(s) > at.getTime() && inCallHours(s, mins, hours) && !conflictsBuffer(s, mins, busy))
    .sort((a, b) => ts(a) - ts(b));
  const spread = pickSlots(candidates, at, 2, { hours, minutes: mins, busy });
  const out = [...spread];
  for (const s of candidates) {
    if (out.length >= 2) break;
    if (!out.some((x) => ts(x) === ts(s))) out.push(s);
  }
  return out;
}

async function offerAlternatives(
  env: Env, row: any, lead: string, free: string[], takenIso: string, mins: number, hours: Hours,
  busy: { start_at: string; duration_minutes?: number | null }[], at: Date,
): Promise<false> {
  const alts = selectAlternatives(free, takenIso, at, mins, hours, busy);
  if (alts.length === 0) {
    await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
    await handoff(env, row.conversation_id, lead, "cal_error: sin alternativas disponibles tras conflicto", "", at);
    return false;
  }
  const tz = zoneFor(lead);
  const optsText = alts.map((s) => slotLabel(s, tz)).join(" o ");
  const altMsg = `Ese horario se acaba de ocupar, ¿te funciona ${optsText} (${zoneName(tz)})?`;
  try {
    await reply(env, row.conversation_id, altMsg, `${row.id}-alts`);
  } catch (e) {
    await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
    await handoff(env, row.conversation_id, lead, `cal_error: no pude enviar alternativas (${(e as Error).message.slice(0, 120)})`, "", at);
    return false;
  }
  const stamp = now(at);
  await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
  await env.DB.prepare("INSERT INTO agent_sent (conversation_id, content, created_at) VALUES (?, ?, ?)").bind(row.conversation_id, altMsg, stamp).run();
  await patch(env, row.conversation_id, { stage: "llamada_propuesta", slots: JSON.stringify(alts), last_out_at: stamp }, at);
  await addNote(env, lead, `🔄 Horario ocupado; el agente propuso alternativas: ${alts.map((s) => slotLabel(s, DANIEL_TZ)).join(" · ")}`);
  return false;
}

/**
 * Envía un borrador del agente (aprobado por ti o programado) y aplica su acción. La cita se crea
 * ANTES de confirmar por chat: si el CRM no puede agendar, no se promete nada y te pasa el chat.
 */
export async function sendDraft(env: Env, row: any, text: string, at = new Date()): Promise<boolean> {
  const payload = JSON.parse(row.payload || "{}");
  const state = await getState(env, row.conversation_id);
  const lead = state?.lead ?? (await env.DB.prepare("SELECT phone FROM leads WHERE conversation_id = ?").bind(row.conversation_id).first<{ phone: string }>())?.phone ?? "";
  let finalText = text;
  if (row.action === "agendar") {
    const validIso = typeof payload.start === "string" && !Number.isNaN(Date.parse(payload.start));
    const refTime = ts(row.created_at);
    const cutoff = Number.isNaN(refTime) ? at.getTime() : refTime;
    const activeSaved = state?.stage === "llamada_propuesta"
      ? parseSlots(state.slots).filter((s) => ts(s) > cutoff)
      : [];
    const payloadSlots = Array.isArray(payload.slots) && payload.slots.length > 0
      ? parseSlots(JSON.stringify(payload.slots))
      : [];
    const allowed = activeSaved.length > 0 ? activeSaved : payloadSlots;
    if (!validIso || (allowed.length > 0 && !allowed.includes(payload.start))) {
      await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
      await handoff(env, row.conversation_id, lead, "horario fuera de slots guardados", text, at);
      return false;
    }
    const startNorm = new Date(payload.start).toISOString();
    const existing = await env.DB.prepare(
      "SELECT id, meet_url FROM appointments WHERE conversation_id = ? AND start_at = ? AND status = 'confirmada' LIMIT 1",
    ).bind(row.conversation_id, startNorm).first<{ id: string; meet_url: string | null }>();
    let booked: { id: string; meetUrl: string | null };
    if (existing) {
      booked = { id: existing.id, meetUrl: existing.meet_url ?? null };
    } else {
      const mins = await callMinutes(env);
      const hours = await callHours(env);
      const startMs = ts(payload.start);
      const from = today(at);
      const endRef = new Date(Math.max(startMs, at.getTime()) + 4 * 86400_000);
      const to = today(endRef);
      let free: string[];
      try {
        free = await fetchFreeTimes(env, from, to, mins);
      } catch (e) {
        await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
        await handoff(env, row.conversation_id, lead, `cal_error: ${(e as Error).message.slice(0, 120)}`, "", at);
        return false;
      }
      const busy = await busyAppointments(
        env,
        new Date(Math.min(at.getTime(), startMs) - 86400_000).toISOString(),
        new Date(endRef.getTime() + 86400_000).toISOString(),
      );
      const stillAvailable =
        startMs > at.getTime() &&
        free.some((s) => ts(s) === startMs) &&
        inCallHours(payload.start, mins, hours) &&
        !conflictsBuffer(payload.start, mins, busy);
      if (!stillAvailable) {
        return await offerAlternatives(env, row, lead, free, payload.start, mins, hours, busy, at);
      }
      const info = await leadInfo(env, lead);
      try {
        booked = await bookCall(env, {
          title: `Llamada Hunter AI · ${info.business}`, start: payload.start, minutes: mins, conversationId: row.conversation_id,
          notes: `Agendada por el agente. Demo: ${info.demoUrl ?? "sin demo"}. Tel: +${lead}`,
        });
      } catch (e) {
        if (e instanceof CrmError && e.status === 409) {
          let fresh: string[];
          try {
            fresh = await fetchFreeTimes(env, from, to, mins);
          } catch (re) {
            await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
            await handoff(env, row.conversation_id, lead, `cal_error: ${(re as Error).message.slice(0, 120)}`, "", at);
            return false;
          }
          return await offerAlternatives(env, row, lead, fresh, payload.start, mins, hours, busy, at);
        }
        await env.DB.prepare("UPDATE drafts SET status = 'fallido' WHERE id = ?").bind(row.id).run();
        await handoff(env, row.conversation_id, lead, `cal_error: no pude agendar en el calendario (${(e as Error).message.slice(0, 120)})`, text, at);
        return false;
      }
      const leadRow = await env.DB.prepare("SELECT line FROM leads WHERE phone = ?").bind(lead).first<{ line: string | null }>();
      await env.DB.prepare(
        `INSERT OR REPLACE INTO appointments (id, conversation_id, lead, start_at, duration_minutes, meet_url, line, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmada', ?)`,
      ).bind(
        booked.id || crypto.randomUUID(), row.conversation_id, lead, startNorm, mins, booked.meetUrl,
        leadRow?.line ?? null, now(at),
      ).run();
    }
    finalText = formatBookingConfirmation(text, payload.start, lead, booked.meetUrl);
  }
  await reply(env, row.conversation_id, finalText, row.id);
  const stamp = now(at);
  await env.DB.prepare("UPDATE drafts SET status = 'enviado', text = ?, sent_at = ? WHERE id = ?").bind(finalText, stamp, row.id).run();
  await env.DB.prepare("INSERT INTO agent_sent (conversation_id, content, created_at) VALUES (?, ?, ?)").bind(row.conversation_id, finalText, stamp).run();
  const next: Partial<State> = { last_out_at: stamp };
  if (row.action === "enviar_demo") { next.stage = "demo_enviada"; await setStage(env, lead, "demo", "el agente envió la demo"); }
  if (row.action === "proponer_llamada") { next.stage = "llamada_propuesta"; next.slots = JSON.stringify(payload.slots ?? []); }
  if (row.action === "agendar") {
    next.stage = "agendada";
    next.slots = null;
    await setStage(env, lead, "llamada", "agendó llamada con el agente");
    await notify(env, lead, "cita", `agendó la llamada contigo: ${slotLabel(payload.start, DANIEL_TZ)} (hora de Colombia)`);
  }
  if (payload.followup) next.followups = Number(payload.followup);
  await patch(env, row.conversation_id, next, at);
  if ((await agentMode(env)) === "sombra") {
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES ('agent_sombra_ok', '1')
       ON CONFLICT(key) DO UPDATE SET value = CAST((CAST(COALESCE(NULLIF(value, ''), '0') AS INTEGER) + 1) AS TEXT)`,
    ).run();
  }
  const noteText = finalText.includes("http") ? finalText.slice(0, 280) : finalText.slice(0, 140);
  await addNote(env, lead, `🧠 El agente respondió: “${noteText}”`);
  return true;
}

/** Gatillo único +15 min post-demo si el lead vio su demo y no volvió a WhatsApp. */
async function runPostDemoTrigger(env: Env, mode: Mode, at: Date): Promise<number> {
  const candidates = await env.DB.prepare(
    `SELECT d.slug, d.lead, d.last_view_at, s.conversation_id, s.stage, s.price_asks, s.last_in_at, s.last_out_at, s.created_at, s.resumed_at
     FROM demos d
     JOIN agent_state s ON s.lead = d.lead
     WHERE d.views > 0
       AND d.last_view_at IS NOT NULL
       AND d.post_demo_sent_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM demos d2 WHERE d2.lead = d.lead AND d2.post_demo_sent_at IS NOT NULL)
       AND s.stage IN ('conversando', 'demo_enviada')
       AND NOT EXISTS (SELECT 1 FROM drafts dr WHERE dr.conversation_id = s.conversation_id AND dr.status IN ('pendiente', 'programado'))
       AND (s.last_in_at IS NULL OR datetime(s.last_in_at) <= datetime(d.last_view_at))
       AND (s.last_out_at IS NULL OR datetime(s.last_out_at) <= datetime(d.last_view_at))
     ORDER BY d.last_view_at LIMIT 10`,
  ).all<any>();
  let sent = 0;
  for (const row of candidates.results ?? []) {
    try {
      if (at.getTime() - ts(row.last_view_at) < 15 * 60_000) continue;
      if (row.last_in_at && ts(row.last_in_at) > ts(row.last_view_at)) continue;
      if (row.last_out_at && ts(row.last_out_at) > ts(row.last_view_at)) continue;
      if (!inWindow(row.lead, at, AGENT_HOURS)) continue;
      const history = await messages(env, row.conversation_id);
      if (history.some((m) => m.role === "user" && ts(m.created_at) > ts(row.last_view_at))) continue;
      if (danielSpoke(history, row.resumed_at || row.created_at, await ourTexts(env, row.conversation_id))) {
        await handoff(env, row.conversation_id, row.lead, "tú escribiste en el chat", "", at);
        continue;
      }
      const info = await leadInfo(env, row.lead);
      const cal = await callSlots(env, at);
      const slots = cal.slots;
      const mins = await callMinutes(env);
      const cases = await agentCases(env);
      const dec = await decide(openRouter(env), {
        business: info.business, phone: row.lead, stage: row.stage, demoUrl: info.demoUrl,
        demoViewed: true, slots, followup: null, priceAsks: row.price_asks ?? 0, cases, postDemo: true, callMinutes: mins,
      }, history);
      const action: Action = dec.action === "enviar_demo" ? "responder" : dec.action;
      if (cal.source !== "crm" && (action === "proponer_llamada" || action === "agendar" || action === "traspaso")) {
        const detail = cal.error ? cal.error.slice(0, 120) : "sin horarios disponibles en el calendario";
        await handoff(env, row.conversation_id, row.lead, `cal_error: ${detail}`, "", at);
        continue;
      }
      if (action === "traspaso" || !dec.message.trim()) continue;
      const stamp = now(at);
      const claim = await env.DB.prepare("UPDATE demos SET post_demo_sent_at = ? WHERE slug = ? AND post_demo_sent_at IS NULL")
        .bind(stamp, row.slug).run();
      if (!claim.meta.changes) continue;
      const payloadObj: Record<string, unknown> = { reason: dec.reason || "post_demo_15m", post_demo: true };
      if (action === "proponer_llamada") payloadObj.slots = slots;
      if (action === "agendar") {
        const chosen = slots[dec.slot! - 1];
        if (!chosen || Number.isNaN(Date.parse(chosen))) {
          await env.DB.prepare("UPDATE demos SET post_demo_sent_at = NULL WHERE slug = ?").bind(row.slug).run();
          continue;
        }
        payloadObj.start = chosen;
        payloadObj.slots = slots;
      }
      const draftId = crypto.randomUUID();
      const payload = JSON.stringify(payloadObj);
      const status = mode === "auto" ? "programado" : "pendiente";
      await env.DB.prepare(
        "INSERT INTO drafts (id, conversation_id, branch, text, status, created_at, action, payload, send_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(draftId, row.conversation_id, `agente:${action}`, dec.message, status, stamp, action, payload, stamp).run();
      if (mode === "sombra") {
        await notify(env, row.lead, "agente", `el agente propone (post-demo +15m): “${dec.message.slice(0, 200)}”. Apruébalo en el panel`);
        continue;
      }
      try {
        const draftRow = { id: draftId, conversation_id: row.conversation_id, action, payload, text: dec.message, created_at: stamp };
        if (await sendDraft(env, draftRow, dec.message, at)) sent++;
      } catch (e) {
        const bookedRow = action === "agendar" && typeof payloadObj.start === "string"
          ? await env.DB.prepare(
            "SELECT 1 FROM appointments WHERE conversation_id = ? AND start_at = ? AND status = 'confirmada' LIMIT 1",
          ).bind(row.conversation_id, new Date(payloadObj.start).toISOString()).first()
          : null;
        if (!bookedRow) {
          await env.DB.prepare("UPDATE demos SET post_demo_sent_at = NULL WHERE slug = ?").bind(row.slug).run();
          await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE id = ?").bind(draftId).run();
        }
        console.error("postDemo", e);
      }
    } catch (e) {
      console.error("postDemoCandidate", row.lead, e);
    }
  }
  return sent;
}

async function sendCallReminders(env: Env, at: Date): Promise<number> {
  const fromIso = at.toISOString();
  const toIso = new Date(at.getTime() + 125 * 60_000).toISOString();
  const rows = await env.DB.prepare(
    `SELECT a.id, a.conversation_id, a.lead, a.start_at, a.duration_minutes, a.meet_url, a.line,
            l.line AS current_line, l.contact_id
     FROM appointments a
     LEFT JOIN leads l ON l.phone = a.lead
     WHERE a.status = 'confirmada'
       AND a.reminder_sent_at IS NULL
       AND datetime(a.start_at) >= datetime(?)
       AND datetime(a.start_at) <= datetime(?)
     ORDER BY a.start_at LIMIT 10`,
  ).bind(fromIso, toIso).all<any>().catch(() => ({ results: [] }));
  let sent = 0;
  let linesCache: Line[] | null = null;
  for (const row of rows.results ?? []) {
    const diffMs = ts(row.start_at) - at.getTime();
    if (!(diffMs > 0 && diffMs <= 125 * 60_000)) continue;
    const dnc = await env.DB.prepare(
      "SELECT 1 FROM do_not_contact WHERE key = ? OR (? IS NOT NULL AND key = ?)",
    ).bind(row.lead, row.contact_id ?? null, row.contact_id ?? null).first();
    if (dnc) continue;
    const reqLine = String(row.current_line || row.line || "").replace(/\D/g, "");
    let matchedLine: Line | undefined;
    if (reqLine) {
      if (!linesCache) {
        try {
          linesCache = await crmLines(env);
        } catch (e) {
          console.error("reminder crmLines", e);
          break;
        }
      }
      matchedLine = linesCache.find((l) => l.connected && l.number === reqLine);
      if (!matchedLine) continue;
    }
    const stamp = now(at);
    const claim = await env.DB.prepare(
      "UPDATE appointments SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL",
    ).bind(stamp, row.id).run();
    if (!claim.meta.changes) continue;
    const tz = zoneFor(row.lead);
    const localPart = `${slotLabel(row.start_at, tz)} (${zoneName(tz)})`;
    const cotPart = tz === DANIEL_TZ ? "" : ` / ${slotLabel(row.start_at, DANIEL_TZ)} (${zoneName(DANIEL_TZ)})`;
    const meetPart = row.meet_url ? `\n🔗 Google Meet: ${row.meet_url}` : "";
    const msgText = `¡Hola! Te recuerdo nuestra llamada de hoy en ~2 horas: ${localPart}${cotPart}.${meetPart}\n¿Todo listo por tu lado?`;
    try {
      if (row.conversation_id) {
        await reply(env, row.conversation_id, msgText, `reminder-${row.id}`);
      } else if (matchedLine) {
        await startChat(env, matchedLine.id, row.lead, msgText, `reminder-${row.id}`);
      } else {
        throw new Error("sin conversation_id ni línea");
      }
    } catch (e) {
      await env.DB.prepare("UPDATE appointments SET reminder_sent_at = NULL WHERE id = ?").bind(row.id).run();
      console.error("reminder send", row.id, e);
      continue;
    }
    if (row.conversation_id) {
      await env.DB.prepare("INSERT INTO agent_sent (conversation_id, content, created_at) VALUES (?, ?, ?)")
        .bind(row.conversation_id, msgText, stamp).run();
    }
    await addNote(env, row.lead, `⏰ Recordatorio -2h enviado: ${slotLabel(row.start_at, DANIEL_TZ)}`);
    sent++;
  }
  return sent;
}

/**
 * Cada 3 minutos: envía lo programado que ya toca (en automático), recordatorios -2h y escribe los seguimientos
 * del día 1, 3 y 7 a quien dejó de responder.
 */
export async function agentCron(env: Env, at = new Date()): Promise<string> {
  const mode = await agentMode(env);
  if (mode === "apagado") {
    await env.DB.prepare("UPDATE drafts SET status = 'pendiente' WHERE status = 'programado'").run();
    return "apagado";
  }
  if (mode === "sombra") await env.DB.prepare("UPDATE drafts SET status = 'pendiente' WHERE status = 'programado'").run();
  let sent = 0;
  let follow = 0;
  const due = await env.DB.prepare("SELECT * FROM drafts WHERE status = 'programado' AND send_at <= ? ORDER BY send_at LIMIT 3").bind(at.toISOString()).all<any>();
  for (const row of due.results ?? []) {
    const st = await getState(env, row.conversation_id);
    const lead = st?.lead ?? "";
    if (!inWindow(lead, at, AGENT_HOURS)) continue;
    const history = await messages(env, row.conversation_id);
    // Llegó algo nuevo del negocio después de redactar: ese turno ya dejó su propio borrador.
    if (history.some((m) => m.role === "user" && ts(m.created_at) > ts(row.created_at))) {
      await env.DB.prepare("UPDATE drafts SET status = 'descartado' WHERE id = ?").bind(row.id).run();
      continue;
    }
    if (st && danielSpoke(history, st.resumed_at || st.created_at, await ourTexts(env, row.conversation_id))) {
      await handoff(env, row.conversation_id, lead, "tú escribiste en el chat", "", at);
      continue;
    }
    if (await sendDraft(env, row, row.text, at)) sent++;
  }
  sent += await runPostDemoTrigger(env, mode, at);
  sent += await sendCallReminders(env, at);
  // Seguimientos: hablamos nosotros de último y pasó el plazo (L-S, Dom OFF).
  const quiet = await env.DB.prepare(
    `SELECT s.* FROM agent_state s WHERE s.stage IN ('conversando', 'demo_enviada', 'llamada_propuesta') AND s.last_out_at IS NOT NULL
       AND (s.last_in_at IS NULL OR s.last_out_at > s.last_in_at)
       AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.conversation_id = s.conversation_id AND d.status IN ('pendiente', 'programado'))
     ORDER BY s.last_out_at LIMIT 20`,
  ).all<State>();
  for (const s of quiet.results ?? []) {
    if (follow >= 2) break;
    try {
      if (s.followups >= FOLLOWUP_GAP_DAYS.length) {
        await patch(env, s.conversation_id, { stage: "dormido" }, at);
        if (s.lead) await addNote(env, s.lead, "💤 Sin respuesta tras 3 seguimientos: el agente lo deja dormido");
        continue;
      }
      if (at.getTime() - ts(s.last_out_at) < FOLLOWUP_GAP_DAYS[s.followups] * 86400_000) continue;
      if (!s.lead || !inWindow(s.lead, at, FOLLOWUP_HOURS)) continue;
      const history = await messages(env, s.conversation_id);
      const d = await agentTurn(env, { conversationId: s.conversation_id, lead: s.lead, history, text: "", mode, followup: s.followups, at });
      if (d && d.action !== "traspaso") {
        await env.DB.prepare("UPDATE drafts SET payload = json_set(COALESCE(payload, '{}'), '$.followup', ?) WHERE conversation_id = ? AND status IN ('pendiente', 'programado')")
          .bind(s.followups + 1, s.conversation_id).run();
        follow++;
      }
    } catch (e) {
      console.error("followup", s.conversation_id, e);
    }
  }
  return `agente ${mode}: ${sent} enviados, ${follow} seguimientos`;
}
