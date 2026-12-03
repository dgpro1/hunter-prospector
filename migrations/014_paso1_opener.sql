-- Paso 1 (Cupo + Opener V3): audience/goal en offers, rescate 48-72h en leads, warm-up/escudo en lines
ALTER TABLE offers ADD COLUMN audience TEXT;
ALTER TABLE offers ADD COLUMN goal TEXT;

ALTER TABLE leads ADD COLUMN rescue_sent_at TEXT;

ALTER TABLE lines ADD COLUMN warmup_started_at TEXT;
ALTER TABLE lines ADD COLUMN shield_factor REAL NOT NULL DEFAULT 1.0;
ALTER TABLE lines ADD COLUMN shield_until TEXT;
ALTER TABLE lines ADD COLUMN hostile_count INTEGER NOT NULL DEFAULT 0;
