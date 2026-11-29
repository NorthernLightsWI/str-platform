-- Read-only audit. Run in the Supabase SQL editor.
-- Lists (1) every auth user with no row in profiles and (2) every profile with a null role.
-- Why it matters: the app falls back to role "admin" in both cases (role ?? "admin").
-- No rows returned = nothing to fix.

SELECT
  'auth user without profile' AS issue,
  u.id                        AS user_id,
  u.email::text               AS email,
  u.created_at,
  u.last_sign_in_at
FROM auth.users u
LEFT JOIN public.profiles p ON p.id = u.id
WHERE p.id IS NULL

UNION ALL

SELECT
  'profile with null role'    AS issue,
  p.id                        AS user_id,
  p.email::text               AS email,
  p.created_at,
  u.last_sign_in_at
FROM public.profiles p
LEFT JOIN auth.users u ON u.id = p.id
WHERE p.role IS NULL

ORDER BY issue, created_at;
