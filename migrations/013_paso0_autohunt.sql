-- Paso 0 (Auto-Cacería V3) + columnas base de Filtro / ICP
CREATE TABLE IF NOT EXISTS hunt_targets (
  id TEXT PRIMARY KEY,
  niche TEXT NOT NULL,
  keyword TEXT NOT NULL,
  city TEXT NOT NULL,
  country TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'ganador',         -- ganador (70%) | retador (30%)
  status TEXT NOT NULL DEFAULT 'pendiente',       -- pendiente | cazado | pausado
  last_hunted_at TEXT,
  last_found INTEGER,
  last_wa INTEGER,
  wa_rate REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hunt_targets_next ON hunt_targets(status, tier, last_hunted_at);

ALTER TABLE leads ADD COLUMN icp_score INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN discard_reason TEXT;
