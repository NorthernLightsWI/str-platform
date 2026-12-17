-- ==========================================================
-- Guest feedback: backfill look-back, grouping of similar proposals, "Already handled" and Undo
-- ==========================================================
-- (a) guest_feedback_scan_state.lookback_days: how far back the scan looks (default 30 days, 1-365), set by an admin
--     in Settings. Above 30 days the scan works as a backfill: oldest threads first, 15 per run.
-- (b) guest_feedback_proposals.duplicate_of: the earlier proposal (same property and category) this one is similar
--     to. Similar proposals are listed and reviewed as one group. Nothing is dropped.
-- (c) guest_feedback_proposals.maintenance_issue_id: the maintenance issue an Approve or "Already handled" created,
--     so Undo can remove it (only if nobody edited it since). Cleared automatically if the issue is deleted.
-- (d) guest_feedback_proposals.handled: true for "Already handled" (status 'approved' with an issue created as
--     already resolved). Only allowed on approved proposals.
--
-- Additive only: the running scan and the Settings page keep working before and after this is applied.
-- Safe to run again.

-- (a)
ALTER TABLE guest_feedback_scan_state
  ADD COLUMN IF NOT EXISTS lookback_days INTEGER NOT NULL DEFAULT 30
  CHECK (lookback_days BETWEEN 1 AND 365);

-- (b)
ALTER TABLE guest_feedback_proposals
  ADD COLUMN IF NOT EXISTS duplicate_of UUID
  REFERENCES guest_feedback_proposals(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS guest_feedback_proposals_duplicate_of
  ON guest_feedback_proposals (duplicate_of) WHERE duplicate_of IS NOT NULL;

-- (c)
ALTER TABLE guest_feedback_proposals
  ADD COLUMN IF NOT EXISTS maintenance_issue_id UUID
  REFERENCES maintenance_issues(id) ON DELETE SET NULL;

-- (d)
ALTER TABLE guest_feedback_proposals
  ADD COLUMN IF NOT EXISTS handled BOOLEAN NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'guest_feedback_proposals_handled_is_approved') THEN
    ALTER TABLE guest_feedback_proposals
      ADD CONSTRAINT guest_feedback_proposals_handled_is_approved CHECK (NOT handled OR status = 'approved');
  END IF;
END;
$$;
