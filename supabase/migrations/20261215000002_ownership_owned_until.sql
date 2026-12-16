-- Ownership costs can end on a date (the building was sold).
--
-- Adds one optional column to expense_buildings: owned_until, the last day the building was owned (inclusive).
-- Empty (NULL, the default) = still owned. The Compare page counts mortgage, insurance and property tax only up to
-- this date; periods entirely after it show $0 ownership costs. Revenue and expenses are not affected.
-- Set in Settings -> Ownership costs ("Owned until (sale date)"). Admins only, like the rest of expense_buildings
-- (its existing row level security covers the new column).
--
-- No row is changed: every building starts empty. Safe to run again.

ALTER TABLE expense_buildings
  ADD COLUMN IF NOT EXISTS owned_until DATE;

COMMENT ON COLUMN expense_buildings.owned_until IS 'Last day the building was owned (sale date, inclusive). NULL = still owned. Ownership costs on Compare stop after it.';
