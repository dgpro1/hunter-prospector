// Clasificar (Workers AI, gratis) y redactar (OpenRouter).
import type { Env } from "./crm.ts";
import type { Color, Msg } from "./timer.ts";
import { humanDuration } from "./timer.ts";
import { complete } from "./llm.ts";

/** Tono de todos los mensajes: español neutro con "tú". Nada de voseo ni modismos argentinos. */
export const TONE =
  "Idioma: español latino neutro, como habla un profesional de Colombia o México. Usa SIEMPRE \"tú\" (o \"usted\" si el otro lo usa). " +
  "PROHIBIDO el voseo y el tono argentino o rioplatense: nada de \"vos\", \"tenés\", \"querés\", \"podés\", \"che\", \"dale\", \"genial, bárbaro\", \"laburo\", \"re\" ni imperativos como \"mirá\" o \"contame\" (di \"mira\", \"cuéntame\"). " +
  "Tampoco uses modismos muy locales de ningún país.";

/** Matiz por país del número, sin perder el español neutro. */
export function toneFor(phone?: string | null): string {
  const p = String(phone ?? "");
  if (p.startsWith("34")) return TONE + " El negocio está en España: tutea con naturalidad, sin modismos latinos (nada de \"ahorita\" ni \"platicar\").";
  if (p.startsWith("52")) return TONE + " El negocio está en México: cálido y respetuoso.";
  return TONE;
}

export type Who = "equipo" | "dueno" | "desconocido";
export type Intent = "interesado" | "pregunta" | "derivacion" | "no_interesa" | "hostil_spam" | "agente_ia" | "otro";
export type AutoType = "ausencia" | "bienvenida" | "menu_bot" | null;
export type Branch = "tarde" | "rapido" | "equipo" | "dueno" | "seguimiento" | "cierre" | "automatico";

const MENU_BOT_PATTERNS = [
  /\bopci[oó]n\s*[123]\b/i,
  /\bmarca\s*[123]\b/i,
  /\bdigita\s*(un\s*n[uú]mero|\d)\b/i,
  /\bresponde\s*(?:con\s*)?(?:el\s*)?(?:n[uú]mero\s*)?[123]\b/i,
  /\bpress\s*[123]\b/i,
  /\breply\s*(?:with\s*)?[123]\b/i,
  /\b(?:main menu|men[uú] principal)\b/i,
  /(?:^|\n)\s*1[.)\-]\s+\S+[\s\S]{1,140}(?:\n)\s*2[.)\-]\s+\S+/,
];

const GREETING_PATTERNS = [
  /gracias por (comunicarte|comunicarse|escribirnos|contactarnos|tu mensaje|su mensaje)/i,
  /bienvenid[oa] a /i,
  /¿?en qu[eé] (te|le) podemos ayudar\??/i,
  /¿?c[oó]mo (te|le) podemos ayudar\??/i,
  /\bthanks? for (?:reaching out|contacting|messaging)/i,
  /\bthank you for your message\b/i,
  /\bwelcome to /i,
  /\bhow can (?:we|i) help\b/i,
];

