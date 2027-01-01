-- Only an explicitly disclosed purchase opts in. Old orders retain their terms.
ALTER TABLE billing_order ADD COLUMN cloud_history_disclosed INTEGER NOT NULL DEFAULT 0
  CHECK (cloud_history_disclosed IN (0,1));

CREATE TRIGGER billing_cloud_history_terms_immutable
BEFORE UPDATE OF cloud_history_disclosed ON billing_order BEGIN
  SELECT RAISE(ABORT, 'cloud history terms are immutable');
END;

-- One short lease per subject. An abandoned lease cannot block a later purchase.
CREATE TABLE billing_cloud_cleanup_claim (
  product TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('USER','TENANT')),
  owner_id TEXT NOT NULL,
  ended_at INTEGER NOT NULL,
  claim_id TEXT NOT NULL,
  claim_until INTEGER NOT NULL,
  PRIMARY KEY (product,owner_kind,owner_id)
) STRICT;

-- Acquire the exclusion before a checkout can enter the payment flow. A live
-- pending order conversely prevents the cleanup claim. Replayed notifications
-- reference the already committed service period and never run this trigger.
CREATE TRIGGER billing_cloud_checkout_guard
BEFORE INSERT ON billing_order BEGIN
  INSERT INTO billing_write_guard(failure)
  SELECT 1 FROM billing_cloud_cleanup_claim c
  WHERE c.product=NEW.product AND c.owner_kind=NEW.owner_kind AND c.owner_id=NEW.owner_id
    AND c.claim_until > NEW.created_at;
END;

-- Final guard for a stale in-flight transaction. Compare the verified payment
-- clock, not a renewal's future start date.
CREATE TRIGGER billing_cloud_activation_guard
BEFORE INSERT ON billing_order_service_period
WHEN NEW.revoked_at IS NULL BEGIN
  INSERT INTO billing_write_guard(failure)
  SELECT 1 FROM billing_cloud_cleanup_claim c
  WHERE c.product=NEW.product AND c.owner_kind=NEW.owner_kind AND c.owner_id=NEW.owner_id
    AND c.claim_until > (SELECT paid_at FROM billing_order WHERE id=NEW.order_id);
END;

-- A capacity reset is neither a departure nor a manual revocation. Archive the
-- former assignment with the new order that retired it, separate from both.
CREATE TABLE billing_seat_capacity_reset (
  order_id TEXT NOT NULL REFERENCES billing_order_service_period(order_id),
  seat_id TEXT PRIMARY KEY NOT NULL,
  product TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  membership_id TEXT,
  seat_version INTEGER NOT NULL,
  assigned_by TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
) STRICT;

CREATE INDEX billing_seat_reset_order ON billing_seat_capacity_reset(order_id);

CREATE TRIGGER billing_seat_reset_identity_guard
BEFORE INSERT ON billing_team_seat
WHEN EXISTS (SELECT 1 FROM billing_seat_capacity_reset WHERE seat_id=NEW.id) BEGIN
  SELECT RAISE(ABORT, 'retired seat id');
END;

-- Only a fresh service term can reset seats. Paid renewals have a nonzero
-- month offset, and an upgrade records the replacement in the same batch.
CREATE TRIGGER billing_seat_capacity_reset_on_activation
AFTER INSERT ON billing_order_service_period
WHEN NEW.product='WORK' AND NEW.owner_kind='TENANT' AND NEW.revoked_at IS NULL
  AND NEW.month_offset=0
  AND NOT EXISTS (SELECT 1 FROM billing_audit WHERE id='upgrade-expire:'||NEW.order_id)
  AND EXISTS (
    SELECT 1 FROM billing_order o JOIN billing_plan_version v
      ON v.plan_id=o.plan_id AND v.plan_version=o.plan_version
    WHERE o.id=NEW.order_id AND o.status='PAID' AND o.paid_at=NEW.starts_at
      AND v.seat_limit < (SELECT COUNT(*) FROM billing_team_seat
        WHERE product=NEW.product AND tenant_id=NEW.owner_id AND status='ACTIVE')
  ) BEGIN
  INSERT INTO billing_seat_capacity_reset
      (order_id,seat_id,product,tenant_id,user_id,membership_id,seat_version,assigned_by,assigned_at,reset_at)
    SELECT NEW.order_id,id,product,tenant_id,user_id,membership_id,version,assigned_by,assigned_at,NEW.starts_at
    FROM (
      -- Preserve the actual generation when 0007 is installed. On an independent
      -- catalog branch without that column there is no generation to attest.
      SELECT s.*,NULL AS membership_id FROM billing_team_seat s
      WHERE product=NEW.product AND tenant_id=NEW.owner_id AND status='ACTIVE'
    );
  DELETE FROM billing_team_seat
    WHERE product=NEW.product AND tenant_id=NEW.owner_id AND status='ACTIVE';
END;
