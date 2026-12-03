// Canal 1 · Prospector: cola de leads del Cazador, cupo diario y aperturas personalizadas.
import type { Env } from "./crm.ts";
import { addNote, setStage } from "./store.ts";
import { toneFor } from "./brain.ts";
import { effectiveDailyQuota } from "./lines.ts";
import { buildOpener, buildRescueMessage, offerFor, OPENER_V } from "./offers.ts";
import { complete } from "./llm.ts";

export type Lead = {
  phone: string; name: string; niche: string | null; city: string | null; web: string | null;
  category: string | null; rating: number | null; confidence: string | null; maps_url: string | null;
  icp_score?: number;
};

/** Solo dígitos con código de país, como los quiere wa.me. Null si no parece un número válido. */
export function normalizePhone(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/^.*wa\.me\//, "").replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

/** Lee un CSV sencillo (con comillas) y devuelve objetos por cabecera. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v !== "")) rows.push(row);
  const [head, ...body] = rows;
  if (!head) return [];
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i] ?? ""])));
}

/** Convierte el archivo del Cazador (JSON o CSV) en leads con WhatsApp. */
export function parseHunt(text: string): Lead[] {
  let raw: any[];
  const trimmed = text.replace(/^﻿/, "").trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const data = JSON.parse(trimmed);
    raw = Array.isArray(data) ? data : Array.isArray(data?.leads) ? data.leads : [];
  } else raw = parseCsv(trimmed);
  const out: Lead[] = [];
  for (const r of raw) {
    const phone = normalizePhone(r.whatsapp || r.enlace_whatsapp || r.whatsapp_osm);
    const name = String(r.nombre ?? "").trim();
    if (!phone || !name) continue;
    const rating = parseFloat(String(r.rating ?? "").replace(",", "."));
    out.push({
      phone, name,
      niche: r.nicho || null, city: r.ciudad || null, web: r.web || null, category: r.categoria || null,
      rating: Number.isFinite(rating) ? rating : null, confidence: r.confianza || null, maps_url: r.google_maps_url || null,
    });
  }
  return out;
}

/** Fecha de hoy en Bogotá (YYYY-MM-DD): el cupo se reinicia a medianoche de Daniel. */
export function today(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(date);
}

