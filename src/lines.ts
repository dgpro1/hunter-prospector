// Tus líneas de WhatsApp de prospección: cada número recibe un nombre corto (Línea 1, Línea 2…) que puedes cambiar.
import type { Env } from "./crm.ts";
import { notifySystem } from "./alerts.ts";

export type LineWarmup = {
  number: string;
  created_at?: string | null;
  warmup_started_at?: string | null;
  shield_factor?: number | null;
  shield_until?: string | null;
};

/** Solo son líneas WhatsApp reales las que tienen al menos 10 dígitos (evita guardar números de conversación). */
export function isPhoneLine(n: unknown): boolean {
  return String(n ?? "").replace(/\D/g, "").length >= 10;
}

/** Cupo diario real de una línea según días de warm-up (8 → 15 → 20) y Auto-Escudo temporal. */
export function lineDailyCap(line: LineWarmup, now = new Date()): number {
  const since = Date.parse(line.warmup_started_at || line.created_at || "");
  const days = Number.isFinite(since) ? Math.max(0, Math.floor((now.getTime() - since) / 86400_000)) : 0;
  const base = days < 7 ? 8 : days < 14 ? 15 : 20;
  const shieldAt = line.shield_until ? Date.parse(line.shield_until) : NaN;
  if (Number.isFinite(shieldAt) && shieldAt > now.getTime()) {
    const rawFactor = typeof line.shield_factor === "number" && Number.isFinite(line.shield_factor) ? line.shield_factor : 0.5;
    const factor = Math.min(1, Math.max(0.2, rawFactor));
    return Math.max(4, Math.round(base * factor));
  }
  return base;
}

/** Cupo total efectivo: suma el cupo real de las líneas QR activas (tope 200), o cae a daily_quota si no hay líneas. */
export async function effectiveDailyQuota(env: Env, now = new Date()): Promise<number> {
  let rows: LineWarmup[] = [];
  try {
    const r = await env.DB.prepare("SELECT number, created_at, warmup_started_at, shield_factor, shield_until FROM lines").all<LineWarmup>();
    rows = r.results ?? [];
  } catch {
    const r = await env.DB.prepare("SELECT number, created_at FROM lines").all<LineWarmup>().catch(() => ({ results: [] }));
    rows = r.results ?? [];
  }
  const realRows = rows.filter((l) => isPhoneLine(l.number));
  const byNumber = new Map(realRows.map((l) => [String(l.number).replace(/\D/g, ""), l]));
  let activeRows: LineWarmup[] = realRows;
  const stateRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'lines_state'").first<{ value: string }>().catch(() => null);
  if (stateRow?.value) {
    try {
      const parsed = JSON.parse(stateRow.value);
      if (parsed && typeof parsed === "object") {
        const connectedNums = [...new Set(
          Object.values(parsed)
            .filter((v: any) => v && v.connected === true && isPhoneLine(v.number))
            .map((v: any) => String(v.number).replace(/\D/g, "")),
        )];
        if (connectedNums.length > 0) {
          activeRows = connectedNums.map((num) => byNumber.get(num) ?? { number: num, created_at: now.toISOString() });
        }
      }
    } catch {}
  }
  if (activeRows.length > 0) {
    const sum = activeRows.reduce((acc, l) => acc + lineDailyCap(l, now), 0);
    return Math.max(1, Math.min(200, sum));
  }
  const qRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'daily_quota'").first<{ value: string }>().catch(() => null);
  const n = parseInt(qRow?.value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(200, n) : 20;
}

/** Reduce temporalmente el ritmo de una línea QR y avisa en Telegram. */
export async function triggerLineShield(
  env: Env,
  number: string,
  reason: string,
  hours = 48,
  factor = 0.5,
  now = new Date(),
): Promise<void> {
  const clean = number.replace(/\D/g, "");
  if (!clean) return;
  const clamped = Math.min(1, Math.max(0.2, factor));
  const until = new Date(now.getTime() + hours * 3600_000).toISOString();
  await env.DB.prepare(
    `UPDATE lines SET shield_factor = ?, shield_until = ?, hostile_count = COALESCE(hostile_count, 0) + 1 WHERE number = ?`,
  ).bind(clamped, until, clean).run();
  await notifySystem(env, "linea", `🛡️ Auto-Escudo activado en línea ${shortNumber(clean)} (${Math.round(clamped * 100)}% por ${hours}h): ${reason}.`).catch(() => {});
}

export async function lineLabel(env: Env, number: string): Promise<string> {
  if (!isPhoneLine(number)) return "Línea";
  const n = number.replace(/\D/g, "");
  const row = await env.DB.prepare("SELECT label FROM lines WHERE number = ?").bind(n).first<{ label: string }>();
  if (row) return row.label;
  const c = await env.DB.prepare("SELECT COUNT(*) n FROM lines").first<{ n: number }>();
  const label = `Línea ${(c?.n ?? 0) + 1}`;
  await env.DB.prepare("INSERT OR IGNORE INTO lines (number, label, created_at) VALUES (?, ?, ?)").bind(n, label, new Date().toISOString()).run();
  return label;
}

export const shortNumber = (n: string) => `…${n.slice(-4)}`;

export async function listLines(env: Env) {
  const r = await env.DB.prepare(
    `SELECT li.number, li.label, COUNT(l.phone) chats,
       SUM(CASE WHEN l.replied_at IS NOT NULL THEN 1 ELSE 0 END) replied,
       ROUND(AVG(l.response_minutes)) avg_response,
       SUM(CASE WHEN l.stage IN ('demo','llamada','propuesta','ganado') THEN 1 ELSE 0 END) hot
     FROM lines li LEFT JOIN leads l ON l.line = li.number GROUP BY li.number ORDER BY li.created_at`,
  ).all();
  return r.results ?? [];
}

export async function renameLine(env: Env, number: string, label: string): Promise<void> {
  const clean = label.trim().slice(0, 30);
  if (!clean) throw new Error("Ponle un nombre");
  await env.DB.prepare("UPDATE lines SET label = ? WHERE number = ?").bind(clean, number.replace(/\D/g, "")).run();
}
