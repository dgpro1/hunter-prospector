// Oferta por nicho: "Ayudo a {nicho} a {resultado} en {plazo} sin {lo que más odian}".
// La apertura se arma con esta fórmula; cada nicho tiene sus variables, editables en el panel.
import type { Env } from "./crm.ts";
import { TONE } from "./brain.ts";
import { complete } from "./llm.ts";

export const OPENER_V = 5; // versión de las aperturas A/B: las más viejas se reescriben

export type Offer = {
  niche_key: string; niche: string; result: string; timeframe: string; pain: string;
  question_a: string | null; cta_b: string | null; intro?: string | null;
  audience?: string | null; goal?: string | null;
  status: "aprobada" | "sugerida";
};

const REAL_ESTATE_RE = /inmobil|bienes\s*ra[ií]ces|real\s*estate|realtor|propiedad|broker/i;

function zoneForOffers(phone: string): string {
  const clean = phone.replace(/\D/g, "");
  if (clean.startsWith("52")) return "America/Mexico_City";
  if (clean.startsWith("34")) return "Europe/Madrid";
  if (clean.startsWith("1")) return "America/New_York";
  if (clean.startsWith("56")) return "America/Santiago";
  if (clean.startsWith("51")) return "America/Lima";
  if (clean.startsWith("54")) return "America/Argentina/Buenos_Aires";
  if (clean.startsWith("593")) return "America/Guayaquil";
  if (clean.startsWith("506")) return "America/Costa_Rica";
  if (clean.startsWith("507")) return "America/Panama";
  return "America/Bogota";
}

function localHourForPhone(phone: string, now = new Date()): number {
  const h = Number(new Intl.DateTimeFormat("en-US", {
    timeZone: zoneForOffers(phone), hour: "numeric", hourCycle: "h23",
  }).formatToParts(now).find((p) => p.type === "hour")?.value);
  return Number.isFinite(h) ? h : 14;
}

/** Saludo natural según la hora local real del negocio. */
export function greetingFor(phone: string, now = new Date()): string {
  const h = localHourForPhone(phone, now);
  if (h < 12) return "Buenos días";
  if (h < 19) return "Buenas tardes";
  return "Buenas noches";
}

/** Ajusta el saludo inicial al momento real del envío para no mandar "Buenas noches" de día. */
export function refreshOpenerGreeting(opener: string, phone: string, now = new Date()): string {
  const g = greetingFor(phone, now);
  return String(opener ?? "").replace(/^([¡!]?\s*)(Buenos d[ií]as|Buenas tardes|Buenas noches)\b/i, (_m, prefix) => `${prefix}${g}`);
}

export function resolveAudience(niche?: string | null, name?: string | null, custom?: string | null): string {
  if (custom?.trim()) return custom.trim();
  const txt = `${niche ?? ""} ${name ?? ""}`;
  if (HEALTH_RE.test(txt)) return "pacientes";
  if (REAL_ESTATE_RE.test(txt)) return "compradores";
  return "clientes";
}

export function resolveGoal(niche?: string | null, custom?: string | null): string {
  if (custom?.trim()) return custom.trim();
  const txt = niche ?? "";
  if (REAL_ESTATE_RE.test(txt)) return "calificar compradores y agendar visitas";
  if (HEALTH_RE.test(txt)) return "responder y agendar citas";
  return "responder y agendar clientes";
}

function stableHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export const nicheKey = (s: unknown) =>
  String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/** "Clínica Dental Comfortdent | Dra. X - Implantes" → "Clínica Dental Comfortdent" */
