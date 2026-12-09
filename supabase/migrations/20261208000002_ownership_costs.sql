-- ==========================================================
-- Ownership costs per building and year (mortgage, insurance, property tax)
-- ==========================================================
-- Used by the Compare page for "Profit after ownership costs". Entered in Settings -> Ownership costs.
--   monthly_mortgage        the full monthly payment (principal + interest, + escrow when mortgage_includes_escrow)
--   annual_insurance        yearly insurance premium
--   annual_property_tax     yearly property tax
-- When mortgage_includes_escrow is true, insurance and tax are paid through the mortgage and are not added again.
-- NULL means "not entered" (shown as such); 0 means "none" (e.g. no mortgage).
-- Admins only, like property_expenses.
--
-- Pre-filled from the tax workbooks (insurance and property tax only; mortgage payments are left empty on purpose,
-- the workbooks only have interest). Inserted only where no row exists, so re-running never overwrites an edit.
--
-- Double counting: two 2024 Morrison "Taxes" payments (City of Appleton, $930.33 and $927.00) were imported as
-- expenses (Licenses & Taxes). They are part of the 2024 property tax entered here, so they are re-labelled
-- "Property Tax" and the Compare page leaves that category out of expense totals: the tax counts once, here.

CREATE TABLE IF NOT EXISTS ownership_costs (
  id                       UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  building                 TEXT          NOT NULL REFERENCES expense_buildings(building) ON UPDATE CASCADE,
  year                     INTEGER       NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  monthly_mortgage         NUMERIC(12,2) CHECK (monthly_mortgage    >= 0),
  mortgage_includes_escrow BOOLEAN       NOT NULL DEFAULT false,
  annual_insurance         NUMERIC(12,2) CHECK (annual_insurance    >= 0),
  annual_property_tax      NUMERIC(12,2) CHECK (annual_property_tax >= 0),
  source                   TEXT          NOT NULL DEFAULT 'entered',   -- 'tax workbook' (pre-filled) or 'entered'
  source_detail            TEXT,
  note                     TEXT,
  updated_by               UUID          REFERENCES profiles(id) ON DELETE SET NULL,
  updated_at               TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_at               TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (building, year)
);

ALTER TABLE ownership_costs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ownership_costs: admin read"   ON ownership_costs;
DROP POLICY IF EXISTS "ownership_costs: admin insert" ON ownership_costs;
DROP POLICY IF EXISTS "ownership_costs: admin update" ON ownership_costs;
DROP POLICY IF EXISTS "ownership_costs: admin delete" ON ownership_costs;
CREATE POLICY "ownership_costs: admin read"   ON ownership_costs FOR SELECT USING (is_admin());
CREATE POLICY "ownership_costs: admin insert" ON ownership_costs FOR INSERT WITH CHECK (is_admin());
CREATE POLICY "ownership_costs: admin update" ON ownership_costs FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "ownership_costs: admin delete" ON ownership_costs FOR DELETE USING (is_admin());
REVOKE ALL ON ownership_costs FROM anon;

-- Same pattern as visible_property_expenses: a building is left out only when every listing it maps to is hidden.
CREATE OR REPLACE VIEW visible_ownership_costs
  WITH (security_invoker = true)
AS
  SELECT o.* FROM ownership_costs o
  JOIN expense_buildings b ON b.building = o.building
  WHERE NOT COALESCE((
    SELECT bool_and(p.is_hidden) FROM properties p
    WHERE p.id IN (b.whole_property_id, b.upper_property_id, b.lower_property_id)
  ), false);
REVOKE ALL ON visible_ownership_costs FROM anon;

-- ── Pre-fill from the tax workbooks (Timber Investments - TaxInfo<year>.xlsx, top of each property tab) ──
INSERT INTO ownership_costs (building, year, annual_insurance, annual_property_tax, source, source_detail, note)
SELECT v.building, v.year, v.ins, v.tax, 'tax workbook', v.detail, v.note
FROM (VALUES
  ('312 Polonia',    2024,  712.00, 1618.43, 'TaxInfo2024 312 Polonia D4, D5',    NULL),
  ('312 Polonia',    2025,  741.42, 1651.31, 'TaxInfo2025 312 Polonia D4, D5',    NULL),
  ('312 Polonia',    2026,  741.42, 1651.31, 'TaxInfo2026 312 Polonia D4, D5',    'Same as 2025 in the workbook (probably carried forward): confirm the 2026 figures.'),
  ('2313 Jefferson', 2024,  428.30, 1322.87, 'TaxInfo2024 2313 Jefferson D4, D5', NULL),
  ('2313 Jefferson', 2025,  612.96, 1692.16, 'TaxInfo2025 2313 Jefferson D4, D5', NULL),
  ('2313 Jefferson', 2026,  612.96, 1692.16, 'TaxInfo2026 2313 Jefferson D4, D5', 'Same as 2025 in the workbook (probably carried forward): confirm the 2026 figures.'),
  ('1509 Oneida',    2024,  619.00, 1674.12, 'TaxInfo2024 1509 Onieda D4, D5',    NULL),
  ('1509 Oneida',    2025,  751.00, 1774.58, 'TaxInfo2025 1509 Onieda D4, D5',    NULL),
  ('1509 Oneida',    2026,  751.00, 1774.58, 'TaxInfo2026 1509 Onieda D4, D5',    'Same as 2025 in the workbook (probably carried forward): confirm the 2026 figures.'),
  ('309 Morrison',   2024, 1483.00, 3594.09, 'TaxInfo2024 309 Morrison D3, D6',   'Whole 4-unit building. Includes the two 2024 tax payments that were also imported as expenses ($930.33 + $927.00); those are re-labelled Property Tax and left out of Compare expense totals.'),
  ('309 Morrison',   2025, 1650.00, 3717.83, 'TaxInfo2025 309 Morrison D3, D4',   'Whole 4-unit building.'),
  ('309 Morrison',   2026, 1650.00, 3717.83, 'TaxInfo2026 309 Morrison D3, D4',   'Whole 4-unit building. Same as 2025 in the workbook (probably carried forward): confirm the 2026 figures.'),
  ('841 Lawrence',   2024,    NULL,    NULL, 'TaxInfo2024 (remodel year)',        'No rental figures in the 2024 workbook (remodel sheet only): enter if needed.'),
  ('841 Lawrence',   2025,  962.04, 2867.35, 'TaxInfo2025 841 Lawrence D4, D5',   NULL),
  ('841 Lawrence',   2026,  962.04, 2867.35, 'TaxInfo2026 841 Lawrence D4, D5',   'Same as 2025 in the workbook (probably carried forward): confirm the 2026 figures.')
) AS v(building, year, ins, tax, detail, note)
WHERE EXISTS (SELECT 1 FROM expense_buildings b WHERE b.building = v.building)
ON CONFLICT (building, year) DO NOTHING;

-- ── The two Morrison 2024 tax payments: counted once, in ownership costs ──
UPDATE property_expenses
   SET category = 'Property Tax',
       flag     = concat_ws('; ', flag, 'Re-labelled Property Tax: counted in ownership costs (2024 property tax), left out of Compare expense totals')
 WHERE building = '309 Morrison' AND source_year = 2024 AND source_tab = '309 Morrison'
   AND ((source_row = 35 AND amount = 930.33) OR (source_row = 38 AND amount = 927.00))
   AND category = 'Licenses & Taxes';
