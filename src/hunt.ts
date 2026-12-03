// Cazador dentro del worker: busca negocios en Google Maps, filtra instituciones, valida WA
// (en EE. UU. exige botón wa.me en su web), puntúa ICP 0–100 y rellena cola automáticamente (70/30).
import type { Env } from "./crm.ts";
import { setting, setSetting } from "./auto.ts";
import { notifySystem } from "./alerts.ts";
import { importLeads, today, type Lead } from "./leads.ts";

type Pais = { code: string; name: string; dial: string; len: number[]; pre: string[]; lang: string };
export const PAISES: Record<string, Pais> = Object.fromEntries(([
  ["MX", "México", "52", [10], [..."123456789"], "es"],
  ["ES", "España", "34", [9], ["6", "7"], "es"],
  ["US", "Estados Unidos", "1", [10], [..."23456789"], "es"],
  ["CO", "Colombia", "57", [10], ["3"], "es"],
  ["CL", "Chile", "56", [9], ["9"], "es"],
  ["PE", "Perú", "51", [9], ["9"], "es"],
  ["AR", "Argentina", "54", [10], ["1", "2", "3"], "es"],
  ["EC", "Ecuador", "593", [9], ["9"], "es"],
  ["DO", "República Dominicana", "1", [10], ["8"], "es"],
  ["CR", "Costa Rica", "506", [8], ["6", "7", "8"], "es"],
  ["PA", "Panamá", "507", [8], ["6"], "es"],
] as const).map(([code, name, dial, len, pre, lang]) => [code, { code, name, dial, len: [...len], pre: [...pre], lang }]));

const BASURA = new Set(["34600000000", "34123456789", "1234567890", "0000000000", "1111111111", "5215555555555"]);

const INSTITUTION_RE = /\b(hospital(?:es)?|eps|ips|imss|issste|seguro\s+social|cruz\s+roja|alcaldia|ministerio|secretaria\s+de|gobierno|universidad|fundacion|aseguradora|clinica\s+del\s+seguro|centro\s+de\s+salud\s+public[oa])\b/i;
const HIGH_TICKET_RE = /\b(implant|estet|ortodon|sonrisa|derma|cirug|inmobil|real\s*estate|lujo|vip|clinic|medspa|dental|odontolog|bariatr|oftalmol)/i;

/** Excluye hospitales, aseguradoras e instituciones públicas; deja pasar clínicas privadas e inmobiliarias. */
export function isInstitution(name: string, category?: string | null): boolean {
  const norm = `${name ?? ""} ${category ?? ""}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return INSTITUTION_RE.test(norm);
}

/** Puntuación ICP 0–100 (+40 web, +25 móvil, +20 rating >=4.2 / +10 >=3.8, +15 sector high ticket). */
export function scoreIcp(lead: Pick<Lead, "web" | "phone" | "rating" | "category" | "name">): number {
  let score = 0;
  if (lead.web) score += 40;
  if (lead.phone) score += 25;
  if (typeof lead.rating === "number") {
    if (lead.rating >= 4.2) score += 20;
    else if (lead.rating >= 3.8) score += 10;
  }
  const norm = `${lead.name ?? ""} ${lead.category ?? ""}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (HIGH_TICKET_RE.test(norm)) score += 15;
  return Math.min(100, score);
}

/** Móvil del país en formato wa.me (solo dígitos), o null si es fijo o basura. */
export function mobile(raw: string, p: Pais): string | null {
  let d = String(raw ?? "").replace(/\D/g, "");
  if (!d || BASURA.has(d) || new Set(d).size <= 2) return null;
  const ok = (n: string) => p.len.includes(n.length) && p.pre.some((x) => n.startsWith(x));
  if (d.startsWith(p.dial)) {
    let rest = d.slice(p.dial.length);
    if (p.code === "AR" && rest.startsWith("9") && ok(rest.slice(1))) return p.dial + "9" + rest.slice(1);
    if (p.code === "MX" && rest.startsWith("1") && rest.length === 11) rest = rest.slice(1); // antiguo 521
    if (ok(rest)) return p.dial + (p.code === "AR" ? "9" : "") + rest;
  }
  const nat = d.replace(/^0+/, "");
  if (ok(nat)) return p.dial + (p.code === "AR" ? "9" : "") + nat;
  return null;
}