export async function importLeads(env: Env, leads: Lead[], batch: string): Promise<{ added: number; repeated: number; blocked: number }> {
  let added = 0, repeated = 0, blocked = 0;
  const at = new Date().toISOString();
  const ownNumbers = new Set<string>();
  const danielRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'daniel_wa'").first<{ value: string }>().catch(() => null);
  if (danielRow?.value) {
    const clean = danielRow.value.replace(/\D/g, "");
    if (clean) ownNumbers.add(clean);
  }
  const lineRows = await env.DB.prepare("SELECT number FROM lines").all<{ number: string }>().catch(() => ({ results: [] }));
  for (const r of lineRows.results ?? []) {
    const clean = String(r.number ?? "").replace(/\D/g, "");
    if (clean) ownNumbers.add(clean);
  }
  for (const l of leads) {
    if (ownNumbers.has(l.phone.replace(/\D/g, ""))) { blocked++; continue; }
    const dnc = await env.DB.prepare("SELECT 1 FROM do_not_contact WHERE key = ?").bind(l.phone).first();
    if (dnc) { blocked++; continue; }
    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO leads (phone, name, niche, city, web, category, rating, confidence, maps_url, batch, icp_score, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(l.phone, l.name, l.niche, l.city, l.web, l.category, l.rating, l.confidence, l.maps_url, batch, l.icp_score ?? 0, at, at).run();
    if (res.meta.changes) added++; else repeated++;
  }
  return { added, repeated, blocked };
}

export async function getQuota(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'daily_quota'").first<{ value: string }>();
  const n = parseInt(row?.value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 20;
}

export async function setQuota(env: Env, n: number): Promise<void> {
  const q = Math.max(1, Math.min(60, Math.round(n)));
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('daily_quota', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(q)).run();
}

const DEFAULT_WINNER_RE = /dent|odont|est[eé]tic|medspa|salud|cl[ií]nic/i;

function isWinnerNiche(lead: any, winnerTerms: string[]): boolean {
  const niche = String(lead.niche ?? "").toLowerCase();
  if (winnerTerms.length) return winnerTerms.some((t) => niche.includes(t));
  return DEFAULT_WINNER_RE.test(`${lead.niche ?? ""} ${lead.category ?? ""}`);
}

/** 50/50 hasta alcanzar >=60 envíos (>=20 por variante); después 80 % ganador / 20 % retador por respuesta positiva. */
export async function pickVariant(env: Env, slotIndex = 0): Promise<"A" | "B"> {
  const r = await env.DB.prepare(
    `SELECT variant, COUNT(*) total,
       SUM(CASE WHEN stage IN ('respondio','interesado','demo','llamada','propuesta','cita','ganado')
                 OR (replied_at IS NOT NULL AND COALESCE(stage, '') != 'perdido') THEN 1 ELSE 0 END) wins
     FROM leads WHERE status = 'enviado' AND variant IN ('A','B') GROUP BY variant`,
  ).all<{ variant: string; total: number; wins: number }>().catch(() => ({ results: [] }));
  const byVar = new Map((r.results ?? []).map((x) => [x.variant, { total: Number(x.total ?? 0), wins: Number(x.wins ?? 0) }]));
  const a = byVar.get("A") ?? { total: 0, wins: 0 };
  const b = byVar.get("B") ?? { total: 0, wins: 0 };
  if (a.total + b.total < 60 || a.total < 20 || b.total < 20) return slotIndex % 2 === 0 ? "A" : "B";
  const aRate = a.wins / a.total;
  const bRate = b.wins / b.total;
  if (Math.abs(aRate - bRate) < 0.0001) return slotIndex % 2 === 0 ? "A" : "B";
  const winner = aRate >= bRate ? "A" : "B";
  const challenger = winner === "A" ? "B" : "A";
  return (slotIndex % 5 === 4) ? challenger : winner;
}

/** Llena el cupo de hoy (escala por líneas QR, 70 % ganador / 30 % retador, orden ICP DESC) y redacta apertura dinámica. */
export async function fillToday(env: Env, now = new Date()): Promise<number> {
  const day = today(now);
  const quota = await effectiveDailyQuota(env, now);
  await env.DB.prepare(
    `UPDATE leads SET day = ? WHERE phone IN (
       SELECT phone FROM leads WHERE status = 'hoy' AND day < ? ORDER BY day DESC, rowid LIMIT MAX(0, ? - (SELECT COUNT(*) FROM leads WHERE day = ? AND status IN ('hoy','enviado'))))`,
  ).bind(day, day, quota, day).run();
  await env.DB.prepare("UPDATE leads SET status = 'cola' WHERE status = 'hoy' AND day < ?").bind(day).run();
  const used = await env.DB.prepare("SELECT COUNT(*) AS n FROM leads WHERE day = ? AND status IN ('hoy','enviado')").bind(day).first<{ n: number }>();
  const usedCount = used?.n ?? 0;
  const room = quota - usedCount;
  if (room <= 0) return 0;

  const pool = await env.DB.prepare(
    `SELECT * FROM leads WHERE status = 'cola'
     ORDER BY COALESCE(icp_score, 0) DESC, CASE confidence WHEN 'alta' THEN 0 WHEN 'media' THEN 1 ELSE 2 END, COALESCE(rating, 0) DESC, created_at
     LIMIT ?`,
  ).bind(Math.max(room * 4, 80)).all<any>();
  const rawList = pool.results ?? [];
  const winSetting = await env.DB.prepare("SELECT value FROM settings WHERE key = 'winner_niches'").first<{ value: string }>().catch(() => null);
  const winnerTerms = String(winSetting?.value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

  const winners = rawList.filter((l) => isWinnerNiche(l, winnerTerms));
  const challengers = rawList.filter((l) => !isWinnerNiche(l, winnerTerms));
  const wantWin = Math.round(room * 0.7);
  const list: any[] = [];
  list.push(...winners.slice(0, wantWin));
  list.push(...challengers.slice(0, room - list.length));
  if (list.length < room) {
    const pickedPhones = new Set(list.map((l) => l.phone));
    for (const l of rawList) {
      if (list.length >= room) break;
      if (!pickedPhones.has(l.phone)) { list.push(l); pickedPhones.add(l.phone); }
    }
  }

  for (let i = 0; i < list.length; i += 5) {
    await Promise.all(list.slice(i, i + 5).map(async (lead: any, j: number) => {
      const variant = await pickVariant(env, usedCount + i + j);
      const opener = await composeOpener(env, lead, variant, now);
      await env.DB.prepare("UPDATE leads SET status = 'hoy', day = ?, variant = ?, opener = ?, opener_v = ? WHERE phone = ?")
        .bind(day, variant, opener, OPENER_V, lead.phone).run();
    }));
  }
  return list.length;
}

/** Repone huecos del cupo del mismo día cuando algún lead se descarta (ej. sin WhatsApp). */
export async function topUpToday(env: Env, now = new Date()): Promise<number> {
  return fillToday(env, now);
}

const VARIANT: Record<string, string> = {
  A: "Variante A (pregunta espejo): preséntate en una línea y haz UNA pregunta concreta sobre cómo atienden WhatsApp (fuera de horario, cuánto tardan, quién contesta). No ofrezcas nada todavía.",
  B: "Variante B (demo directa): preséntate en una línea y ofrece mostrarle gratis cómo un asistente contestaría a SUS clientes por WhatsApp en segundos. Termina con una pregunta de sí o no.",
};

/** Apertura dinámica con saludo local + spintax + fórmula del nicho. */
export async function composeOpener(env: Env, lead: any, variant: string, now = new Date()): Promise<string> {
  try {
    return buildOpener(lead, await offerFor(env, lead.niche), variant, { dynamic: true, now });
  } catch {
    return fallbackOpener(lead, variant);
  }
}

export async function writeOpener(env: Env, lead: any, variant: string): Promise<string> {
  const system = [
    "Eres Daniel, de Hunter AI. Escribes el PRIMER mensaje de WhatsApp a un negocio que encontraste en Google Maps.",
    "Honesto: di que eres Daniel de Hunter AI y que los encontraste en Google; nunca te hagas pasar por cliente.",
    "Máximo 3 frases cortas, cercano y premium, como mucho 1 emoji, sin precios, sin links, sin markdown.",
    toneFor(lead.phone),
    VARIANT[variant] ?? VARIANT.A,
    "Usa signos de apertura (¡ ¿). Escribe UN SOLO mensaje, de la variante indicada: sin títulos, sin etiquetas, sin opciones ni explicaciones.",
    "Devuelve solo el texto del mensaje.",
  ].join("\n");
  const about = [
    `Negocio: ${lead.name}`, lead.category && `Categoría: ${lead.category}`, lead.city && `Ciudad: ${lead.city}`,
    lead.rating && `Rating en Google: ${lead.rating}`, lead.web && `Web: ${lead.web}`,
  ].filter(Boolean).join("\n");
  const text = cleanOpener(await complete(env, [{ role: "system", content: system }, { role: "user", content: about }], 200));
  if (!text) throw new Error("vacío");
  return text;
}

/** Quita títulos, etiquetas y segundas versiones que a veces añade el modelo: deja un solo mensaje. */
export function cleanOpener(raw: string): string {
  const lines = raw.replace(/\*\*/g, "").split("\n")
    .filter((l) => !/^\s*#/.test(l) && !/^\s*(variante|opción|option)\b[^:]*:?\s*$/i.test(l.trim()))
    .map((l) => l.replace(/^\s*(variante|opción)\s*[ab12]?\s*[:\-–]\s*/i, ""));
  const paras = lines.join("\n").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  for (const p of paras) {
    if (out.length && /^(¡?hola|buen[oa]s)/i.test(p)) break; // empieza otra versión
    out.push(p);
  }
  return out.join("\n\n").replace(/^"|"$/g, "").trim();
}

export function fallbackOpener(lead: any, variant: string): string {
  return buildOpener(
    { name: String(lead.name ?? "") },
    { niche: String(lead.niche ?? ""), result: "", timeframe: "", pain: "", question_a: null, cta_b: null },
    variant,
  );
}

export async function markLead(env: Env, phone: string, action: "enviado" | "descartado" | "no_contactar", opener?: string, reason?: string): Promise<void> {
  const at = new Date().toISOString();
  if (action === "enviado") {
    await env.DB.prepare("UPDATE leads SET status = 'enviado', sent_at = ?, opener = COALESCE(?, opener), updated_at = ? WHERE phone = ?").bind(at, opener ?? null, at, phone).run();
    await setStage(env, phone, "contactado", "primer mensaje enviado");
  } else {
    const why = reason ?? (action === "no_contactar" ? "no_contactar" : "descartado");
    await env.DB.prepare("UPDATE leads SET status = 'descartado', discard_reason = COALESCE(?, discard_reason), updated_at = ? WHERE phone = ?").bind(why, at, phone).run();
    await addNote(env, phone, action === "no_contactar" ? "Marcado como No contactar" : "Saltado en la cola");
    if (action === "no_contactar") {
      await env.DB.prepare("INSERT OR IGNORE INTO do_not_contact (key, reason, created_at) VALUES (?, ?, ?)").bind(phone, why, at).run();
    }
  }
}

/** Reescribe las aperturas aún no enviadas (de a `max`). Devuelve cuántas quedan pendientes. */
export async function rewriteOpeners(env: Env, max = 10): Promise<number> {
  const rows = await env.DB.prepare("SELECT * FROM leads WHERE status = 'hoy' AND (opener_v IS NULL OR opener_v < ?) LIMIT ?").bind(OPENER_V, max).all<any>();
  for (let i = 0; i < (rows.results ?? []).length; i += 5) {
    await Promise.all((rows.results ?? []).slice(i, i + 5).map(async (lead: any) => {
      const variant = lead.variant ?? "A";
      const opener = await composeOpener(env, lead, variant);
      await env.DB.prepare("UPDATE leads SET opener = ?, opener_v = ? WHERE phone = ?").bind(opener, OPENER_V, lead.phone).run();
    }));
  }
  const left = await env.DB.prepare("SELECT COUNT(*) n FROM leads WHERE status = 'hoy' AND (opener_v IS NULL OR opener_v < ?)").bind(OPENER_V).first<{ n: number }>();
  return left?.n ?? 0;
}

/** Selecciona 1 prospecto sin respuesta entre 48h y 72h después de la apertura (1 solo rescate, ON/OFF). */
export async function pickRescueLead(env: Env, now = new Date()): Promise<{ lead: any; text: string } | null> {
  const mode = await env.DB.prepare("SELECT value FROM settings WHERE key = 'rescue_enabled'").first<{ value: string }>().catch(() => null);
  if (mode?.value === "off") return null;
  const fromIso = new Date(now.getTime() - 72 * 3600_000).toISOString();
  const toIso = new Date(now.getTime() - 48 * 3600_000).toISOString();
  const lead = await env.DB.prepare(
    `SELECT * FROM leads
     WHERE status = 'enviado' AND stage = 'contactado'
       AND replied_at IS NULL AND rescue_sent_at IS NULL
       AND sent_at IS NOT NULL AND sent_at BETWEEN ? AND ?
       AND phone NOT IN (SELECT key FROM do_not_contact)
     ORDER BY sent_at LIMIT 1`,
  ).bind(fromIso, toIso).first<any>();
  if (!lead) return null;
  return { lead, text: buildRescueMessage(lead, now) };
}

/** Registra que el rescate único 48–72h ya fue enviado. */
export async function markRescueSent(env: Env, phone: string, now = new Date()): Promise<void> {
  const at = now.toISOString();
  await env.DB.prepare("UPDATE leads SET rescue_sent_at = ?, updated_at = ? WHERE phone = ?").bind(at, at, phone).run();
  await addNote(env, phone, "🔁 Toque único de rescate 48–72h enviado");
}
