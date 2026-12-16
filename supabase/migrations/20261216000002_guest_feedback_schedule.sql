-- ==========================================================
-- Guest feedback scan every 30 minutes (pg_cron + pg_net)
-- ==========================================================
-- The same signed call as the ownerrez-sync and thermostat-* jobs: the request carries a timestamp and
-- HMAC-SHA256 of "<timestamp>.<path>" made with the Vault secret "thermostat_cron_secret"; the secret itself never
-- appears in a request, queue or log. The route (app/api/guest-feedback/scan) does nothing while the kill switch
-- guest_feedback_scan_state.enabled is false (the default), so this job is harmless until an admin turns it on.
--
-- (a) the request helper may also call /api/guest-feedback/scan (the existing paths are unchanged)
-- (b) job "guest-feedback-scan" at :20 and :50 UTC (ownerrez-sync runs at :12 and :42)
--
-- sync_log needs no change: sync_type is free text, 'running' / 'success' / 'error' / 'skipped' are allowed, and the
-- one-running-scan index came with 20261216000001_guest_feedback.sql.
--
-- Rollback (SQL editor):
--   SELECT cron.unschedule('guest-feedback-scan');
--   (the helper keeps allowing the path; that is harmless without the job)

-- ── (a) request helper: same as 20261207000001_ownerrez_sync_schedule.sql, plus /api/guest-feedback/scan ──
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
    '/api/sync/ownerrez',
    '/api/guest-feedback/scan'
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

-- ── (b) the job (created once; an edited schedule is left alone) ──
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'guest-feedback-scan') THEN
    PERFORM cron.schedule('guest-feedback-scan', '20,50 * * * *', 'SELECT thermostat_private.call_endpoint(''/api/guest-feedback/scan'')');
  END IF;
END;
$$;
