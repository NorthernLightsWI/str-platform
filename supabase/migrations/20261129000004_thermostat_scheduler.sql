-- ==========================================================
-- Thermostat scheduler: pg_cron + pg_net
-- ==========================================================
-- Calls the thermostat endpoints on https://fcch-str.vercel.app with a signed request.
-- BEFORE applying: create the Vault secret "thermostat_cron_secret" and set the same value as
-- THERMOSTAT_CRON_SECRET in Vercel. Until both exist the jobs run but every call is refused.
--
-- Nothing here turns automation, polling or email on. Those stay behind their own settings.

CREATE EXTENSION IF NOT EXISTS pg_cron        WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net         WITH SCHEMA extensions;   -- its objects live in schema net
CREATE EXTENSION IF NOT EXISTS pgcrypto       WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;

-- ── Request helper ────────────────────────────────────────
-- In its own schema: not exposed by the API, and nobody but the owner may use it.
CREATE SCHEMA IF NOT EXISTS thermostat_private;
REVOKE ALL ON SCHEMA thermostat_private FROM PUBLIC, anon, authenticated, service_role;

-- Signs "<timestamp>.<path>" (see lib/thermostat/endpoint-auth.ts) and queues the request.
-- The secret is read from Vault and never leaves this function; the queue only ever holds a
-- signature that the app refuses after two minutes.
CREATE OR REPLACE FUNCTION thermostat_private.call_endpoint(p_path TEXT)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_secret    TEXT;
  v_timestamp TEXT;
  v_signature TEXT;
BEGIN
  IF p_path NOT IN (
    '/api/thermostats/reconcile',
    '/api/thermostats/alerts-evaluate',
    '/api/thermostats/poll',
    '/api/thermostats/cleanup'
  ) THEN
    RAISE EXCEPTION 'thermostat scheduler: path not allowed';
  END IF;

  SELECT btrim(s.decrypted_secret, E' \t\r\n') INTO v_secret
  FROM vault.decrypted_secrets s
  WHERE s.name = 'thermostat_cron_secret';

  IF v_secret IS NULL OR length(v_secret) < 32 THEN
    RAISE EXCEPTION 'thermostat scheduler: Vault secret thermostat_cron_secret is missing or shorter than 32 characters';
  END IF;

  v_timestamp := floor(extract(epoch FROM clock_timestamp()))::bigint::text;
  v_signature := encode(extensions.hmac(v_timestamp || '.' || p_path, v_secret, 'sha256'), 'hex');

  RETURN net.http_post(
    url                  := 'https://fcch-str.vercel.app' || p_path,
    body                 := '{}'::jsonb,
    params               := '{}'::jsonb,
    headers              := jsonb_build_object(
                              'Content-Type',           'application/json',
                              'x-thermostat-timestamp', v_timestamp,
                              'x-thermostat-signature', v_signature),
    timeout_milliseconds := 60000
  );
END;
$$;

REVOKE ALL ON FUNCTION thermostat_private.call_endpoint(TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- ── pg_net tables ─────────────────────────────────────────
-- pg_net grants its tables to PUBLIC. On Supabase they belong to supabase_admin, so the role that
-- runs migrations cannot revoke that (Postgres only warns), and Supabase does not support it.
-- So: revoke where it is really possible, granting what pg_net and Database Webhooks need first,
-- and otherwise say clearly that it was not done. What limits the exposure either way: schema net
-- is not part of the API, anon/authenticated cannot log in to the database, the queue holds only a
-- two-minute signature, and scheduled responses hold only counts.
DO $$
DECLARE
  v_rel   TEXT;
  v_role  TEXT;
  v_owner OID;
  v_open  TEXT[] := '{}';
BEGIN
  FOREACH v_rel IN ARRAY ARRAY['net.http_request_queue', 'net._http_response'] LOOP
    SELECT relowner INTO v_owner FROM pg_class WHERE oid = to_regclass(v_rel);
    IF v_owner IS NULL THEN
      RAISE EXCEPTION 'thermostat scheduler: % does not exist', v_rel;
    END IF;

    IF pg_has_role(current_user, v_owner, 'USAGE') THEN
      FOREACH v_role IN ARRAY ARRAY['postgres', 'service_role', 'supabase_functions_admin'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
          EXECUTE format('GRANT ALL ON %s TO %I', v_rel, v_role);
        END IF;
      END LOOP;
      EXECUTE format('REVOKE ALL ON %s FROM PUBLIC, anon, authenticated', v_rel);
    END IF;

    IF has_table_privilege('anon', v_rel, 'SELECT') OR has_table_privilege('authenticated', v_rel, 'SELECT') THEN
      v_open := v_open || v_rel;
    END IF;
  END LOOP;

  IF cardinality(v_open) > 0 THEN
    RAISE WARNING 'thermostat scheduler: anon/authenticated still have SELECT on % (owned by %, cannot be revoked by %). See the comment in this migration.',
      array_to_string(v_open, ', '), v_owner::regrole, current_user;
  END IF;
END;
$$;

-- ── Jobs ──────────────────────────────────────────────────
-- Created only if missing. Minutes are staggered so the jobs do not start together. Times are UTC.
DO $$
DECLARE
  j RECORD;
BEGIN
  FOR j IN
    SELECT * FROM (VALUES
      ('thermostat-reconcile',       '*/15 * * * *',   '/api/thermostats/reconcile'),
      ('thermostat-alerts-evaluate', '3-59/10 * * * *', '/api/thermostats/alerts-evaluate'),
      ('thermostat-poll',            '7,37 * * * *',   '/api/thermostats/poll'),
      ('thermostat-cleanup',         '20 9 * * *',     '/api/thermostats/cleanup')
    ) AS t(name, schedule, path)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = j.name) THEN
      PERFORM cron.schedule(j.name, j.schedule, format('SELECT thermostat_private.call_endpoint(%L)', j.path));
    END IF;
  END LOOP;
END;
$$;

-- ── Rollback ──────────────────────────────────────────────
-- Stops everything. Run in the SQL editor; leaves the extensions and the Vault secret in place.
--
-- SELECT cron.unschedule(jobname) FROM cron.job WHERE jobname LIKE 'thermostat-%';
-- DROP FUNCTION IF EXISTS thermostat_private.call_endpoint(TEXT);
-- DROP SCHEMA IF EXISTS thermostat_private;
