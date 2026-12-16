-- ==========================================================
-- Guest feedback scan: state and proposals (stage 1: tables only)
-- ==========================================================
-- A scheduled scan (stage 2) reads guest messages from OwnerRez (GET only) and asks an AI whether a guest reported
-- a maintenance problem or suggested an upgrade. What it finds becomes a PROPOSAL an admin approves or dismisses.
--
-- Stored here: ids, dates, counts and a short note written by the AI. NEVER message text, guest names, emails or
-- phone numbers. The note is limited to 200 characters and refused if it looks like an email or phone number.
--
--   guest_feedback_scan_state   one row: the kill switch (enabled, default OFF), last run / last success, AI calls today
--   guest_feedback_thread_state one row per OwnerRez thread: the last message already scanned (id and date)
--   guest_feedback_proposals    the proposals; unique on source_message_id, so a message is never proposed twice
--
-- Admins only (row level security with is_admin(), like the other admin tables). No visible_* views. The scan runs
-- with the service role, which bypasses RLS. Nothing is created in OwnerRez, and no cron job is added here.
-- Safe to run again.

-- ── Scan state: a single row ──
CREATE TABLE IF NOT EXISTS guest_feedback_scan_state (
  id               BOOLEAN      PRIMARY KEY DEFAULT true CHECK (id),         -- only one row can exist
  enabled          BOOLEAN      NOT NULL DEFAULT false,                       -- kill switch: the scan does nothing while false
  last_run_at      TIMESTAMPTZ,
  last_success_at  TIMESTAMPTZ,
  ai_calls_date    DATE,                                                      -- the day ai_calls_today counts (America/Chicago)
  ai_calls_today   INTEGER      NOT NULL DEFAULT 0 CHECK (ai_calls_today >= 0),
  ai_daily_cap     INTEGER      NOT NULL DEFAULT 50 CHECK (ai_daily_cap BETWEEN 0 AND 1000),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);
INSERT INTO guest_feedback_scan_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

-- ── Per-thread seen state ──
CREATE TABLE IF NOT EXISTS guest_feedback_thread_state (
  thread_id              BIGINT       PRIMARY KEY,                            -- OwnerRez thread id
  last_message_id        BIGINT,                                              -- newest message already scanned
  last_message_date_utc  TIMESTAMPTZ,
  updated_at             TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ── Proposals ──
CREATE TABLE IF NOT EXISTS guest_feedback_proposals (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id        UUID         NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  category           TEXT         NOT NULL CHECK (category IN ('maintenance', 'upgrade', 'other')),
  note               TEXT         NOT NULL,
  source_thread_id   BIGINT       NOT NULL,                                   -- OwnerRez ids, to find the message in OwnerRez
  source_message_id  BIGINT       NOT NULL,
  message_date       TIMESTAMPTZ  NOT NULL,
  status             TEXT         NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'approved', 'dismissed')),
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT now(),
  reviewed_at        TIMESTAMPTZ,
  CONSTRAINT guest_feedback_proposals_one_per_message UNIQUE (source_message_id),
  CONSTRAINT guest_feedback_proposals_note_length CHECK (char_length(btrim(note)) BETWEEN 1 AND 200),
  -- A last line of defence: the scan already redacts, but a note that looks like an email or phone number is refused.
  CONSTRAINT guest_feedback_proposals_note_no_contact CHECK (
        note !~* '[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}'
    AND note !~  '\d{3}[\s.()-]*\d{3}[\s.-]*\d{4}'
  ),
  CONSTRAINT guest_feedback_proposals_reviewed CHECK ((status = 'new') = (reviewed_at IS NULL))
);
CREATE INDEX IF NOT EXISTS guest_feedback_proposals_status_property ON guest_feedback_proposals (status, property_id, message_date DESC);

-- ── Admins only ──
ALTER TABLE guest_feedback_scan_state   ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_feedback_thread_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_feedback_proposals    ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "guest_feedback_scan_state: admin read"   ON guest_feedback_scan_state;
DROP POLICY IF EXISTS "guest_feedback_scan_state: admin update" ON guest_feedback_scan_state;
CREATE POLICY "guest_feedback_scan_state: admin read"   ON guest_feedback_scan_state FOR SELECT USING (is_admin());
CREATE POLICY "guest_feedback_scan_state: admin update" ON guest_feedback_scan_state FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
-- No insert or delete policy: the single row is created above and never removed.

DROP POLICY IF EXISTS "guest_feedback_thread_state: admin read" ON guest_feedback_thread_state;
CREATE POLICY "guest_feedback_thread_state: admin read" ON guest_feedback_thread_state FOR SELECT USING (is_admin());
-- Written only by the scan (service role).

DROP POLICY IF EXISTS "guest_feedback_proposals: admin read"   ON guest_feedback_proposals;
DROP POLICY IF EXISTS "guest_feedback_proposals: admin update" ON guest_feedback_proposals;
DROP POLICY IF EXISTS "guest_feedback_proposals: admin delete" ON guest_feedback_proposals;
CREATE POLICY "guest_feedback_proposals: admin read"   ON guest_feedback_proposals FOR SELECT USING (is_admin());
CREATE POLICY "guest_feedback_proposals: admin update" ON guest_feedback_proposals FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());
CREATE POLICY "guest_feedback_proposals: admin delete" ON guest_feedback_proposals FOR DELETE USING (is_admin());
-- Created only by the scan (service role).

REVOKE ALL ON guest_feedback_scan_state, guest_feedback_thread_state, guest_feedback_proposals FROM anon;

-- ── Overlap guard for the scan (stage 2), the same as the OwnerRez sync: one running guest_feedback run at a time ──
CREATE UNIQUE INDEX IF NOT EXISTS sync_log_one_running_guest_feedback
  ON public.sync_log (sync_type)
  WHERE sync_type = 'guest_feedback' AND status = 'running';
