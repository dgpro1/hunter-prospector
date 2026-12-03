-- Prospector · base de datos D1
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prospects (
  conversation_id TEXT PRIMARY KEY,
  number INTEGER,
  contact_id TEXT,
  contact_name TEXT,
  origin TEXT NOT NULL DEFAULT 'anuncio',      -- anuncio | prospector
  first_out_at TEXT,                            -- tu primer mensaje
  first_in_at TEXT,                             -- su primera respuesta
  response_minutes INTEGER,
  color TEXT,                                   -- verde | amarillo | naranja | rojo | gris
  who_replied TEXT,                             -- equipo | dueno | desconocido
  branch TEXT,                                  -- tarde | rapido | equipo | dueno | seguimiento | cierre
  status TEXT NOT NULL DEFAULT 'activo',        -- activo | no_contactar | ganado | perdido
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  branch TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendiente',     -- pendiente | enviado | descartado
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS drafts_status ON drafts(status, created_at);

CREATE TABLE IF NOT EXISTS do_not_contact (
  key TEXT PRIMARY KEY,                         -- contact_id del CRM o teléfono
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,                         -- crm_client_id: lo aprende del primer webhook
  value TEXT NOT NULL
);

-- Canal 1 · Prospector: leads del Cazador en cola, con cupo diario
CREATE TABLE IF NOT EXISTS leads (
  phone TEXT PRIMARY KEY,                       -- solo dígitos con código de país (wa.me)
  name TEXT NOT NULL,
  niche TEXT,
  city TEXT,
  web TEXT,
  category TEXT,
  rating REAL,
  confidence TEXT,                              -- alta | media | baja (del Cazador)
  maps_url TEXT,
  batch TEXT,                                   -- archivo de la cacería
  status TEXT NOT NULL DEFAULT 'cola',          -- cola | hoy | enviado | descartado
  variant TEXT,                                 -- A pregunta-espejo | B demo directa
  opener TEXT,
  day TEXT,                                     -- día (YYYY-MM-DD) en que entró al cupo
  icp_score INTEGER NOT NULL DEFAULT 0,
  discard_reason TEXT,
  rescue_sent_at TEXT,
  locked_at TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
-- (columnas de CRM en migrations/002_crm.sql)
CREATE INDEX IF NOT EXISTS leads_status ON leads(status, day);

-- Cazador dentro del panel: cada búsqueda en Google Maps
CREATE TABLE IF NOT EXISTS hunts (
  id TEXT PRIMARY KEY,
  niche TEXT NOT NULL,
  city TEXT NOT NULL,
  country TEXT NOT NULL,
  pages INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'pendiente',     -- pendiente | cazando | ok | error
  error TEXT,
  found INTEGER, mobiles INTEGER, added INTEGER, repeated INTEGER,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
-- Mensajes del negocio que fueron automáticos (bienvenida/ausencia de WhatsApp Business).
CREATE TABLE IF NOT EXISTS auto_messages (
  conversation_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  content TEXT,
  auto_type TEXT,
  PRIMARY KEY (conversation_id, created_at)
);
-- Saludo libre por nicho: reemplaza la frase fija de la apertura. Admite {negocio} {nicho} {resultado} {plazo} {dolor}.
ALTER TABLE offers ADD COLUMN intro TEXT;
-- Agente Cerrador: estado por conversación y lo que el agente envió (para notar cuando Daniel escribe).
CREATE TABLE IF NOT EXISTS agent_state (
  conversation_id TEXT PRIMARY KEY,
  lead TEXT,
  stage TEXT NOT NULL DEFAULT 'conversando',   -- conversando | demo_enviada | llamada_propuesta | agendada | traspaso | dormido | cerrado
  followups INTEGER NOT NULL DEFAULT 0,          -- seguimientos seguidos sin respuesta
  price_asks INTEGER NOT NULL DEFAULT 0,
  slots TEXT,                                    -- JSON: horarios ofrecidos (ISO)
  handoff_reason TEXT,
  last_in_at TEXT,
  last_out_at TEXT,
  resumed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_state_stage ON agent_state(stage, last_out_at);
CREATE TABLE IF NOT EXISTS agent_sent (
  conversation_id TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_sent_conv ON agent_sent(conversation_id);

CREATE TABLE IF NOT EXISTS hunt_targets (
  id TEXT PRIMARY KEY,
  niche TEXT NOT NULL,
  keyword TEXT NOT NULL,
  city TEXT NOT NULL,
  country TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'ganador',
  status TEXT NOT NULL DEFAULT 'pendiente',
  last_hunted_at TEXT,
  last_found INTEGER,
  last_wa INTEGER,
  wa_rate REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS hunt_targets_next ON hunt_targets(status, tier, last_hunted_at);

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

INSERT OR IGNORE INTO settings (key, value) VALUES
  ('agent_cases', 'Dental Marbella (clínica dental en España): atiende consultas 24/7 y agenda valoraciones directo en calendario. Entre Divas (salón de uñas y belleza): filtra preguntas frecuentes y agenda citas en automático sin saturar recepción.'),
  ('agent_sombra_ok', '0'),
  ('call_minutes', '15');
