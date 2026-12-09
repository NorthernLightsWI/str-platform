-- ==========================================================
-- Task permissions: admins everything; cleaners and maintenance only their own assigned tasks
-- ==========================================================
-- Before: every signed-in user could read every task, and admins AND cleaners could insert, update and delete any task.
-- After:
--   admins                   read, create, edit and delete every task (unchanged)
--   cleaners and maintenance read the tasks assigned to them (tasks.assigned_to = their id) and change their status;
--                            they cannot read other tasks (unassigned = admin-only), create, delete, reassign or edit
--                            anything else on a task (a trigger allows only status and completed_at)
--   no profile / unknown role nothing (is_admin() is false and no task can be assigned to them: assigned_to -> profiles)
-- The service role (server actions, which check the same rules in app/actions/tasks.ts) is not affected.
-- Existing tasks get assigned_to NULL, so they stay admin-only: nothing changes for the admin.
-- cleaning_records already has the matching rules (read and update own or admin; insert and delete admin) and is unchanged.

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES profiles(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS tasks_assigned_to_idx ON tasks(assigned_to);

DROP POLICY IF EXISTS "Auth users can read tasks"         ON tasks;
DROP POLICY IF EXISTS "Admin and cleaner can write tasks" ON tasks;
DROP POLICY IF EXISTS "tasks: admin all"                  ON tasks;
DROP POLICY IF EXISTS "tasks: assignee read"              ON tasks;
DROP POLICY IF EXISTS "tasks: assignee update"            ON tasks;

CREATE POLICY "tasks: admin all"       ON tasks FOR ALL    USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "tasks: assignee read"   ON tasks FOR SELECT USING (auth.uid() IS NOT NULL AND assigned_to = auth.uid());
CREATE POLICY "tasks: assignee update" ON tasks FOR UPDATE USING (auth.uid() IS NOT NULL AND assigned_to = auth.uid())
                                                          WITH CHECK (auth.uid() IS NOT NULL AND assigned_to = auth.uid());

-- An assignee may change only status and completed_at (updated_at is set by its own trigger). Applies to signed-in
-- API callers who are not admins; the service role and the SQL editor (no auth.uid()) are not limited by it.
CREATE OR REPLACE FUNCTION guard_task_assignee_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT is_admin() THEN
    IF (NEW.id, NEW.property_id, NEW.recommendation_id, NEW.title, NEW.description, NEW.priority,
        NEW.estimated_revenue_impact, NEW.due_date, NEW.created_by, NEW.assigned_to, NEW.created_at)
       IS DISTINCT FROM
       (OLD.id, OLD.property_id, OLD.recommendation_id, OLD.title, OLD.description, OLD.priority,
        OLD.estimated_revenue_impact, OLD.due_date, OLD.created_by, OLD.assigned_to, OLD.created_at) THEN
      RAISE EXCEPTION 'Only an admin can change a task other than its status' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION guard_task_assignee_update() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS guard_task_assignee_update ON tasks;
CREATE TRIGGER guard_task_assignee_update BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION guard_task_assignee_update();

-- visible_tasks selects t.*: re-create it so it includes the new column (same definition otherwise).
CREATE OR REPLACE VIEW visible_tasks
  WITH (security_invoker = true)
AS
  SELECT t.* FROM tasks t
  JOIN properties p ON p.id = t.property_id
  WHERE NOT p.is_hidden;
