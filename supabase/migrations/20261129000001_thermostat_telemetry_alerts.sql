-- ==========================================================
-- Thermostat telemetry, limits and alerts foundation
-- Apply BEFORE deploying the matching app code.
-- Nothing here enables a thermostat write or a notification.
-- ==========================================================

-- ── thermostat_readings ───────────────────────────────────
-- Webhook events carry only some fields, so every measurement is nullable.
CREATE TABLE thermostat_readings (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  thermostat_id     UUID         NOT NULL REFERENCES thermostats(id) ON DELETE CASCADE,
  recorded_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  indoor_temp_f     NUMERIC(5,2),
  heat_set_f        NUMERIC(5,2),
  cool_set_f        NUMERIC(5,2),
  mode              TEXT,
  is_heating        BOOLEAN,
  is_cooling        BOOLEAN,
  humidity          NUMERIC(5,2),
  online            BOOLEAN,
  outdoor_temp_f    NUMERIC(5,2),
  source            TEXT         NOT NULL CHECK (source IN ('webhook','poll','sim')),
  external_event_id TEXT         UNIQUE,   -- webhook idempotency; NULL for poll/sim
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX thermostat_readings_thermostat_recorded_idx
  ON thermostat_readings(thermostat_id, recorded_at);

-- 90-day retention. Not scheduled; the service role calls it on demand.
CREATE OR REPLACE FUNCTION cleanup_thermostat_readings()
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  removed INTEGER;
BEGIN
  DELETE FROM thermostat_readings WHERE recorded_at < now() - INTERVAL '90 days';
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

REVOKE ALL     ON FUNCTION cleanup_thermostat_readings() FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION cleanup_thermostat_readings() TO service_role;

-- ── alerts ────────────────────────────────────────────────
CREATE TABLE alerts (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  type            TEXT         NOT NULL,
  severity        TEXT         NOT NULL CHECK (severity IN ('info','warning','critical')),
  property_id     UUID         NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  thermostat_id   UUID         REFERENCES thermostats(id) ON DELETE SET NULL,
  opened_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,
  dedupe_key      TEXT         NOT NULL,
  details         JSONB        NOT NULL DEFAULT '{}'::jsonb,
  acknowledged_at TIMESTAMPTZ,
  notified_at     TIMESTAMPTZ,               -- set once a critical email has been sent
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- One OPEN alert per dedupe_key; resolved history is unlimited.
CREATE UNIQUE INDEX alerts_open_dedupe_key_idx ON alerts(dedupe_key) WHERE resolved_at IS NULL;
CREATE INDEX alerts_property_id_idx ON alerts(property_id);
CREATE INDEX alerts_opened_at_idx   ON alerts(opened_at DESC);

CREATE TRIGGER set_alerts_updated_at
  BEFORE UPDATE ON alerts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── thermostat_events: webhook idempotency ────────────────
ALTER TABLE thermostat_events ADD COLUMN IF NOT EXISTS external_event_id TEXT UNIQUE;

-- ── properties: location and nullable overrides ───────────
-- 55 °F is the freeze floor, also enforced in lib/thermostat/limits.ts.
ALTER TABLE properties
  ADD COLUMN IF NOT EXISTS latitude  DOUBLE PRECISION CHECK (latitude  BETWEEN -90  AND 90),
  ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION CHECK (longitude BETWEEN -180 AND 180),
  ADD COLUMN IF NOT EXISTS thermostat_limit_heat_max_f NUMERIC(4,1) CHECK (thermostat_limit_heat_max_f BETWEEN 55 AND 95),
  ADD COLUMN IF NOT EXISTS thermostat_limit_cool_min_f NUMERIC(4,1) CHECK (thermostat_limit_cool_min_f BETWEEN 55 AND 95),
  ADD COLUMN IF NOT EXISTS occupied_min_heat_f         NUMERIC(4,1) CHECK (occupied_min_heat_f BETWEEN 55 AND 95),
  ADD COLUMN IF NOT EXISTS occupied_max_cool_f         NUMERIC(4,1) CHECK (occupied_max_cool_f BETWEEN 55 AND 99),
  ADD COLUMN IF NOT EXISTS vacant_min_heat_f           NUMERIC(4,1) CHECK (vacant_min_heat_f BETWEEN 55 AND 95),
  ADD COLUMN IF NOT EXISTS vacant_max_cool_f           NUMERIC(4,1) CHECK (vacant_max_cool_f BETWEEN 55 AND 99);

-- NOT VALID: enforced for new writes without failing on existing rows.
ALTER TABLE thermostat_settings
  ADD CONSTRAINT thermostat_settings_freeze_floor_chk
  CHECK (freeze_floor >= 55 AND occupied_heat >= 55 AND vacant_heat >= 55) NOT VALID;

-- ── RLS ───────────────────────────────────────────────────
ALTER TABLE thermostat_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE alerts              ENABLE ROW LEVEL SECURITY;

CREATE POLICY "admin_all_thermostat_readings" ON thermostat_readings
  FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "admin_all_alerts" ON alerts
  FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- app_settings is readable by every signed-in user; keep the webhook secret admin-only.
CREATE POLICY "app_settings: webhook secret admin read" ON app_settings
  AS RESTRICTIVE FOR SELECT
  USING (key <> 'seam_webhook_secret' OR is_admin());

-- ── visible_* views ───────────────────────────────────────
CREATE OR REPLACE VIEW visible_thermostat_readings
  WITH (security_invoker = true)
AS
  SELECT r.* FROM thermostat_readings r
  JOIN thermostats t ON t.id = r.thermostat_id
  JOIN properties  p ON p.id = t.property_id
  WHERE NOT p.is_hidden;

CREATE OR REPLACE VIEW visible_alerts
  WITH (security_invoker = true)
AS
  SELECT a.* FROM alerts a
  JOIN properties p ON p.id = a.property_id
  WHERE NOT p.is_hidden;

-- SELECT * is expanded when a view is created, so refresh the two whose tables grew.
CREATE OR REPLACE VIEW visible_properties
  WITH (security_invoker = true)
AS
  SELECT * FROM properties WHERE NOT is_hidden;

CREATE OR REPLACE VIEW visible_thermostat_events
  WITH (security_invoker = true)
AS
  SELECT te.* FROM thermostat_events te
  LEFT JOIN properties p ON p.id = te.property_id
  WHERE te.property_id IS NULL OR NOT p.is_hidden;

-- ── app_settings defaults ─────────────────────────────────
INSERT INTO app_settings (key, value, description)
VALUES
  ('thermostat_limit_heat_max_f',      to_jsonb(72), 'Installer limit set on the thermostats: highest heat setpoint (°F)'),
  ('thermostat_limit_cool_min_f',      to_jsonb(68), 'Installer limit set on the thermostats: lowest cool setpoint (°F)'),
  ('thermostat_min_heat_cool_gap_f',   to_jsonb(3),  'Minimum gap between heat and cool setpoints the app writes (°F)'),
  ('thermostat_occupied_min_heat_f',   to_jsonb(64), 'Occupied band: minimum heat setpoint (°F)'),
  ('thermostat_occupied_max_cool_f',   to_jsonb(78), 'Occupied band: maximum cool setpoint (°F)'),
  ('thermostat_vacant_min_heat_f',     to_jsonb(55), 'Vacant band: minimum heat setpoint (°F)'),
  ('thermostat_vacant_max_cool_f',     to_jsonb(85), 'Vacant band: maximum cool setpoint (°F)'),
  ('alert_occupied_lead_hours',        to_jsonb(3),  'A unit counts as occupied this many hours before check-in'),
  ('alert_reading_stale_minutes',      to_jsonb(120),'Readings older than this are not used to open or resolve alerts'),
  ('alert_out_of_band_minutes',        to_jsonb(20), 'setpoint_out_of_band: minutes before alerting'),
  ('alert_system_off_minutes',         to_jsonb(30), 'system_off: minutes before warning'),
  ('alert_system_off_outdoor_f',       to_jsonb(50), 'system_off: outdoor temperature below this counts as cold (°F)'),
  ('alert_system_off_critical_f',      to_jsonb(50), 'system_off: critical when indoor is below this (°F)'),
  ('alert_schedule_drift_f',           to_jsonb(3),  'schedule_drift: difference from the scheduled climate (°F)'),
  ('alert_repeated_adjustments_count', to_jsonb(3),  'repeated_adjustments: manual adjustments in the window'),
  ('alert_repeated_adjustments_hours', to_jsonb(24), 'repeated_adjustments: window (hours)'),
  ('alert_freeze_warning_f',           to_jsonb(50), 'freeze_risk: warning below this indoor temperature (°F)'),
  ('alert_freeze_critical_f',          to_jsonb(45), 'freeze_risk: critical below this indoor temperature (°F)'),
  ('alert_not_reaching_gap_f',         to_jsonb(4),  'not_reaching_setpoint: gap (°F)'),
  ('alert_not_reaching_minutes',       to_jsonb(90), 'not_reaching_setpoint: minutes past the warm-up deadline'),
  ('alert_fast_drop_f',                to_jsonb(6),  'fast_drop: indoor drop (°F)'),
  ('alert_fast_drop_minutes',          to_jsonb(60), 'fast_drop: window (minutes)'),
  ('alert_vacant_drift_f',             to_jsonb(3),  'vacant_drift: degrees below the vacant heat setpoint (°F)'),
  ('alert_offline_warning_minutes',    to_jsonb(120),'device_offline: warning (minutes)'),
  ('alert_offline_critical_minutes',   to_jsonb(360),'device_offline: critical (minutes)'),
  ('alerts_notifications_enabled',     to_jsonb(false), 'Send email for critical alerts. Off by default.'),
  ('alerts_email',                     to_jsonb(''::text), 'Recipient for critical alerts; falls back to report_email'),
  ('alerts_quiet_hours_start',         to_jsonb('22:00'::text), 'No alert email from this local time (HH:MM)'),
  ('alerts_quiet_hours_end',           to_jsonb('07:00'::text), 'Alert email resumes at this local time (HH:MM)'),
  ('guest_override_action',            to_jsonb('log'::text), 'Guest thermostat changes: log is the only supported action'),
  ('seam_webhook_secret',              to_jsonb(''::text), 'Seam webhook signing secret (whsec_...)'),
  ('thermostat_polling_enabled',       to_jsonb(false), 'Allow the poll route to read devices from Seam. Off by default.')
ON CONFLICT (key) DO NOTHING;
