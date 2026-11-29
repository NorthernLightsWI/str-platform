-- ==========================================================
-- Stop users changing their own role
-- ==========================================================
-- "profiles: own update" lets a signed-in user update every column of their own row,
-- including role. RLS cannot compare old and new values, so a trigger blocks role changes.
-- All other self-updates (full_name, avatar_url, ...) keep working.

-- SECURITY INVOKER on purpose: current_user must be the calling role, not the owner.
CREATE OR REPLACE FUNCTION public.guard_profile_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.role IS NOT DISTINCT FROM OLD.role THEN
    RETURN NEW;
  END IF;

  -- Server code using the service role key.
  IF current_user = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- The database owner in the SQL editor or a migration: no signed-in user behind the
  -- request. Not reachable through the API. Needed to recover if no admin is left.
  IF current_user IN ('postgres', 'supabase_admin') AND auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- A signed-in admin, judged by the role already stored (not the one being written).
  IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'admin') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Only an admin can change a role'
    USING ERRCODE = '42501';   -- insufficient_privilege
END;
$$;

DROP TRIGGER IF EXISTS guard_profile_role ON public.profiles;
CREATE TRIGGER guard_profile_role
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_role();

-- Until now a signed-in admin could only see and update their own row, so changing somebody
-- else's role silently matched nothing. Policies are ORed: own read/update are unchanged.
DROP POLICY IF EXISTS "profiles: admin read" ON public.profiles;
CREATE POLICY "profiles: admin read" ON public.profiles
  FOR SELECT TO authenticated USING (public.is_admin());

DROP POLICY IF EXISTS "profiles: admin update" ON public.profiles;
CREATE POLICY "profiles: admin update" ON public.profiles
  FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
