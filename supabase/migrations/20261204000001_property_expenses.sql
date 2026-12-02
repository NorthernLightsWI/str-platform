-- ==========================================================
-- Property expenses (imported from the per-building spreadsheets) and the building -> listing mapping
--
-- Financial data: ADMINS ONLY, for reading and writing. Cleaners, maintenance and signed-out users see nothing.
-- Expenses are recorded per BUILDING (the spreadsheet's name, e.g. '1509 Oneida'), not per listing.
-- expense_buildings maps each building to the app's listings and holds the duplex split.
-- No app code reads these tables yet, so this can be applied at any time.
-- ==========================================================

-- ── Buildings ─────────────────────────────────────────────
-- A small table rather than app_settings: app_settings is readable by every signed-in user, holds one
-- global value per key, and cannot be a foreign key. Here each building is one row, the split is
-- checked (0-100, duplexes only) and the table is admin-only like the expenses.
CREATE TABLE IF NOT EXISTS expense_buildings (
  building          TEXT        PRIMARY KEY,                       -- the spreadsheet / CSV name
  kind              TEXT        NOT NULL CHECK (kind IN ('single', 'duplex')),
  -- single: the group root listing. duplex: one listing (group root) per unit.
  whole_property_id UUID        REFERENCES properties(id) ON DELETE SET NULL,
  upper_property_id UUID        REFERENCES properties(id) ON DELETE SET NULL,
  lower_property_id UUID        REFERENCES properties(id) ON DELETE SET NULL,
  -- Duplex only: Upper's share of costs that are not marked for one unit. Lower gets the rest.
  upper_split_pct   NUMERIC(5,2) CHECK (upper_split_pct BETWEEN 0 AND 100),
  -- The short-term rental's share of the building's shared costs (Morrison: 1 short-term unit of 4).
  -- Applies only to core costs in shared_categories; every other cost counts 100% against the short-term unit.
  short_term_share_pct NUMERIC(5,2) NOT NULL DEFAULT 100 CHECK (short_term_share_pct BETWEEN 0 AND 100),
  shared_categories    TEXT[]       NOT NULL DEFAULT ARRAY['Utilities', 'Snow', 'Lawn'],
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT expense_buildings_split_only_duplex CHECK (
    (kind = 'duplex' AND upper_split_pct IS NOT NULL AND whole_property_id IS NULL)
    OR (kind = 'single' AND upper_split_pct IS NULL AND upper_property_id IS NULL AND lower_property_id IS NULL)
  )
);

COMMENT ON COLUMN expense_buildings.upper_split_pct IS 'Duplex only: percent of shared (whole-building) costs allocated to Upper; Lower gets 100 minus this';
COMMENT ON COLUMN expense_buildings.short_term_share_pct IS 'Percent of core costs in shared_categories counted against the short-term rental (the rest belongs to long-term units). Other costs count 100%.';
COMMENT ON COLUMN expense_buildings.shared_categories IS 'Core categories the building shares with long-term units, counted at short_term_share_pct';

-- The mapping, by listing name (ids differ between databases). A missing listing leaves the id empty.
-- A group's main listing stands for the group: Morrison Weekly includes its Monthly child, and so on.
INSERT INTO expense_buildings (building, kind, whole_property_id, upper_property_id, lower_property_id, upper_split_pct, short_term_share_pct)
SELECT b.building, b.kind,
  (SELECT id FROM properties WHERE internal_name = b.whole LIMIT 1),
  (SELECT id FROM properties WHERE internal_name = b.upper LIMIT 1),
  (SELECT id FROM properties WHERE internal_name = b.lower LIMIT 1),
  b.split, b.share
FROM (VALUES
  ('312 Polonia',    'single', '312 Polonia',                    NULL,                   NULL,                   NULL::numeric, 100::numeric),
  ('2313 Jefferson', 'single', '2313 Jefferson',                 NULL,                   NULL,                   NULL,          100),
  -- 3 long-term units' costs are booked through the short-term unit
  ('309 Morrison',   'single', '309 Morrison (Unit 1) - Weekly', NULL,                   NULL,                   NULL,          25),
  ('1509 Oneida',    'duplex', NULL,                             '1509 Oneida (Upper)',  '1509 Oneida (Lower)',  50,            100),
  ('841 Lawrence',   'duplex', NULL,                             '843 Lawrence (Upper)', '841 Lawrence (Lower)', 50,            100)
) AS b(building, kind, whole, upper, lower, split, share)
ON CONFLICT (building) DO NOTHING;

-- ── Expenses ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS property_expenses (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  building      TEXT          NOT NULL REFERENCES expense_buildings(building) ON UPDATE CASCADE,
  expense_date  DATE          NOT NULL,
  vendor        TEXT,
  description   TEXT,
  amount        NUMERIC(12,2) NOT NULL,
  category      TEXT          NOT NULL,
  -- core counts in profit; additional is stored and shown but kept out of profit
  profit_group  TEXT          NOT NULL CHECK (profit_group IN ('core', 'additional')),
  -- whole = shared by the building (a duplex splits it by upper_split_pct); upper/lower = that unit only
  unit_scope    TEXT          NOT NULL DEFAULT 'whole' CHECK (unit_scope IN ('whole', 'upper', 'lower')),
  source_year   INTEGER,
  source_tab    TEXT,
  source_row    INTEGER,
  flag          TEXT,         -- a note, e.g. a corrected date with the original kept here
  -- sha256 of source year | tab | row | date | amount | description: re-running an import never duplicates
  import_key    TEXT          UNIQUE,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS property_expenses_building_date_idx ON property_expenses(building, expense_date);

-- ── Admin-only access ─────────────────────────────────────
ALTER TABLE expense_buildings ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_expenses ENABLE ROW LEVEL SECURITY;

CREATE POLICY "expense_buildings: admin read"   ON expense_buildings FOR SELECT USING (is_admin());
CREATE POLICY "expense_buildings: admin insert" ON expense_buildings FOR INSERT WITH CHECK (is_admin());
CREATE POLICY "expense_buildings: admin update" ON expense_buildings FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "expense_buildings: admin delete" ON expense_buildings FOR DELETE USING (is_admin());

CREATE POLICY "property_expenses: admin read"   ON property_expenses FOR SELECT USING (is_admin());
CREATE POLICY "property_expenses: admin insert" ON property_expenses FOR INSERT WITH CHECK (is_admin());
CREATE POLICY "property_expenses: admin update" ON property_expenses FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "property_expenses: admin delete" ON property_expenses FOR DELETE USING (is_admin());

-- Belt and braces: signed-out users get no table privileges at all.
REVOKE ALL ON expense_buildings, property_expenses FROM anon;

-- ── Visible view ──────────────────────────────────────────
-- Same pattern as the other visible_* views (security_invoker, so the admin-only policies still apply).
-- A building is left out only when every listing it maps to is hidden.
CREATE OR REPLACE VIEW visible_property_expenses
  WITH (security_invoker = true)
AS
  SELECT e.* FROM property_expenses e
  JOIN expense_buildings b ON b.building = e.building
  WHERE NOT COALESCE((
    SELECT bool_and(p.is_hidden) FROM properties p
    WHERE p.id IN (b.whole_property_id, b.upper_property_id, b.lower_property_id)
  ), false);

REVOKE ALL ON visible_property_expenses FROM anon;
