-- Existing versions retain their immutable terms and receive neutral resource defaults.
ALTER TABLE billing_plan_version ADD COLUMN sync_enabled INTEGER NOT NULL DEFAULT 0 CHECK (sync_enabled IN (0, 1));
ALTER TABLE billing_plan_version ADD COLUMN storage_limit_bytes INTEGER NOT NULL DEFAULT 0 CHECK (storage_limit_bytes >= 0);
ALTER TABLE billing_plan_version ADD COLUMN history_retention_days INTEGER NOT NULL DEFAULT 0 CHECK (history_retention_days >= 0);
ALTER TABLE billing_plan_version ADD COLUMN seat_limit INTEGER CHECK (seat_limit IS NULL OR seat_limit > 0);

CREATE TRIGGER billing_plan_version_entitlements
BEFORE INSERT ON billing_plan_version
WHEN (NEW.owner_kind = 'USER' AND NEW.seat_limit IS NOT NULL)
  OR (NEW.owner_kind = 'TENANT' AND NEW.seat_limit IS NULL)
  OR (NEW.sync_enabled = 0 AND (NEW.storage_limit_bytes <> 0 OR NEW.history_retention_days <> 0))
BEGIN
  SELECT RAISE(ABORT, 'invalid plan entitlements');
END;

CREATE TABLE billing_team_seat (
  id TEXT PRIMARY KEY NOT NULL,
  product TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'REVOKED')),
  assigned_by TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  revoked_by TEXT,
  revoked_reason TEXT CHECK (revoked_reason IN ('MANUAL', 'MEMBER_LEFT')),
  revoked_at INTEGER CHECK (revoked_at >= assigned_at),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  CHECK (
    (status = 'ACTIVE' AND revoked_by IS NULL AND revoked_reason IS NULL AND revoked_at IS NULL)
    OR (status = 'REVOKED' AND revoked_reason IS NOT NULL AND revoked_at IS NOT NULL
      AND ((revoked_reason = 'MANUAL' AND revoked_by IS NOT NULL)
        OR (revoked_reason = 'MEMBER_LEFT' AND revoked_by IS NULL)))
  )
) STRICT;

CREATE UNIQUE INDEX billing_team_seat_active_unique
  ON billing_team_seat (product, tenant_id, user_id)
  WHERE status = 'ACTIVE';

CREATE INDEX billing_team_seat_tenant_active
  ON billing_team_seat (product, tenant_id, assigned_at DESC, id DESC)
  WHERE status = 'ACTIVE';
