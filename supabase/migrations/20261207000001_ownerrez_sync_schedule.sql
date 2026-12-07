-- ==========================================================
-- OwnerRez sync every 30 minutes (pg_cron + pg_net)
-- ==========================================================
-- The same signed call as the thermostat-* jobs (20261129000004_thermostat_scheduler.sql): the
-- request carries a timestamp and HMAC-SHA256 of "<timestamp>.<path>" made with the Vault secret
-- "thermostat_cron_secret"; the secret itself never appears in a request, queue or log.
-- The daily Vercel cron in vercel.json stays as a backup.
--
-- (a) sync_log: a run that finds another run in progress is recorded as 'skipped'
-- (b) at most one 'full' (OwnerRez) sync can be 'running' at a time (the app abandons one after 10 minutes)
-- (c) the request helper may also call /api/sync/ownerrez
-- (d) job "ownerrez-sync" at :12 and :42 UTC, a few minutes before the thermostat reconcile at :15 and :45
--
-- Rollback (SQL editor):
--   SELECT cron.unschedule('ownerrez-sync');
--   (the helper keeps allowing the path; that is harmless without the job)

-- ── (a) 'skipped' status ──────────────────────────────────
DO $$
DECLARE
  c TEXT;
BEGIN
  FOR c IN
    SELECT con.conname FROM pg_constraint con
    WHERE con.conrelid = 'public.sync_log'::regclass AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.sync_log DROP CONSTRAINT %I', c);
  END LOOP;
END;
$$;

ALTER TABLE public.sync_log
  ADD CONSTRAINT sync_log_status_check CHECK (status IN ('pending', 'running', 'success', 'error', 'skipped'));

-- ── (b) one running OwnerRez sync ─────────────────────────
-- Rows left 'running' by a run that never finished would block the index; close them first.
UPDATE public.sync_log
   SET status = 'error', error_message = 'abandoned: never finished', completed_at = coalesce(completed_at, now())
 WHERE sync_type = 'full' AND status = 'running';

CREATE UNIQUE INDEX IF NOT EXISTS sync_log_one_running_ownerrez
  ON public.sync_log (sync_type)
  WHERE sync_type = 'full' AND status = 'running';

-- ── (c) request helper: same as before, plus /api/sync/ownerrez ──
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
    '/api/thermostats/cleanup',
    '/api/sync/ownerrez'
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

-- ── (d) the job ───────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ownerrez-sync') THEN
    PERFORM cron.schedule('ownerrez-sync', '12,42 * * * *', 'SELECT thermostat_private.call_endpoint(''/api/sync/ownerrez'')');
  END IF;
END;
$$;
