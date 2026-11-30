-- Read-only. Run in the Supabase SQL editor after migration 20261129000004.
-- One result: who can read the pg_net tables (expected on Supabase: readable, see the migration),
-- the thermostat- jobs, the last 20 runs of each, and the last 20
-- pg_net responses (200 = worked, 401 = the Vault and Vercel secrets differ, 500 = see Vercel logs).
-- "succeeded" for a run only means the request was queued; the response shows what the app answered.

SELECT section, name, at, status, detail
FROM (
  SELECT 0 AS ord, '0 access' AS section, t.rel AS name, NULL::timestamptz AS at,
         CASE WHEN has_table_privilege('anon', t.rel, 'SELECT') OR has_table_privilege('authenticated', t.rel, 'SELECT')
              THEN 'readable' ELSE 'revoked' END AS status,
         'SELECT by anon/authenticated (neither can log in, and schema net is not in the API)' AS detail
  FROM (VALUES ('net.http_request_queue'), ('net._http_response')) AS t(rel)

  UNION ALL

  SELECT 1, '1 job', j.jobname, NULL,
         CASE WHEN j.active THEN 'active' ELSE 'paused' END,
         j.schedule || '  ' || j.command
  FROM cron.job j
  WHERE j.jobname LIKE 'thermostat-%'

  UNION ALL

  SELECT 2, '2 run', r.jobname, r.start_time, r.status, r.return_message
  FROM (
    SELECT j.jobname, d.start_time, d.status, d.return_message,
           row_number() OVER (PARTITION BY j.jobname ORDER BY d.start_time DESC) AS n
    FROM cron.job_run_details d
    JOIN cron.job j ON j.jobid = d.jobid
    WHERE j.jobname LIKE 'thermostat-%'
  ) r
  WHERE r.n <= 20

  UNION ALL

  SELECT 3, '3 response', 'request ' || p.id, p.created,
         coalesce(p.status_code::text, CASE WHEN p.timed_out THEN 'timed out' ELSE 'no answer' END),
         coalesce(p.error_msg, left(p.content, 200))
  FROM (SELECT * FROM net._http_response ORDER BY created DESC LIMIT 20) p
) s
ORDER BY ord, CASE WHEN ord = 3 THEN NULL ELSE name END, at DESC;
