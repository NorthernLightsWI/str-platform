-- Per-property thermostat control mode: "automatic" (schedules, today's behaviour) or "fixed"
-- (fixed temperature, monitor only: the app never writes to the thermostat and alerts when the
-- setpoint or mode differs from the target).
--
-- Adds three columns to thermostat_settings. Every existing row gets control_mode = 'automatic',
-- fixed_heat_f = 68 and fixed_hvac_mode = 'heat', so nothing changes until someone picks Fixed in
-- Settings. No other column or row is changed. Safe to run again.
--
-- visible_thermostat_settings is recreated so it shows the new columns (a view's * is expanded
-- when it is created). Same definition as 20261111000001_thermostats.sql.

ALTER TABLE thermostat_settings
  ADD COLUMN IF NOT EXISTS control_mode    TEXT    NOT NULL DEFAULT 'automatic',
  ADD COLUMN IF NOT EXISTS fixed_heat_f    INTEGER NOT NULL DEFAULT 68,
  ADD COLUMN IF NOT EXISTS fixed_hvac_mode TEXT    NOT NULL DEFAULT 'heat';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'thermostat_settings_control_mode_check') THEN
    ALTER TABLE thermostat_settings ADD CONSTRAINT thermostat_settings_control_mode_check
      CHECK (control_mode IN ('automatic', 'fixed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'thermostat_settings_fixed_heat_f_check') THEN
    ALTER TABLE thermostat_settings ADD CONSTRAINT thermostat_settings_fixed_heat_f_check
      CHECK (fixed_heat_f BETWEEN 55 AND 80);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'thermostat_settings_fixed_hvac_mode_check') THEN
    ALTER TABLE thermostat_settings ADD CONSTRAINT thermostat_settings_fixed_hvac_mode_check
      CHECK (fixed_hvac_mode IN ('heat'));
  END IF;
END $$;

CREATE OR REPLACE VIEW visible_thermostat_settings
  WITH (security_invoker = true)
AS
  SELECT ts.* FROM thermostat_settings ts
  JOIN properties p ON p.id = ts.property_id
  WHERE NOT p.is_hidden;

-- Report: every row and its mode after the migration (all 'automatic' on first run).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT coalesce(p.internal_name, p.external_name) AS name, ts.enabled, ts.dry_run,
           ts.control_mode, ts.fixed_heat_f, ts.fixed_hvac_mode
      FROM thermostat_settings ts JOIN properties p ON p.id = ts.property_id
     ORDER BY 1
  LOOP
    RAISE NOTICE 'thermostat_settings: % enabled=% dry_run=% mode=% fixed=%°F %',
      r.name, r.enabled, r.dry_run, r.control_mode, r.fixed_heat_f, r.fixed_hvac_mode;
  END LOOP;
END $$;
