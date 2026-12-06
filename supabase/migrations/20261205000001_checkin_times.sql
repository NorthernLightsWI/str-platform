-- Check-in 3:00 PM and check-out 10:00 AM (local, America/Chicago) for every property.
-- The 4:00 PM / 11:00 AM values were the column defaults from the initial schema; nobody chose them.
--
-- (a) every property_operational_info row -> 15:00 / 10:00
-- (b) column defaults -> 15:00 / 10:00, so a new row gets them
-- (c) app_settings default_checkin_time / default_checkout_time -> 15:00:00 / 10:00:00
--     (thermostat_timezone is not touched)
-- Only these columns and these two settings change. Safe to run again: rows already at
-- 15:00 / 10:00 are left alone, and each changed row is printed as a NOTICE.

DO $$
DECLARE
  r record;
  n integer := 0;
BEGIN
  FOR r IN
    UPDATE property_operational_info o
       SET check_in_time  = '15:00:00',
           check_out_time = '10:00:00'
      FROM property_operational_info old
      JOIN properties p ON p.id = old.property_id
     WHERE o.id = old.id
       AND (old.check_in_time IS DISTINCT FROM '15:00:00'::time OR old.check_out_time IS DISTINCT FROM '10:00:00'::time)
    RETURNING coalesce(p.internal_name, p.external_name) AS name, old.check_in_time AS old_in, old.check_out_time AS old_out
  LOOP
    n := n + 1;
    RAISE NOTICE 'property_operational_info: % % / % -> 15:00:00 / 10:00:00', r.name, r.old_in, r.old_out;
  END LOOP;
  RAISE NOTICE 'property_operational_info rows changed: %', n;
END $$;

ALTER TABLE property_operational_info
  ALTER COLUMN check_in_time  SET DEFAULT '15:00:00',
  ALTER COLUMN check_out_time SET DEFAULT '10:00:00';

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    INSERT INTO app_settings (key, value, description) VALUES
      ('default_checkin_time',  to_jsonb('15:00:00'::text), 'Default property check-in time (HH:MM:SS)'),
      ('default_checkout_time', to_jsonb('10:00:00'::text), 'Default property check-out time (HH:MM:SS)')
    ON CONFLICT (key) DO UPDATE
      SET value = EXCLUDED.value, updated_at = now()
      WHERE app_settings.value IS DISTINCT FROM EXCLUDED.value
    RETURNING key, value
  LOOP
    RAISE NOTICE 'app_settings: % -> %', r.key, r.value;
  END LOOP;
END $$;