const AWAY_PATTERNS = [
  /mensaje autom[aá]tico/i,
  /no (podemos|puedo) (responder|contestar|atender)/i,
  /(en breve|a la brevedad|lo antes posible)/i,
  /(fuera del?|nuestro) horario/i,
  /en este momento no (estamos|podemos)/i,
  /\bout of office\b/i,
  /\baway right now\b/i,
  /\bcurrently unavailable\b/i,
  /\bwe(?:'re| are) closed\b/i,
  /\boutside (?:our )?(?:business|office) hours\b/i,
  /\bautomated (?:message|response|reply)\b/i,
  /\bget back to you (?:shortly|as soon as possible)\b/i,
];

export const HOSTILE_RE = /\b(spam|estafa|fraude|bloquear|reportar|denunciar|no me vuelvas a escribir|deja de molestar|stop messaging|scam|harass|unsubscribe|remove my number)\b/i;
export const DERIVACION_RE = /\b(te paso el n[uú]mero|escr[ií]b(?:ele|e) (?:a|al)|comun[ií]cate al|encargad[oa] de|con (?:el |la )?gerente|con administraci[oó]n|departamento de marketing|al correo)\b|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;
export const AI_AGENT_RE = /(?:soy (?:el |la |un |una )?(?:asistente virtual|agente (?:virtual|de ia|inteligente)|bot|ia de)|asistente virtual de|me encargo de ayudar a los (?:pacientes|clientes) con sus citas|por este canal solo puedo recibir solicitudes|estoy tomando nota.*para que un colega|no tengo (?:acceso|los detalles) sobre c[oó]mo recibir propuestas externas|\b(?:virtual|ai) assistant\b)/i;
const EXPLICIT_AI_SELF_RE = /(?:asistente virtual|agente (?:virtual|de ia|inteligente)|me encargo de ayudar a los (?:pacientes|clientes))/i;

export function canAgentRelay(text: string): boolean {
  return /(?:puedo pasar|tomando nota|dejar(?:le|nos)? (?:tu |el |un )?(?:mensaje|recado|contacto|datos)|para que un (?:colega|asesor|compa[ñn]ero) te responda|¿?con qui[eé]n tengo el gusto|comp[aá]rteme tu nombre|le har[eé] llegar)/i.test(text);
}

export const autoShaped = (text: string) =>
  MENU_BOT_PATTERNS.some((r) => r.test(text))
  || AWAY_PATTERNS.some((r) => r.test(text))
  || GREETING_PATTERNS.some((r) => r.test(text));

/** Clasifica tipo de mensaje automático ES/EN sin gastar LLM; <8 s se considera bot (evita falsos en recepcionistas 8–10 s). */
export function detectAutoType(text: string, secondsAfterOurs: number | null): AutoType {
  if (MENU_BOT_PATTERNS.some((r) => r.test(text))) return "menu_bot";
  if (AWAY_PATTERNS.some((r) => r.test(text))) return "ausencia";
  if (GREETING_PATTERNS.some((r) => r.test(text)) && (secondsAfterOurs === null || secondsAfterOurs < 180)) return "bienvenida";
  if (secondsAfterOurs !== null && secondsAfterOurs < 8) return "bienvenida";
  return null;
}

export function looksAutomatic(text: string, secondsAfterOurs: number | null): boolean {
  return detectAutoType(text, secondsAfterOurs) !== null;
}

/** Compatibilidad: solo quién y qué (para el simulador). */
export async function classify(env: Env, text: string): Promise<{ who: Who; intent: Intent }> {
  const a = await analyze(env, [], text, null);
  return { who: a.who, intent: a.intent };
}

export type Analysis = { auto: boolean; autoType: AutoType; who: Who; intent: Intent; summary: string };

/**
 * Lee la conversación completa (Workers AI) y dice si el último mensaje del negocio es automático,
 * su auto_type, quién contestó y su intención fina (5 salidas). Las señales sin IA mandan cuando son claras.
 */
export async function analyze(env: Env, history: Msg[], latest: string, secondsAfterOurs: number | null): Promise<Analysis> {
  const hintedType = detectAutoType(latest, secondsAfterOurs);
  const hinted = hintedType !== null;

  if (HOSTILE_RE.test(latest) && !autoShaped(latest)) {
    return { auto: false, autoType: null, who: "desconocido", intent: "hostil_spam", summary: "Queja/spam del contacto" };
  }

  const convo = history
    .filter((m) => (m.kind ?? "message") === "message")
    .slice(-14)
    .map((m) => `${m.role === "user" ? "NEGOCIO" : "DANIEL"} (${m.created_at}): ${String(m.content ?? "").slice(0, 600)}`)
    .join("\n");
  const prompt =
    "Analizas una conversación de WhatsApp en la que Daniel (Hunter AI) le escribió primero a un negocio para ofrecerle un asistente de IA. " +
    "Mira el ÚLTIMO mensaje del NEGOCIO dentro del contexto completo. Responde SOLO JSON: " +
    '{"auto":true|false,"who":"equipo|dueno|desconocido","intent":"interesado|pregunta|derivacion|no_interesa|hostil_spam|agente_ia|otro","summary":"una frase"}. ' +
    "auto=true si es un mensaje automático de WhatsApp Business (bienvenida, ausencia, menú 1/2/3, fuera de horario). " +
    "auto=false si una persona o un asistente virtual conversacional responde de verdad. " +
    "who=dueno si dice ser el dueño, doctor, director o fundador; equipo si es recepción, asistente o secretaria. " +
    "intent=hostil_spam si acusa spam/estafa o amenaza con bloquear/reportar; no_interesa si rechaza amablemente; agente_ia si quien responde es otro asistente virtual/agente IA del negocio que atiende pacientes o toma recados; derivacion si remite a otro número, correo o área; interesado si quiere ver la demo o saber más; pregunta si pregunta algo concreto. " +
    "summary: qué dijo el negocio, en español, en una frase." +
    (hinted ? ` Pista: detectado patrón automático (${hintedType}).` : "");
  const isAiAgent = AI_AGENT_RE.test(latest) && (secondsAfterOurs === null || secondsAfterOurs >= 8 || EXPLICIT_AI_SELF_RE.test(latest));
  try {
    const out: any = await env.AI.run(env.CLASSIFY_MODEL as any, {
      messages: [{ role: "system", content: prompt }, { role: "user", content: `${convo}\n\nÚLTIMO MENSAJE DEL NEGOCIO: ${latest.slice(0, 1500)}` }],
      max_tokens: 200,
    });
    const raw = typeof out?.response === "string" ? out.response : JSON.stringify(out?.response ?? "");
    const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    const who: Who = ["equipo", "dueno"].includes(json.who) ? json.who : "desconocido";
    let intent: Intent = ["interesado", "pregunta", "derivacion", "no_interesa", "hostil_spam", "agente_ia"].includes(json.intent) ? json.intent : "otro";
    const isHostile = intent === "hostil_spam" || (HOSTILE_RE.test(latest) && !autoShaped(latest));
    if (isHostile) intent = "hostil_spam";
    const isRefusal = intent === "no_interesa" || intent === "hostil_spam";
    if (!isHostile && isAiAgent) {
      return { auto: false, autoType: null, who: "desconocido", intent: "agente_ia", summary: String(json.summary ?? "Respondió un asistente virtual del negocio").slice(0, 200) };
    }
    const fastBot = secondsAfterOurs !== null && secondsAfterOurs < 8;
    const auto = isRefusal && !autoShaped(latest) ? false : fastBot || Boolean(json.auto) || hinted;
    if (!auto && intent === "otro" && DERIVACION_RE.test(latest)) intent = "derivacion";
    const autoType: AutoType = auto ? (hintedType ?? "bienvenida") : null;
    return { auto, autoType, who: auto ? "desconocido" : who, intent: auto ? "otro" : intent, summary: String(json.summary ?? "").slice(0, 200) };
  } catch {
    if (!HOSTILE_RE.test(latest) && isAiAgent) {
      return { auto: false, autoType: null, who: "desconocido", intent: "agente_ia", summary: "Respondió un asistente virtual del negocio" };
    }
    const fallbackIntent: Intent = !hinted && DERIVACION_RE.test(latest) ? "derivacion" : "otro";
    return { auto: hinted, autoType: hintedType, who: "desconocido", intent: hinted ? "otro" : fallbackIntent, summary: "" };
  }
}

/** Elige la rama del árbol de respuestas. */
export function pickBranch(opts: { isFirstReply: boolean; color: Color; who: Who; intent: Intent }): Branch {
  if (opts.intent === "no_interesa" || opts.intent === "hostil_spam") return "cierre";
  if (!opts.isFirstReply) return "seguimiento";
  if (opts.who === "dueno") return "dueno";
  if (opts.who === "equipo") return "equipo";
  return opts.color === "verde" ? "rapido" : "tarde";
}

const BRANCH_GUIDE: Record<Branch, string> = {
  tarde:
    "Tardaron en responder. Agradece, menciona con tacto (sin regañar) a qué hora escribiste y cuánto tardaron, y explica que eso mismo vive quien escribe desde su anuncio. Ofrece una demo gratis con su negocio en 24 h.",
  rapido:
    "Respondieron rápido. Felicita de verdad y pregunta qué pasa de noche, en fin de semana y con quien pregunta y no agenda. Ofrece una demo gratis que cubre eso.",
  equipo:
    "Contestó alguien del equipo. Gánatelo: el asistente le quita preguntas repetidas, no el puesto. Pide el nombre y mejor momento para hablar con quien decide, y ofrece preparar la demo para que se la reenvíe.",
  dueno:
    "Contestó quien decide. Mensaje corto, respeto por su tiempo: ofrece la demo con su negocio y pide solo 2–3 servicios con precio y su horario.",
  seguimiento:
    "La conversación sigue. Responde a lo que dijo y llévala al siguiente paso: aceptar la demo, pasar los datos que faltan o agendar una llamada de 15 minutos con dos horarios concretos.",
  automatico:
    "Lo último que llegó es un mensaje AUTOMÁTICO de WhatsApp Business (bienvenida o ausencia): todavía no ha leído nadie. No agradezcas que respondieron rápido ni lo trates como respuesta de una persona. Si el automático pregunta en qué pueden ayudar, contéstalo en una o dos frases: di el motivo concreto de tu mensaje y pide hablar con quien maneja la agenda o decide. Corto, para que lo lea la persona que abra el chat.",
  cierre:
    "Dijo que no le interesa. Agradece en una o dos líneas, di que no volverás a escribir y desea éxito. Nada más.",
};

export async function draft(
  env: Env,
  opts: { branch: Branch; history: Msg[]; contactName: string | null; firstOut: string | null; minutes: number | null; phone?: string | null; autoTimes?: string[]; summary?: string },
): Promise<string> {
  const system = [
    "Eres Daniel, de Hunter AI. Vendes asistentes de IA para WhatsApp que responden en segundos, agendan y hacen seguimiento, con un CRM detrás.",
    "Escribes por WhatsApp: cercano, premium, frases cortas, máximo 1–2 emojis, sin listas ni markdown.",
    toneFor(opts.phone),
    "Reglas: nunca des precios por chat (se dan en la llamada). Nunca inventes datos ni casos. No te hagas pasar por cliente. Una sola pregunta o acción por mensaje.",
    `Situación: ${BRANCH_GUIDE[opts.branch]}`,
    opts.firstOut && opts.minutes !== null
      ? `Dato: tu primer mensaje fue el ${new Date(opts.firstOut).toISOString()} (UTC) y tardaron ${humanDuration(opts.minutes)} en responder.`
      : "",
    opts.summary ? `Lo último que dijo el negocio: ${opts.summary}` : "",
    "Lee la conversación completa antes de escribir: responde a lo que realmente se dijo y no repitas lo que Daniel ya contó en mensajes anteriores. Los mensajes marcados [AUTOMÁTICO] no los escribió una persona.",
    "Devuelve solo el texto del mensaje, listo para enviar.",
  ].filter(Boolean).join("\n");
  const convo = opts.history
    .filter((m) => (m.kind ?? "message") === "message")
    .slice(-12)
    .map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: (opts.autoTimes ?? []).includes(m.created_at) ? `[AUTOMÁTICO] ${m.content}` : m.content }));
  return complete(env, [{ role: "system", content: system }, ...convo], 400);
}
