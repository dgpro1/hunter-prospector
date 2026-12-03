-- Paso 4: traspaso reversible, gatillo +15m post-demo, casos reales y contador sombra
ALTER TABLE agent_state ADD COLUMN resumed_at TEXT;
ALTER TABLE demos ADD COLUMN post_demo_sent_at TEXT;
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('agent_cases', 'Dental Marbella (clínica dental en España): atiende consultas 24/7 y agenda valoraciones directo en calendario. Entre Divas (salón de uñas y belleza): filtra preguntas frecuentes y agenda citas en automático sin saturar recepción.'),
  ('agent_sombra_ok', '0');
