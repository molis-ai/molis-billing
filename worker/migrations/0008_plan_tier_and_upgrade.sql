-- Rank belongs to the immutable version referenced by each order.
ALTER TABLE billing_plan_version ADD COLUMN tier_rank INTEGER NOT NULL DEFAULT 1
  CHECK (typeof(tier_rank) = 'integer' AND tier_rank BETWEEN 1 AND 2147483647);

-- Apply this migration as one D1 batch. Populate only the new column for
-- existing catalog entries and restore the identical version guard in this batch.
DROP TRIGGER billing_plan_version_no_update;
UPDATE billing_plan_version SET tier_rank = 2
WHERE product = 'WORK' AND (
  (owner_kind = 'USER' AND plan_id = 'work-personal-pro')
  OR (owner_kind = 'TENANT' AND plan_id = 'work-team-growth')
);

CREATE TRIGGER billing_plan_version_no_update
BEFORE UPDATE ON billing_plan_version BEGIN
  SELECT RAISE(ABORT, 'billing plan versions are immutable');
END;
