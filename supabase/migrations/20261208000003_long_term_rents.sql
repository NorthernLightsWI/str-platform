-- ==========================================================
-- Long-term rents (Morrison's long-term units), for the whole-building view on Compare
-- ==========================================================
-- One row per rent and date range; a rent change is a new row (end the old one, add the new one), so a unit can
-- have several rows over time. Entered in Settings -> Long-term rents. Left EMPTY here: the real rents are entered
-- in the app.
--   unit_label    a unit label only ("Long-term unit 1".."Long-term unit 9", or "Short-term unit"); no tenant names or
--                 other personal data (enforced by the CHECK below)
--   monthly_rent  the monthly rent; 0 = vacant for that stretch
--   start_date / end_date  both inclusive; end_date NULL = still running
-- Overlapping rows of the same unit are refused by the app (Settings) and, if one slips in, counted once by Compare.
-- Admins only, like property_expenses and ownership_costs.

CREATE TABLE IF NOT EXISTS long_term_rents (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  building      TEXT          NOT NULL REFERENCES expense_buildings(building) ON UPDATE CASCADE,
  unit_label    TEXT          NOT NULL CHECK (unit_label ~ '^(Long-term unit [1-9]|Short-term unit)$'),
  monthly_rent  NUMERIC(12,2) NOT NULL CHECK (monthly_rent >= 0),
  start_date    DATE          NOT NULL,
  end_date      DATE          CHECK (end_date IS NULL OR end_date >= start_date),
  note          TEXT          CHECK (note IS NULL OR length(note) <= 500),
  updated_by    UUID          REFERENCES profiles(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS long_term_rents_building_unit ON long_term_rents (building, unit_label, start_date);

ALTER TABLE long_term_rents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "long_term_rents: admin read"   ON long_term_rents;
DROP POLICY IF EXISTS "long_term_rents: admin insert" ON long_term_rents;
DROP POLICY IF EXISTS "long_term_rents: admin update" ON long_term_rents;
DROP POLICY IF EXISTS "long_term_rents: admin delete" ON long_term_rents;
CREATE POLICY "long_term_rents: admin read"   ON long_term_rents FOR SELECT USING (is_admin());
CREATE POLICY "long_term_rents: admin insert" ON long_term_rents FOR INSERT WITH CHECK (is_admin());
CREATE POLICY "long_term_rents: admin update" ON long_term_rents FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "long_term_rents: admin delete" ON long_term_rents FOR DELETE USING (is_admin());
REVOKE ALL ON long_term_rents FROM anon;

-- Same pattern as visible_ownership_costs: a building is left out only when every listing it maps to is hidden.
CREATE OR REPLACE VIEW visible_long_term_rents
  WITH (security_invoker = true)
AS
  SELECT r.* FROM long_term_rents r
  JOIN expense_buildings b ON b.building = r.building
  WHERE NOT COALESCE((
    SELECT bool_and(p.is_hidden) FROM properties p
    WHERE p.id IN (b.whole_property_id, b.upper_property_id, b.lower_property_id)
  ), false);
REVOKE ALL ON visible_long_term_rents FROM anon;
