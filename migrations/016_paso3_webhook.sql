-- Paso 3 (Webhook + Anti-Bot ES/EN + Audio): debounce 20s, cola de reintentos y auto_type
CREATE TABLE IF NOT EXISTS webhook_pending (
  conversation_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  ready_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_pending_ready ON webhook_pending(ready_at);

CREATE TABLE IF NOT EXISTS webhook_failures (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_retry_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_failures_next ON webhook_failures(next_retry_at);

ALTER TABLE auto_messages ADD COLUMN auto_type TEXT;