export function shortName(name: string): string {
  let s = String(name ?? "").split(/\s[|·–—-]\s|[|(]/)[0].trim();
  // "CIRUJANO DENTISTA LAS 24 HRS" → "Cirujano Dentista las 24 Hrs": en mayúsculas parece spam
  if (s === s.toUpperCase() && /[A-ZÁÉÍÓÚÑ]{4}/.test(s)) {
    s = s.toLowerCase().replace(/(^|\s)(\S)/g, (_m, sp, c) => sp + c.toUpperCase())
      .replace(/\s(De|Del|La|Las|Los|Y|En)(?=\s)/g, (m) => m.toLowerCase());
  }
  return s.length > 48 ? s.slice(0, 48).replace(/\s+\S*$/, "") : s;
}

const HEALTH_RE = /dent|odont|cl[ií]nic|m[eé]dic|salud|doctor|est[eé]tic|fisiot|psicol|veterin/i;

export const DEFAULT_A = "¿Con quién de dirección podría compartirle el link para que la pruebe en 1 minuto?";
export const defaultB = (_short?: string) => "¿Les sirve si se los mando por aquí para que lo prueben sin compromiso?";

export const DEFAULT_INTRO = "Hola, ¿qué tal? Vi a {negocio} en Google y armé una demo rápida de cómo un asistente de IA respondería y agendaría sus citas por WhatsApp en menos de 10 segundos, incluso de noche o fines de semana.";

export function buildOpener(
  lead: { name: string; phone?: string },
  o: Pick<Offer, "niche" | "result" | "timeframe" | "pain" | "question_a" | "cta_b"> & { intro?: string | null; audience?: string | null; goal?: string | null },
  variant: string,
  opts?: { dynamic?: boolean; now?: Date },
): string {
  const short = shortName(lead.name);
  const audience = resolveAudience(o.niche, lead.name, o.audience);
  const goal = resolveGoal(o.niche, o.goal);
  const greet = greetingFor(lead.phone ?? "", opts?.now);
  const close = (variant === "B" ? (o.cta_b?.trim() || defaultB(short)) : (o.question_a?.trim() || DEFAULT_A))
    .replaceAll("{negocio}", short)
    .replaceAll("{audiencia}", audience)
    .replaceAll("{meta}", goal);

  if (o.intro?.trim()) {
    const pitch = o.intro.trim()
      .replaceAll("{saludo}", greet)
      .replaceAll("{negocio}", short)
      .replaceAll("{nicho}", o.niche)
      .replaceAll("{audiencia}", audience)
      .replaceAll("{meta}", goal)
      .replaceAll("{resultado}", o.result.replace(/^a\s+/i, ""))
      .replaceAll("{plazo}", o.timeframe.replace(/^en\s+/i, ""))
      .replaceAll("{dolor}", o.pain.replace(/^sin\s+/i, ""));
    return `${pitch}\n\n${close}`;
  }

  if (opts?.dynamic) {
    const idx = stableHash(lead.phone || short) % 4;
    if (variant === "B") {
      const bOpts = [
        `${greet}. ¿Este es el WhatsApp de ${short}? Les armé un prototipo corto para ${goal} automáticamente con sus ${audience} fuera de horario. ${close}`,
        `¡${greet}! ¿Hablo con ${short}? Preparé una demo rápida de cómo un asistente atendería a sus ${audience} en segundos sin saturar al equipo. ${close}`,
        `${greet}, ¿cómo están en ${short}? Tengo listo un ejemplo corto para ${goal} 24/7 sin perder ${audience} de noche. ${close}`,
        `${greet}. Vi a ${short} en Google y armé una demo breve para atender a sus ${audience} al instante incluso fines de semana. ${close}`,
      ];
      return bOpts[idx];
    }
    const aOpts = [
      `${greet}, equipo de ${short}. Vi su perfil en Google y monté una demo rápida de cómo un asistente de IA podría ${goal} en menos de 10 segundos, incluso de noche.\n\n${close}`,
      `${greet}. Encontré a ${short} en Google Maps y preparé un prototipo corto para ${goal} por WhatsApp sin saturar recepción.\n\n${close}`,
      `¡${greet}! Vi a ${short} en Google y armé una prueba personalizada para atender a sus ${audience} en segundos fuera de horario.\n\n${close}`,
      `${greet}, ¿cómo van en ${short}? Armé una demo breve enfocada en ${goal} por WhatsApp de noche y fines de semana.\n\n${close}`,
    ];
    return aOpts[idx];
  }

  if (variant === "B") {
    return `Hola, buenas tardes. ¿Este es el WhatsApp de ${short}?\n\nLes armé un prototipo corto de cómo responder y agendar ${audience} automáticamente fuera de horario sin saturar a su equipo. ${close}`;
  }
  return `Hola, ¿qué tal? Vi a ${short} en Google y armé una demo rápida de cómo un asistente de IA respondería y agendaría sus citas por WhatsApp en menos de 10 segundos, incluso de noche o fines de semana.\n\n${close}`;
}

/** Mensaje único de rescate 48–72h si el negocio aún no responde a la apertura. */
export function buildRescueMessage(lead: { name: string; phone?: string; niche?: string | null }, now = new Date()): string {
  const short = shortName(lead.name);
  const greet = greetingFor(lead.phone ?? "", now);
  const aud = resolveAudience(lead.niche, lead.name);
  const idx = stableHash(lead.phone || short) % 3;
  const opts = [
    `${greet}, equipo de ${short}. Solo retomo por si se perdió mi mensaje anterior: ¿les serviría ver en 1 minuto la demo que armé para atender a sus ${aud} por WhatsApp?`,
    `${greet}. ¿Alguien de ${short} pudo revisar el prototipo rápido de WhatsApp que les dejé esta semana? Si prefieren que no insista, me avisan sin problema.`,
    `¡${greet}! Paso por última vez desde Hunter AI por si quieren probar la demo personalizada para ${short} esta semana. ¿Se las comparto?`,
  ];
  return opts[idx];
}

export async function listOffers(env: Env): Promise<Offer[]> {
  const r = await env.DB.prepare("SELECT * FROM offers ORDER BY status = 'aprobada', niche").all<Offer>();
  return r.results ?? [];
}

export async function saveOffer(env: Env, o: Partial<Offer> & { niche: string }): Promise<Offer> {
  const key = nicheKey(o.niche);
  await env.DB.prepare(
    `INSERT INTO offers (niche_key, niche, result, timeframe, pain, question_a, cta_b, status, updated_at, intro, audience, goal)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
     ON CONFLICT(niche_key) DO UPDATE SET niche = ?2, result = ?3, timeframe = ?4, pain = ?5, question_a = ?6, cta_b = ?7, status = ?8, updated_at = ?9, intro = ?10, audience = ?11, goal = ?12`,
  ).bind(key, o.niche.trim(), (o.result ?? "").trim(), (o.timeframe ?? "").trim(), (o.pain ?? "").trim(),
    o.question_a?.trim() || null, o.cta_b?.trim() || null, o.status ?? "aprobada", new Date().toISOString(),
    o.intro?.trim() && o.intro.trim() !== DEFAULT_INTRO ? o.intro.trim() : null,
    o.audience?.trim() || null, o.goal?.trim() || null).run();
  // Las aperturas de ese nicho que aún no salieron se rehacen con la oferta nueva.
  await env.DB.prepare("UPDATE leads SET opener_v = NULL WHERE status IN ('hoy','cola') AND opener IS NOT NULL AND COALESCE(opener_v, 0) < 900").run();
  return (await env.DB.prepare("SELECT * FROM offers WHERE niche_key = ?").bind(key).first<Offer>())!;
}

/** La oferta del nicho; si no hay, la IA propone una (queda como "sugerida" para que la revises). */
export async function offerFor(env: Env, niche: string | null): Promise<Offer> {
  const label = (niche || "negocios locales").trim();
  const key = nicheKey(label);
  const found = await env.DB.prepare("SELECT * FROM offers WHERE niche_key = ?").bind(key).first<Offer>();
  if (found) return found;
  const s = await suggestOffer(env, label).catch(() => null);
  return saveOffer(env, {
    niche: label,
    result: s?.result || "atender cada mensaje de WhatsApp en segundos",
    timeframe: s?.timeframe || "30 días",
    pain: s?.pain || "contratar a más personal",
    status: "sugerida",
  });
}

export async function suggestOffer(env: Env, niche: string): Promise<{ result: string; timeframe: string; pain: string; question_a: string; cta_b: string }> {
  const raw = await complete(env, [{
        role: "system",
        content: [
          "Completa la fórmula de oferta: 'Ayudo a {nicho} a {resultado} en {plazo} sin {lo que más odian}'.",
          "Vendemos un asistente de IA en WhatsApp + CRM que contesta al instante, agenda citas y hace seguimiento.",
          "resultado: empieza con verbo en infinitivo, concreto y medible, realista (nada exagerado). plazo: corto, ej. '60 días'. lo que más odian: lo que ese nicho detesta hacer o pagar, sin la palabra 'sin'.",
          "question_a: una pregunta corta de cierre sobre cómo atienden hoy su WhatsApp, propia de ese nicho. cta_b: una pregunta corta ofreciendo mostrar una demo en 2 minutos, puede usar {negocio}.",
          TONE,
          'Responde SOLO JSON: {"result":"...","timeframe":"...","pain":"...","question_a":"...","cta_b":"..."}',
        ].join("\n"),
      }, { role: "user", content: `Nicho: ${niche}` }], 350);
  const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  return { result: String(j.result ?? ""), timeframe: String(j.timeframe ?? ""), pain: String(j.pain ?? ""), question_a: String(j.question_a ?? ""), cta_b: String(j.cta_b ?? "") };
}
