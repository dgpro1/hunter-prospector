-- Paso 2 (Enviar WhatsApp V3): reloj y cupo por línea QR, descanso mediodía y lock 'enviando'
ALTER TABLE lines ADD COLUMN next_send_at TEXT;
ALTER TABLE lines ADD COLUMN sent_day TEXT;
ALTER TABLE lines ADD COLUMN sent_today INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lines ADD COLUMN lunch_day TEXT;

ALTER TABLE leads ADD COLUMN locked_at TEXT;
