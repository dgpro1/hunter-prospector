-- Paso 5: tabla de citas confirmadas para recordatorio -2h, buffer 10 min y pulso diario
CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  lead TEXT NOT NULL,
  start_at TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 15,
  meet_url TEXT,
  line TEXT,
  status TEXT NOT NULL DEFAULT 'confirmada',
  reminder_sent_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS appointments_start ON appointments(status, reminder_sent_at, start_at);
INSERT OR IGNORE INTO settings (key, value) VALUES ('call_minutes', '15');
