-- ==========================================================
-- Booking overrides: per-booking flags set in the app
-- ==========================================================
-- A separate table so the OwnerRez sync (which upserts bookings) can never overwrite them.
-- First flag: is_long_term, a long-term tenant / lease that the Compare page leaves out of
-- revenue, nights, ADR, channel fees and occupancy unless "Include long-term tenants" is on.
-- Admins only, like expenses. A booking deleted from our database takes its override with it.

CREATE TABLE IF NOT EXISTS booking_overrides (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id   UUID         NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
  is_long_term BOOLEAN      NOT NULL DEFAULT false,
  note         TEXT,
  set_by       UUID         REFERENCES profiles(id) ON DELETE SET NULL,
  set_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

ALTER TABLE booking_overrides ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "booking_overrides: admin read"   ON booking_overrides;
DROP POLICY IF EXISTS "booking_overrides: admin insert" ON booking_overrides;
DROP POLICY IF EXISTS "booking_overrides: admin update" ON booking_overrides;
DROP POLICY IF EXISTS "booking_overrides: admin delete" ON booking_overrides;
CREATE POLICY "booking_overrides: admin read"   ON booking_overrides FOR SELECT USING (is_admin());
CREATE POLICY "booking_overrides: admin insert" ON booking_overrides FOR INSERT WITH CHECK (is_admin());
CREATE POLICY "booking_overrides: admin update" ON booking_overrides FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "booking_overrides: admin delete" ON booking_overrides FOR DELETE USING (is_admin());

REVOKE ALL ON booking_overrides FROM anon;

-- Same pattern as the other visible_* views (security_invoker, so the admin-only policies still apply):
-- overrides of bookings on hidden properties are left out.
CREATE OR REPLACE VIEW visible_booking_overrides
  WITH (security_invoker = true)
AS
  SELECT o.* FROM booking_overrides o
  JOIN bookings b   ON b.id = o.booking_id
  JOIN properties p ON p.id = b.property_id
  WHERE NOT p.is_hidden;

REVOKE ALL ON visible_booking_overrides FROM anon;
