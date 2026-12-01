-- ==========================================================
-- Recurring maintenance: due dates, completion history, undo
-- Apply BEFORE deploying the matching app code. The code deployed before it keeps working.
-- ==========================================================

-- ── No item without a due date ────────────────────────────
UPDATE recurring_maintenance
SET next_due_date = COALESCE(last_completed_date, (now() AT TIME ZONE 'America/Chicago')::date) + interval_days
WHERE next_due_date IS NULL;

CREATE OR REPLACE FUNCTION fill_recurring_due_date()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.next_due_date IS NULL THEN
    NEW.next_due_date := COALESCE(NEW.last_completed_date, (now() AT TIME ZONE 'America/Chicago')::date) + NEW.interval_days;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS fill_recurring_due_date ON recurring_maintenance;
CREATE TRIGGER fill_recurring_due_date
  BEFORE INSERT OR UPDATE ON recurring_maintenance
  FOR EACH ROW EXECUTE FUNCTION fill_recurring_due_date();

ALTER TABLE recurring_maintenance ALTER COLUMN next_due_date SET NOT NULL;

-- ── History ───────────────────────────────────────────────
-- previous_* and interval_days are what undo needs. Deleting an item keeps its history.
CREATE TABLE IF NOT EXISTS recurring_maintenance_history (
  id                          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  recurring_id                UUID        REFERENCES recurring_maintenance(id) ON DELETE SET NULL,
  property_id                 UUID        NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  item_name                   TEXT        NOT NULL,
  completed_on                DATE        NOT NULL,
  completed_by                TEXT,
  notes                       TEXT,
  interval_days               INTEGER     NOT NULL,
  previous_last_completed_date DATE,
  previous_last_completed_by  TEXT,
  previous_next_due_date      DATE        NOT NULL,
  previous_filter_size        TEXT,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recurring_maintenance_history_recurring_id_idx ON recurring_maintenance_history(recurring_id, created_at DESC);
CREATE INDEX IF NOT EXISTS recurring_maintenance_history_property_id_idx  ON recurring_maintenance_history(property_id);

ALTER TABLE recurring_maintenance_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY "auth users can read recurring_maintenance_history"
  ON recurring_maintenance_history FOR SELECT
  USING (auth.uid() IS NOT NULL);

CREATE POLICY "admin cleaner can write recurring_maintenance_history"
  ON recurring_maintenance_history FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM profiles
      WHERE id = auth.uid() AND role IN ('admin','cleaner')
    )
  );

CREATE OR REPLACE VIEW visible_recurring_maintenance_history
  WITH (security_invoker = true)
AS
  SELECT h.* FROM recurring_maintenance_history h
  JOIN properties p ON p.id = h.property_id
  WHERE NOT p.is_hidden;

-- ── Complete / undo / interval ────────────────────────────
-- One transaction each, with the row locked, so a date and its history can never disagree.
-- Called by server actions with the service role, after they check the caller's role.

CREATE OR REPLACE FUNCTION complete_recurring_item(
  p_id UUID, p_on DATE, p_by TEXT, p_notes TEXT DEFAULT NULL, p_filter_size TEXT DEFAULT NULL
)
RETURNS recurring_maintenance
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  r recurring_maintenance;
BEGIN
  SELECT * INTO r FROM recurring_maintenance WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;
  IF p_on IS NULL OR p_on > (now() AT TIME ZONE 'America/Chicago')::date THEN
    RAISE EXCEPTION 'The completion date cannot be in the future';
  END IF;

  INSERT INTO recurring_maintenance_history (
    recurring_id, property_id, item_name, completed_on, completed_by, notes, interval_days,
    previous_last_completed_date, previous_last_completed_by, previous_next_due_date, previous_filter_size, created_at
  ) VALUES (
    r.id, r.property_id, r.item_name, p_on, p_by, p_notes, r.interval_days,
    r.last_completed_date, r.last_completed_by, r.next_due_date, r.filter_size, clock_timestamp()
  );

  -- Recording an older completion must not move the dates back.
  IF r.last_completed_date IS NULL OR p_on >= r.last_completed_date THEN
    r.last_completed_date := p_on;
    r.last_completed_by   := p_by;
    r.next_due_date       := p_on + r.interval_days;
  END IF;

  UPDATE recurring_maintenance SET
    last_completed_date = r.last_completed_date,
    last_completed_by   = r.last_completed_by,
    next_due_date       = r.next_due_date,
    filter_size         = COALESCE(p_filter_size, filter_size),
    updated_at          = now()
  WHERE id = p_id
  RETURNING * INTO r;
  RETURN r;
END;
$$;

-- Only the most recent completion. The caller names it, so a second click cannot undo another one.
CREATE OR REPLACE FUNCTION undo_recurring_completion(p_id UUID, p_history_id UUID)
RETURNS recurring_maintenance
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  r recurring_maintenance;
  h recurring_maintenance_history;
BEGIN
  SELECT * INTO r FROM recurring_maintenance WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;

  SELECT * INTO h FROM recurring_maintenance_history
  WHERE recurring_id = p_id ORDER BY created_at DESC, id DESC LIMIT 1;
  IF NOT FOUND OR h.id <> p_history_id THEN
    RAISE EXCEPTION 'Only the most recent completion can be undone';
  END IF;

  UPDATE recurring_maintenance SET
    last_completed_date = h.previous_last_completed_date,
    last_completed_by   = h.previous_last_completed_by,
    -- If the interval was changed since, the restored date follows the new one.
    next_due_date       = h.previous_next_due_date + (r.interval_days - h.interval_days),
    filter_size         = h.previous_filter_size,
    updated_at          = now()
  WHERE id = p_id
  RETURNING * INTO r;

  DELETE FROM recurring_maintenance_history WHERE id = h.id;
  RETURN r;
END;
$$;

CREATE OR REPLACE FUNCTION set_recurring_interval(p_id UUID, p_days INTEGER)
RETURNS recurring_maintenance
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  r recurring_maintenance;
BEGIN
  IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650 THEN
    RAISE EXCEPTION 'The interval must be between 1 and 3650 days';
  END IF;
  UPDATE recurring_maintenance SET
    next_due_date = next_due_date + (p_days - interval_days),
    interval_days = p_days,
    updated_at    = now()
  WHERE id = p_id
  RETURNING * INTO r;
  IF NOT FOUND THEN RAISE EXCEPTION 'Item not found'; END IF;
  RETURN r;
END;
$$;

REVOKE ALL ON FUNCTION complete_recurring_item(UUID, DATE, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION undo_recurring_completion(UUID, UUID)                FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION set_recurring_interval(UUID, INTEGER)                FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION complete_recurring_item(UUID, DATE, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION undo_recurring_completion(UUID, UUID)                TO service_role;
GRANT EXECUTE ON FUNCTION set_recurring_interval(UUID, INTEGER)                TO service_role;

-- ── Setting ───────────────────────────────────────────────
INSERT INTO app_settings (key, value, description)
VALUES ('recurring_overdue_grace_days', to_jsonb(14), 'Recurring maintenance: days overdue before an item gets the stronger overdue label')
ON CONFLICT (key) DO NOTHING;