const WA_HTML_RE = /(?:(?:https?:)?\/\/(?:wa\.me\/|api\.whatsapp\.com\/send\/?\?[^"'\s<>]*?phone=|web\.whatsapp\.com\/send\/?\?[^"'\s<>]*?phone=)|whatsapp:\/\/send\/?\?[^"'\s<>]*?phone=)(?:%2B|\+)?([\d\s().\-]{10,20})/gi;

/** Extrae el primer teléfono de un enlace wa.me / whatsapp.com/send en HTML; en US antepone '1' si tiene 10 dígitos. */
export function parseWaFromHtml(html: string, countryCode?: string): string | null {
  WA_HTML_RE.lastIndex = 0;
  for (const m of html.matchAll(WA_HTML_RE)) {
    let d = String(m[1] ?? "").replace(/\D/g, "");
    if (countryCode === "US" && d.length === 10) d = "1" + d;
    if (d.length >= 10 && d.length <= 15 && !BASURA.has(d) && new Set(d).size > 2) return d;
  }
  return null;
}

/** Inspecciona una web (máx. 3.5 s, 250 KB) buscando botón/enlace directo a WhatsApp. */
export async function findWaOnWebsite(
  url: string,
  fetchImpl: typeof fetch = fetch,
  countryCode?: string,
): Promise<string | null> {
  try {
    const r = await fetchImpl(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(3500),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!r.ok) return null;
    const html = (await r.text()).slice(0, 250_000);
    return parseWaFromHtml(html, countryCode);
  } catch {
    return null;
  }
}

const g = (node: any, ...idx: number[]): any => {
  for (const i of idx) {
    if (node == null || typeof node !== "object") return undefined;
    node = node[i];
  }
  return node;
};

const BLOQUEADOS = ["facebook.", "instagram.", "google.", "googleusercontent.", "goo.gl", "wa.me", "whatsapp.", "tiktok.", "youtube.", "twitter.", "x.com", "linktr.ee", "gstatic.", "ggpht.", "doctoralia.", "tripadvisor.", "yelp.", "booksy.", "fresha.", "treatwell."];

/** De la respuesta cruda de Maps a fichas de negocio filtradas y puntuadas por ICP. */
export function parseMaps(text: string, city: string, niche: string, p: Pais): { leads: Lead[]; total: number } {
  const nl = text.indexOf("\n");
  const data = JSON.parse(nl >= 0 ? text.slice(nl + 1) : text);
  const leads: Lead[] = [];
  let total = 0;
  for (const res of g(data, 0, 1) ?? []) {
    if (!Array.isArray(res)) continue;
    const ficha = res.find((c: any) => Array.isArray(c) && c.length > 30 && typeof c[11] === "string" && c[11].trim());
    if (!ficha) continue;
    total++;
    const name = String(ficha[11]).trim();
    const cats = (g(ficha, 13) ?? []).filter((c: any) => typeof c === "string");
    const category = cats.slice(0, 3).join(", ") || null;
    if (isInstitution(name, category)) continue;

    const raw = JSON.stringify(ficha);
    const phones = [...raw.matchAll(/"(\+\d[\d ().\-]{7,17})"/g)].map((m) => m[1]);
    const phone = phones.map((x) => mobile(x, p)).find(Boolean);
    if (!phone) continue;
    const web = [...raw.matchAll(/https?:\/\/[^"\\ ]{6,140}/g)]
      .map((m) => m[0].replace(/(?:&(?:opi|sa|ved|usg)=|%3F).*$/i, ""))
      .find((u) => !BLOQUEADOS.some((b) => u.toLowerCase().includes(b))) ?? null;
    const address = typeof ficha[39] === "string" ? ficha[39] : "";
    const place = raw.match(/https:\/\/search\.google\.com\/local\/reviews\?placeid=([^&"]+)/)?.[1];
    const q = encodeURIComponent([name, address, city].filter(Boolean).join(", "));
    const rawRating = g(ficha, 4, 7);
    const rating = typeof rawRating === "number" ? rawRating : null;
    const icp_score = scoreIcp({ phone, name, web, category, rating });
    leads.push({
      phone, name, niche, city, web, category,
      rating, confidence: web ? "alta" : "media", icp_score,
      maps_url: `https://www.google.com/maps/search/?api=1&query=${q}${place ? `&query_place_id=${place}` : ""}`,
    });
  }
  return { leads, total };
}

async function center(city: string, p: Pais): Promise<[number, number] | null> {
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(`${city}, ${p.name}`)}`, {
    headers: { "User-Agent": "hunter-prospector/1.0 (cloudflare worker)" },
  });
  if (!r.ok) return null;
  const d: any[] = await r.json();
  return d[0] ? [Number(d[0].lat), Number(d[0].lon)] : null;
}

const PB = (lat: number, lng: number, offset: number) =>
  `!4m12!1m3!1d20000!2d${lng}!3d${lat}!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!7i20!8i${offset}!10b1!12m3!1e3!2b1!3e3!2b1!5m1!1e2!10b1!16b1`;

type HuntOpts = {
  fetchImpl?: typeof fetch;
  webVerifyLimit?: number;
  query?: string;
};

/** En EE. UU. filtra fijos exigiendo botón wa.me / whatsapp.com en su web (máx. 10 webs por cacería). */
async function filterUsWithWaWeb(leads: Lead[], fetchImpl: typeof fetch, limit = 10): Promise<Lead[]> {
  const withWeb = leads.filter((l) => Boolean(l.web)).slice(0, limit);
  const verified: Lead[] = [];
  for (let i = 0; i < withWeb.length; i += 5) {
    const chunk = await Promise.all(withWeb.slice(i, i + 5).map(async (l) => {
      const wa = l.web ? await findWaOnWebsite(l.web, fetchImpl, "US") : null;
      if (!wa) return null;
      const updated: Lead = { ...l, phone: wa, confidence: "alta" };
      updated.icp_score = scoreIcp(updated);
      return updated;
    }));
    for (const item of chunk) if (item) verified.push(item);
  }
  return verified;
}

/** Una cacería: hasta `pages` páginas de 20. En EE. UU. exige enlace wa.me en web. */
export async function hunt(env: Env, niche: string, city: string, country: string, pages = 3, opts: HuntOpts = {}) {
  const p = PAISES[country] ?? PAISES.MX;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const pt = await center(city, p);
  if (!pt) return { status: "error", error: `No encontré "${city}" en ${p.name}.`, found: 0, mobiles: 0, added: 0, repeated: 0, rateLimited: false };

  let found = 0, mobiles = 0, added = 0, repeated = 0, error = "", rateLimited = false;
  const seen = new Set<string>();
  const searchTerm = opts.query || niche;

  for (let page = 0; page < pages; page++) {
    const url = `https://www.google.com/search?tbm=map&authuser=0&hl=${p.lang}&gl=${p.code.toLowerCase()}&q=${encodeURIComponent(`${searchTerm} en ${city}`)}&pb=${encodeURIComponent(PB(pt[0], pt[1], page * 20))}`;
    const r = await fetchImpl(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Referer: "https://www.google.com/maps/",
        "Accept-Language": `${p.lang}-${p.code},${p.lang};q=0.9`,
        Cookie: "SOCS=CAISHAgCEhJnd3NfMjAyNDA5MDMtMF9SQzEaAmVzIAEaBgiA_LyyBg; CONSENT=YES+",
      },
    });
    if (r.status === 429 || r.url.includes("/sorry/")) {
      rateLimited = true;
      error = "Google nos limitó (429); pausa automática activada.";
      break;
    }
    const text = await r.text();
    if (!r.ok || text.length < 5000) { if (page === 0) error = `Google no devolvió resultados (${r.status}).`; break; }
    let parsed;
    try { parsed = parseMaps(text, city, niche, p); } catch { error = "Google cambió el formato de respuesta."; break; }
    if (!parsed.total) break;
    found += parsed.total;

    let fresh = parsed.leads.filter((l) => !seen.has(l.phone) && seen.add(l.phone));
    if (p.code === "US") {
      fresh = await filterUsWithWaWeb(fresh, fetchImpl, opts.webVerifyLimit ?? 10);
    }
    mobiles += fresh.length;
    const res = await importLeads(env, fresh, `maps:${niche}@${city}`);
    added += res.added;
    repeated += res.repeated + res.blocked;
    if (parsed.total < 20) break;
  }
  return { status: error && !found ? "error" : "ok", error, found, mobiles, added, repeated, rateLimited };
}

export type TargetSpec = {
  niche: string;
  keyword: string;
  city: string;
  country: string;
  tier: "ganador" | "retador";
};

/** Barrios high ticket iniciales: 70 % Nicho Ganador (salud/estética) y 30 % Retador (inmobiliarias). */
export const DEFAULT_HUNT_TARGETS: TargetSpec[] = [
  // Colombia (Ganador + Retador)
  { niche: "clínicas dentales", keyword: "implantes dentales", city: "El Poblado, Medellín", country: "CO", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "diseño de sonrisa", city: "Chicó, Bogotá", country: "CO", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "clínica medicina estética", city: "Usaquén, Bogotá", country: "CO", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "clínica odontológica", city: "Ciudad Jardín, Cali", country: "CO", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "clínica estética", city: "Bocagrande, Cartagena", country: "CO", tier: "ganador" },
  { niche: "inmobiliarias", keyword: "inmobiliaria", city: "El Poblado, Medellín", country: "CO", tier: "retador" },
  { niche: "inmobiliarias", keyword: "inmobiliaria de lujo", city: "Chicó, Bogotá", country: "CO", tier: "retador" },
  // México
  { niche: "clínicas dentales", keyword: "implantes dentales", city: "Polanco, Ciudad de México", country: "MX", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "medicina estética", city: "San Pedro Garza García, Monterrey", country: "MX", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "clínica dental", city: "Providencia, Guadalajara", country: "MX", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "clínica estética", city: "Roma Norte, Ciudad de México", country: "MX", tier: "ganador" },
  { niche: "inmobiliarias", keyword: "inmobiliaria", city: "Polanco, Ciudad de México", country: "MX", tier: "retador" },
  { niche: "inmobiliarias", keyword: "bienes raíces", city: "San Pedro Garza García, Monterrey", country: "MX", tier: "retador" },
  // España
  { niche: "clínicas dentales", keyword: "implantes dentales", city: "Barrio de Salamanca, Madrid", country: "ES", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "clínica estética", city: "Eixample, Barcelona", country: "ES", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "medicina estética", city: "Marbella", country: "ES", tier: "ganador" },
  { niche: "inmobiliarias", keyword: "agencia inmobiliaria", city: "Barrio de Salamanca, Madrid", country: "ES", tier: "retador" },
  { niche: "inmobiliarias", keyword: "inmobiliaria lujo", city: "Marbella", country: "ES", tier: "retador" },
  // Chile y Perú
  { niche: "clínicas dentales", keyword: "implantes dentales", city: "Las Condes, Santiago", country: "CL", tier: "ganador" },
  { niche: "inmobiliarias", keyword: "corredora de propiedades", city: "Las Condes, Santiago", country: "CL", tier: "retador" },
  { niche: "clínicas dentales", keyword: "odontología estética", city: "Miraflores, Lima", country: "PE", tier: "ganador" },
  { niche: "inmobiliarias", keyword: "inmobiliaria", city: "Miraflores, Lima", country: "PE", tier: "retador" },
  // EE. UU. hispano (validado por botón wa.me en web)
  { niche: "clínicas dentales", keyword: "clínica dental español", city: "Miami, Florida", country: "US", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "medspa español", city: "Doral, Florida", country: "US", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "dentista hispano", city: "Hialeah, Florida", country: "US", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "clínica dental hispana", city: "Orlando, Florida", country: "US", tier: "ganador" },
  { niche: "clínicas estéticas", keyword: "clínica estética español", city: "Houston, Texas", country: "US", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "dentista español", city: "Dallas, Texas", country: "US", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "clínica dental", city: "Los Angeles, California", country: "US", tier: "ganador" },
  { niche: "clínicas dentales", keyword: "dentista hispano", city: "Queens, New York", country: "US", tier: "ganador" },
  { niche: "inmobiliarias", keyword: "real estate hispano", city: "Miami, Florida", country: "US", tier: "retador" },
  { niche: "inmobiliarias", keyword: "realtor español", city: "Houston, Texas", country: "US", tier: "retador" },
];

/** Siembra el catálogo inicial de barrios high ticket si `hunt_targets` está vacía. */
export async function ensureHuntTargets(env: Env, now = new Date()): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) n FROM hunt_targets").first<{ n: number }>();
  if ((row?.n ?? 0) > 0) return 0;
  const at = now.toISOString();
  for (const t of DEFAULT_HUNT_TARGETS) {
    await env.DB.prepare(
      `INSERT INTO hunt_targets (id, niche, keyword, city, country, tier, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pendiente', ?)`,
    ).bind(crypto.randomUUID(), t.niche, t.keyword, t.city, t.country, t.tier, at).run();
  }
  return DEFAULT_HUNT_TARGETS.length;
}

/** Escoge el próximo objetivo pendiente respetando proporción 70 % ganador / 30 % retador. */
export async function pickNextTarget(env: Env): Promise<any | null> {
  const ran = await env.DB.prepare("SELECT COUNT(*) n FROM hunt_targets WHERE status = 'cazado'").first<{ n: number }>();
  const preferTier = ((ran?.n ?? 0) % 10) < 7 ? "ganador" : "retador";
  const primary = await env.DB.prepare(
    `SELECT * FROM hunt_targets WHERE status = 'pendiente' AND tier = ?
     ORDER BY COALESCE(last_hunted_at, ''), rowid LIMIT 1`,
  ).bind(preferTier).first<any>();
  if (primary) return primary;
  return env.DB.prepare(
    `SELECT * FROM hunt_targets WHERE status = 'pendiente'
     ORDER BY COALESCE(last_hunted_at, ''), rowid LIMIT 1`,
  ).first<any>();
}

/** Auto-pausa un país si las últimas 3 cacerías (>=10 fichas) promedian menos de 40 % de WA válido. */
export async function checkCountryWaRate(env: Env, country: string): Promise<boolean> {
  const rows = await env.DB.prepare(
    `SELECT last_found, wa_rate FROM hunt_targets
     WHERE country = ? AND status = 'cazado' AND last_hunted_at IS NOT NULL
     ORDER BY last_hunted_at DESC LIMIT 3`,
  ).bind(country).all<{ last_found: number | null; wa_rate: number | null }>();
  const list = rows.results ?? [];
  if (list.length < 3 || list.some((r) => (r.last_found ?? 0) < 10)) return false;
  const avg = list.reduce((s, r) => s + Number(r.wa_rate ?? 0), 0) / list.length;
  if (avg >= 0.4) return false;
  const paused = await env.DB.prepare("UPDATE hunt_targets SET status = 'pausado' WHERE country = ? AND status = 'pendiente'")
    .bind(country).run();
  if (paused.meta.changes) {
    await notifySystem(env, "caza", `⏸️ Auto-cacería pausada en ${country}: promedio de WA útil ${Math.round(avg * 100)}% (< 40%) en últimas 3 zonas.`).catch(() => {});
    return true;
  }
  return false;
}

/** Corre la cacería y deja el resultado en `hunts` (más backoff 429 y métricas de `hunt_targets`). */
export async function runHunt(env: Env, id: string, targetId?: string): Promise<void> {
  const h = await env.DB.prepare("SELECT * FROM hunts WHERE id = ?").bind(id).first<any>();
  if (!h) return;
  const target = targetId
    ? await env.DB.prepare("SELECT keyword FROM hunt_targets WHERE id = ?").bind(targetId).first<{ keyword: string }>()
    : null;
  await env.DB.prepare("UPDATE hunts SET status = 'cazando' WHERE id = ?").bind(id).run();
  let r: { status: string; error: string; found: number; mobiles: number; added: number; repeated: number; rateLimited?: boolean };
  try {
    r = await hunt(env, h.niche, h.city, h.country, h.pages ?? 3, target?.keyword ? { query: target.keyword } : {});
  } catch (e) {
    r = { status: "error", error: String(e), found: 0, mobiles: 0, added: 0, repeated: 0, rateLimited: false };
  }
  const finishedAt = new Date().toISOString();
  await env.DB.prepare("UPDATE hunts SET status = ?, error = ?, found = ?, mobiles = ?, added = ?, repeated = ?, finished_at = ? WHERE id = ?")
    .bind(r.status, r.error || null, r.found, r.mobiles, r.added, r.repeated, finishedAt, id).run();

  if (r.rateLimited) {
    const streak = Number((await setting(env, "hunt_429_streak")) || 0) + 1;
    const waitMin = streak === 1 ? 45 : streak === 2 ? 120 : 360;
    await setSetting(env, "hunt_429_streak", String(streak));
    await setSetting(env, "hunt_backoff_until", new Date(Date.now() + waitMin * 60_000).toISOString());
  } else if (r.status === "ok") {
    await setSetting(env, "hunt_429_streak", "0");
  }

  if (targetId && !(r.rateLimited && r.found === 0)) {
    const waRate = r.found > 0 ? r.mobiles / r.found : 0;
    await env.DB.prepare(
      `UPDATE hunt_targets SET status = 'cazado', last_hunted_at = ?, last_found = ?, last_wa = ?, wa_rate = ? WHERE id = ?`,
    ).bind(finishedAt, r.found, r.mobiles, waRate, targetId).run();
    await checkCountryWaRate(env, h.country);
  }
}

/** Auto-cacería: dispara si cola < 60, máx. 1 cada 30 min y 4/día, respetando backoff 429 y mezcla 70/30. */
export async function autoHunt(
  env: Env,
  now = new Date(),
  huntFn: (env: Env, id: string, targetId?: string) => Promise<void> = runHunt,
): Promise<string> {
  if ((await setting(env, "auto_hunt")) === "off") return "auto_hunt apagado";

  const backoffUntil = await setting(env, "hunt_backoff_until");
  if (backoffUntil && Date.parse(backoffUntil) > now.getTime()) return "en backoff 429";

  const queueRow = await env.DB.prepare("SELECT COUNT(*) n FROM leads WHERE status = 'cola'").first<{ n: number }>();
  if ((queueRow?.n ?? 0) >= 60) return "cola suficiente";

  const lastAt = await setting(env, "last_auto_hunt_at");
  if (lastAt && now.getTime() - Date.parse(lastAt) < 30 * 60_000) return "esperando 30m";

  const day = today(now);
  const savedDay = await setting(env, "auto_hunt_day");
  const dayCount = savedDay === day ? Number((await setting(env, "auto_hunt_count")) || 0) : 0;
  if (dayCount >= 4) return "tope diario 4";

  await ensureHuntTargets(env, now);

  const pendingRow = await env.DB.prepare("SELECT COUNT(*) n FROM hunt_targets WHERE status = 'pendiente'").first<{ n: number }>();
  const pendingCount = pendingRow?.n ?? 0;
  if (pendingCount > 0 && pendingCount < 5 && (await setting(env, "low_targets_alert_day")) !== day) {
    await setSetting(env, "low_targets_alert_day", day);
    await notifySystem(env, "caza", `🗺️ Quedan solo ${pendingCount} barrios pendientes en hunt_targets. Añade zonas nuevas pronto.`).catch(() => {});
  }

  const target = await pickNextTarget(env);
  if (!target) return "sin zonas pendientes";

  const id = crypto.randomUUID();
  await setSetting(env, "last_auto_hunt_at", now.toISOString());
  await setSetting(env, "auto_hunt_day", day);
  await setSetting(env, "auto_hunt_count", String(dayCount + 1));

  await env.DB.prepare("INSERT INTO hunts (id, niche, city, country, pages, created_at) VALUES (?, ?, ?, ?, 3, ?)")
    .bind(id, target.niche, target.city, target.country, now.toISOString()).run();
  await huntFn(env, id, target.id);
  return `cazado ${target.keyword}@${target.city}`;
}
