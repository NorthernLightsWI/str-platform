-- ==========================================================
-- Bookings: booking type and the OwnerRez money breakdown, for history and year-over-year comparisons
-- Apply BEFORE deploying the matching sync code (the new sync writes these columns).
-- The code deployed before it keeps working: every new column is nullable and nothing is renamed.
-- ==========================================================

ALTER TABLE bookings
  -- 'booking' = guest stay, 'owner' = owner stay (never revenue). Blocks and holds are not imported.
  ADD COLUMN IF NOT EXISTS booking_type   TEXT          CHECK (booking_type IN ('booking', 'owner')),
  -- OwnerRez total_host_fees (channel and processing fees charged to the host)
  ADD COLUMN IF NOT EXISTS host_fees      NUMERIC(10,2),
  -- Sum of tax line items
  ADD COLUMN IF NOT EXISTS tax_total      NUMERIC(10,2),
  -- Every line item that is neither rent, tax nor cleaning (pets, extra guests, damage, cancellation fees...)
  ADD COLUMN IF NOT EXISTS other_fees     NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS total_paid     NUMERIC(10,2),
  ADD COLUMN IF NOT EXISTS total_refunded NUMERIC(10,2),
  -- Cancelled bookings only: what the guest paid and was not refunded, never below 0
  ADD COLUMN IF NOT EXISTS kept_revenue   NUMERIC(10,2) CHECK (kept_revenue >= 0),
  -- The raw OwnerRez line items, as received
  ADD COLUMN IF NOT EXISTS charges        JSONB;

-- cleaning_fee already exists (initial schema, never filled until now); the sync starts filling it.
COMMENT ON COLUMN bookings.cleaning_fee IS 'Sum of cleaning line items from OwnerRez';
COMMENT ON COLUMN bookings.booking_type IS 'booking = guest stay, owner = owner stay (exclude from revenue)';
COMMENT ON COLUMN bookings.kept_revenue IS 'Cancelled bookings only: total_paid - total_refunded, never below 0';

-- The view was created with b.*, which Postgres expands once, so it must be recreated to show the new columns.
-- Same definition and pattern as 20261104000001_property_is_hidden.sql; the new columns come last.
CREATE OR REPLACE VIEW visible_bookings
  WITH (security_invoker = true)
AS
  SELECT b.* FROM bookings b
  JOIN properties p ON p.id = b.property_id
  WHERE NOT p.is_hidden;
