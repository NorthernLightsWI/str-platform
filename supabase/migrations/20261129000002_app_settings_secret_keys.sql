-- ==========================================================
-- Restrict secret app_settings rows to admins
-- ==========================================================
-- "app_settings: auth read" lets every signed-in user read every row. This adds a
-- RESTRICTIVE policy (ANDed with it), so non-secret rows stay readable exactly as before.
-- The service role bypasses RLS, so server code and sync jobs are unaffected.

-- Matches by name so a secret added later is covered without another migration:
-- seam_api_key, pricelabs_api_key, resend_api_key, ownerrez_api_token,
-- seam_webhook_secret, sync_secret, cron_secret, *_password, *_credentials, ...
CREATE OR REPLACE FUNCTION app_setting_is_secret(setting_key TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT setting_key ~* '(secret|token|passw|credential|api[_-]?key|private[_-]?key|signing)'
      OR setting_key ~* '(^|[_-])key$';
$$;

-- Superseded by the policy below (added in 20261129000001).
DROP POLICY IF EXISTS "app_settings: webhook secret admin read" ON app_settings;

CREATE POLICY "app_settings: secret keys admin read" ON app_settings
  AS RESTRICTIVE FOR SELECT
  USING (NOT app_setting_is_secret(key) OR is_admin());
