// Paso 3 (Webhook + Anti-Bot + Audio): debounce 20 s en D1, cola de reintento,
// detección de audio sin transcripción y do_not_contact unificado por doble llave.
import type { Env } from "./crm.ts";
import { notifySystem } from "./alerts.ts";

const AUDIO_TYPE_RE = /audio|voice|ptt|ogg|opus|mp3|wav|m4a/i;
const AUDIO_PLACEHOLDER_RE = /^\[(audio|nota de voz|voice(?:\s*note)?|ptt|media)\]$/i;

export function inspectInboundMedia(data: any, inboundMsg?: any): { isAudio: boolean; hasText: boolean; text: string } {
  const typeCandidates = [
    data?.message_type, data?.media_type, data?.type, data?.kind,
    inboundMsg?.message_type, inboundMsg?.media_type, inboundMsg?.type, inboundMsg?.kind,
  ].filter(Boolean).map(String);

  const attachments = [
    ...(Array.isArray(data?.attachments) ? data.attachments : []),
    ...(Array.isArray(data?.media) ? data.media : []),
    ...(Array.isArray(inboundMsg?.attachments) ? inboundMsg.attachments : []),
    ...(Array.isArray(inboundMsg?.media) ? inboundMsg.media : []),
  ];
  for (const a of attachments) {
    if (a?.type) typeCandidates.push(String(a.type));
    if (a?.mime_type) typeCandidates.push(String(a.mime_type));
    if (a?.kind) typeCandidates.push(String(a.kind));
  }

  const rawContent = String(data?.content ?? inboundMsg?.content ?? "").trim();
  const isAudio = typeCandidates.some((t) => AUDIO_TYPE_RE.test(t))
    || AUDIO_PLACEHOLDER_RE.test(rawContent)
    || Boolean(data?.audio_url || inboundMsg?.audio_url || data?.voice_url || inboundMsg?.voice_url);

  const transcript = String(
    data?.transcription ?? data?.transcript ?? inboundMsg?.transcription ?? inboundMsg?.transcript ?? "",
  ).trim();
  const realContent = AUDIO_PLACEHOLDER_RE.test(rawContent) ? "" : rawContent;
  const text = transcript || realContent;
  return { isAudio, hasText: Boolean(text), text };
}

function expandDncKeys(keys: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const raw of keys) {
    const k = String(raw ?? "").trim();
    if (!k) continue;
    out.add(k);
    const digits = k.replace(/\D/g, "");
    if (digits.length >= 10 && digits.length <= 15 && /^[+\d\s().-]+$/.test(k)) {
      out.add(digits);
    }
  }
  return [...out];
}

/** Comprueba bloqueo en do_not_contact por todas las llaves (teléfono, contact_id, conversation_id). */
export async function isBlockedDnc(env: Env, keys: (string | null | undefined)[]): Promise<boolean> {
  const list = expandDncKeys(keys);
  if (!list.length) return false;
  const marks = list.map(() => "?").join(", ");
  const row = await env.DB.prepare(`SELECT 1 FROM do_not_contact WHERE key IN (${marks}) LIMIT 1`).bind(...list).first();
  return Boolean(row);
}

/** Inserta en do_not_contact todas las llaves disponibles (phone + contact_id) para bloquear entrada y salida. */
export async function addDncBoth(
  env: Env,
  keys: (string | null | undefined)[],
  reason: string,
  at = new Date().toISOString(),
): Promise<void> {
  for (const k of expandDncKeys(keys)) {
    await env.DB.prepare("INSERT OR IGNORE INTO do_not_contact (key, reason, created_at) VALUES (?, ?, ?)")
      .bind(k, reason, at).run();
  }
}

/** Agrupa globos seguidos del mismo chat en D1 esperando 20 s antes de procesarlos. */
export async function enqueueWebhookDebounce(
  env: Env,
  data: any,
  now = new Date(),
  delaySec = 20,
): Promise<void> {
  const convId = String(data?.conversation_id ?? "").trim();
  if (!convId) return;
  const existing = await env.DB.prepare("SELECT payload FROM webhook_pending WHERE conversation_id = ?")
    .bind(convId).first<{ payload: string }>();

  let merged = { ...data };
  if (existing?.payload) {
    try {
      const prev = JSON.parse(existing.payload);
      const prevText = String(prev?.content ?? "").trim();
      const nextText = String(data?.content ?? "").trim();
      merged = {
        ...prev,
        ...data,
        content: [prevText, nextText].filter(Boolean).join("\n"),
        transcription: data?.transcription ?? prev?.transcription,
        transcript: data?.transcript ?? prev?.transcript,
        attachments: [...(Array.isArray(prev?.attachments) ? prev.attachments : []), ...(Array.isArray(data?.attachments) ? data.attachments : [])],
      };
    } catch { /* sobrescribe si estaba corrupto */ }
  }

  const readyAt = new Date(now.getTime() + delaySec * 1000).toISOString();
  const updatedAt = now.toISOString();
  await env.DB.prepare(
    `INSERT INTO webhook_pending (conversation_id, payload, ready_at, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(conversation_id) DO UPDATE SET payload = ?2, ready_at = ?3, updated_at = ?4`,
  ).bind(convId, JSON.stringify(merged), readyAt, updatedAt).run();
}

export async function recordWebhookFailure(
  env: Env,
  conversationId: string,
  payload: any,
  err: unknown,
  now = new Date(),
): Promise<void> {
  const retryAt = new Date(now.getTime() + 3 * 60_000).toISOString();
  const msg = String(err instanceof Error ? err.message : err).slice(0, 300);
  await env.DB.prepare(
    `INSERT INTO webhook_failures (id, conversation_id, payload, attempts, last_error, next_retry_at, created_at)
     VALUES (?, ?, ?, 0, ?, ?, ?)`,
  ).bind(crypto.randomUUID(), conversationId, JSON.stringify(payload), msg, retryAt, now.toISOString()).run();
}

/** Procesa webhooks cuya ventana de debounce (20 s) ya venció; errores pasan a `webhook_failures`. */
export async function processPendingWebhooks(
  env: Env,
  handler: (env: Env, data: any) => Promise<void>,
  now = new Date(),
): Promise<number> {
  const rows = await env.DB.prepare(
    "SELECT conversation_id, payload FROM webhook_pending WHERE ready_at <= ? ORDER BY ready_at LIMIT 10",
  ).bind(now.toISOString()).all<{ conversation_id: string; payload: string }>();
  let processed = 0;
  for (const r of rows.results ?? []) {
    await env.DB.prepare("DELETE FROM webhook_pending WHERE conversation_id = ?").bind(r.conversation_id).run();
    let payload: any;
    try { payload = JSON.parse(r.payload); } catch { continue; }
    try {
      await handler(env, payload);
      processed++;
    } catch (e) {
      await recordWebhookFailure(env, r.conversation_id, payload, e, now);
    }
  }
  return processed;
}

/** Reintenta webhooks fallidos hasta 2 veces cada 3 min; al 2.º fallo avisa en Telegram. */
export async function retryWebhookFailures(
  env: Env,
  handler: (env: Env, data: any) => Promise<void>,
  now = new Date(),
): Promise<number> {
  const rows = await env.DB.prepare(
    "SELECT * FROM webhook_failures WHERE next_retry_at <= ? ORDER BY next_retry_at LIMIT 10",
  ).bind(now.toISOString()).all<any>();
  let retried = 0;
  for (const r of rows.results ?? []) {
    retried++;
    let payload: any;
    try { payload = JSON.parse(r.payload); } catch {
      await env.DB.prepare("DELETE FROM webhook_failures WHERE id = ?").bind(r.id).run();
      continue;
    }
    try {
      await handler(env, payload);
      await env.DB.prepare("DELETE FROM webhook_failures WHERE id = ?").bind(r.id).run();
    } catch (e) {
      const nextAttempts = Number(r.attempts ?? 0) + 1;
      const errMsg = String(e instanceof Error ? e.message : e).slice(0, 240);
      if (nextAttempts >= 2) {
        await env.DB.prepare("DELETE FROM webhook_failures WHERE id = ?").bind(r.id).run();
        await notifySystem(env, "webhook", `🚨 Webhook falló 2 reintentos (${r.conversation_id}): ${errMsg}`).catch(() => {});
      } else {
        const nextRetry = new Date(now.getTime() + 3 * 60_000).toISOString();
        await env.DB.prepare(
          "UPDATE webhook_failures SET attempts = ?, last_error = ?, next_retry_at = ? WHERE id = ?",
        ).bind(nextAttempts, errMsg, nextRetry, r.id).run();
      }
    }
  }
  return retried;
}
