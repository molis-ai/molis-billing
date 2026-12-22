-- Monetary fields use CNY fen (minor), micro-CNY, or 10^-8 credit units as named.
-- Timestamps are Unix milliseconds. Monthly keys use Asia/Shanghai calendar months.
CREATE UNIQUE INDEX billing_credit_period_order ON billing_credit_period (id, order_id);
CREATE UNIQUE INDEX billing_credit_hold_actor ON billing_credit_hold (id, credit_period_id, actor_user_id);

CREATE TABLE billing_provider_statement (
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(month, 1, 4) <> '0000' AND substr(month, 6, 2) BETWEEN '01' AND '12'),
  provider TEXT NOT NULL,
  currency TEXT NOT NULL,
  actual_cost_minor INTEGER NOT NULL CHECK (actual_cost_minor >= 0),
  note TEXT,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (month, provider)
) STRICT;

CREATE TABLE billing_ai_procurement (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id TEXT NOT NULL UNIQUE,
  hold_id TEXT NOT NULL,
  credit_period_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('USER', 'TENANT')),
  owner_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  task_id TEXT,
  prompt_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  upstream_request_id TEXT,
  pricing_version TEXT NOT NULL,
  usage_source TEXT NOT NULL CHECK (usage_source IN ('OFFICIAL', 'PARTIAL_OFFICIAL', 'FALLBACK_ESTIMATE', 'ZERO')),
  attribution TEXT NOT NULL CHECK (attribution IN ('USER', 'PLATFORM_FAULT', 'HOLD_OVERRUN', 'ZERO_COST')),
  estimated_input_tokens INTEGER NOT NULL CHECK (estimated_input_tokens >= 0),
  estimated_output_tokens INTEGER NOT NULL CHECK (estimated_output_tokens >= 0),
  input_hit_tokens INTEGER NOT NULL CHECK (input_hit_tokens >= 0),
  input_miss_tokens INTEGER NOT NULL CHECK (input_miss_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  reserved_units INTEGER NOT NULL CHECK (reserved_units >= 0),
  billed_units INTEGER NOT NULL CHECK (billed_units >= 0),
  released_units INTEGER NOT NULL CHECK (released_units >= 0),
  cost_micro_cny INTEGER NOT NULL CHECK (cost_micro_cny >= 0),
  hold_overrun_micro_cny INTEGER NOT NULL CHECK (hold_overrun_micro_cny >= 0),
  abort_risk_micro_cny INTEGER NOT NULL CHECK (abort_risk_micro_cny >= 0),
  fault_reason TEXT,
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK (seq > 0),
  CHECK (billed_units <= reserved_units AND released_units = reserved_units - billed_units),
  CHECK ((usage_source <> 'ZERO' AND attribution NOT IN ('PLATFORM_FAULT', 'ZERO_COST'))
    OR (billed_units = 0 AND released_units = reserved_units)),
  UNIQUE (attempt_id, product, owner_kind, owner_id),
  FOREIGN KEY (hold_id, credit_period_id, actor_user_id)
    REFERENCES billing_credit_hold (id, credit_period_id, actor_user_id),
  FOREIGN KEY (credit_period_id, product, owner_kind, owner_id)
    REFERENCES billing_credit_period (id, product, owner_kind, owner_id),
  FOREIGN KEY (credit_period_id, order_id) REFERENCES billing_credit_period (id, order_id)
) STRICT;

CREATE INDEX billing_ai_procurement_page ON billing_ai_procurement (occurred_at DESC, seq DESC);
CREATE INDEX billing_ai_procurement_provider_model
  ON billing_ai_procurement (provider, model, occurred_at DESC, seq DESC);
CREATE INDEX billing_ai_procurement_subject
  ON billing_ai_procurement (product, owner_kind, owner_id, occurred_at DESC, seq DESC);
CREATE INDEX billing_ai_procurement_order
  ON billing_ai_procurement (order_id, occurred_at DESC, seq DESC);
CREATE INDEX billing_ai_procurement_period
  ON billing_ai_procurement (credit_period_id, occurred_at DESC, seq DESC);

CREATE TABLE billing_ai_monthly_rollup (
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(month, 1, 4) <> '0000' AND substr(month, 6, 2) BETWEEN '01' AND '12'),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0 CHECK (call_count >= 0),
  estimated_input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (estimated_input_tokens >= 0),
  estimated_output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (estimated_output_tokens >= 0),
  input_hit_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_hit_tokens >= 0),
  input_miss_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_miss_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK (cost_micro_cny >= 0),
  billed_units INTEGER NOT NULL DEFAULT 0 CHECK (billed_units >= 0),
  platform_fault_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK (platform_fault_micro_cny >= 0),
  hold_overrun_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK (hold_overrun_micro_cny >= 0),
  abort_risk_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK (abort_risk_micro_cny >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  PRIMARY KEY (month, provider, model)
) STRICT;

CREATE TABLE billing_period_cost_rollup (
  credit_period_id TEXT PRIMARY KEY NOT NULL,
  order_id TEXT NOT NULL,
  cost_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK (cost_micro_cny >= 0),
  call_count INTEGER NOT NULL DEFAULT 0 CHECK (call_count >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  FOREIGN KEY (credit_period_id, order_id) REFERENCES billing_credit_period (id, order_id)
) STRICT;

CREATE INDEX billing_period_cost_rollup_order ON billing_period_cost_rollup (order_id, credit_period_id);

CREATE TABLE billing_rollup_cursor (
  job_name TEXT PRIMARY KEY NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE billing_abuse_state (
  id TEXT PRIMARY KEY NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('USER', 'TENANT')),
  owner_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  day_key TEXT NOT NULL CHECK (day_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND substr(day_key, 1, 4) <> '0000' AND date(day_key, '+0 days') IS day_key),
  consecutive_aborts INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_aborts >= 0),
  daily_risk_micro_cny INTEGER NOT NULL DEFAULT 0 CHECK (daily_risk_micro_cny >= 0),
  status TEXT NOT NULL DEFAULT 'NORMAL' CHECK (status IN ('NORMAL', 'LIMITED')),
  policy TEXT NOT NULL DEFAULT 'NORMAL' CHECK (policy IN ('NORMAL', 'FORCE_NON_STREAM_AND_CAP_INPUT')),
  triggered_at INTEGER CHECK (triggered_at >= 0),
  trigger_reason TEXT,
  released_at INTEGER CHECK (released_at >= 0),
  released_by TEXT,
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK ((status = 'NORMAL' AND policy = 'NORMAL')
    OR (status = 'LIMITED' AND policy = 'FORCE_NON_STREAM_AND_CAP_INPUT')),
  UNIQUE (owner_kind, owner_id, actor_user_id)
) STRICT;

CREATE INDEX billing_abuse_state_page ON billing_abuse_state (status, updated_at DESC, id DESC);
CREATE INDEX billing_abuse_state_updated ON billing_abuse_state (updated_at DESC, id DESC);

CREATE TABLE billing_reconciliation_diff (
  id TEXT PRIMARY KEY NOT NULL,
  attempt_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
    AND substr(month, 1, 4) <> '0000' AND substr(month, 6, 2) BETWEEN '01' AND '12'),
  product TEXT NOT NULL,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('USER', 'TENANT')),
  owner_id TEXT NOT NULL,
  diff_units INTEGER NOT NULL CHECK (diff_units > 0),
  diff_bps INTEGER NOT NULL CHECK (diff_bps >= 0),
  disposition TEXT NOT NULL CHECK (disposition IN ('REFUNDED', 'AUDIT_ONLY')),
  refund_ledger_id TEXT REFERENCES billing_credit_ledger (id),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK ((disposition = 'REFUNDED' AND refund_ledger_id IS NOT NULL)
    OR (disposition = 'AUDIT_ONLY' AND refund_ledger_id IS NULL)),
  UNIQUE (attempt_id, reason),
  FOREIGN KEY (attempt_id, product, owner_kind, owner_id)
    REFERENCES billing_ai_procurement (attempt_id, product, owner_kind, owner_id)
) STRICT;

CREATE INDEX billing_reconciliation_diff_month
  ON billing_reconciliation_diff (month, created_at DESC, id DESC);

CREATE UNIQUE INDEX billing_reconciliation_refund_ledger_unique
  ON billing_reconciliation_diff (refund_ledger_id) WHERE disposition = 'REFUNDED';

CREATE TRIGGER billing_reconciliation_refund_insert
BEFORE INSERT ON billing_reconciliation_diff
WHEN NEW.disposition = 'REFUNDED' AND NEW.refund_ledger_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'reconciliation refund must reference its subject adjustment with matching amount')
  WHERE NOT EXISTS (
    SELECT 1 FROM billing_credit_ledger
    WHERE id = NEW.refund_ledger_id AND kind = 'ADJUST_REFUND'
      AND product = NEW.product AND owner_kind = NEW.owner_kind AND owner_id = NEW.owner_id
      AND delta_available = NEW.diff_units
  );
  -- Compare against the remaining amount to avoid an overflowing addition.
  SELECT RAISE(ABORT, 'reconciliation refund exceeds billed units')
  WHERE NEW.diff_units > (
    SELECT billed_units FROM billing_ai_procurement WHERE attempt_id = NEW.attempt_id
  ) - (
    SELECT COALESCE(SUM(diff_units), 0) FROM billing_reconciliation_diff
    WHERE attempt_id = NEW.attempt_id AND disposition = 'REFUNDED'
  );
END;

CREATE TRIGGER billing_reconciliation_refund_update
BEFORE UPDATE ON billing_reconciliation_diff BEGIN
  SELECT RAISE(ABORT, 'reconciliation refund must reference its subject adjustment with matching amount')
  WHERE NEW.disposition = 'REFUNDED' AND NEW.refund_ledger_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM billing_credit_ledger
    WHERE id = NEW.refund_ledger_id AND kind = 'ADJUST_REFUND'
      AND product = NEW.product AND owner_kind = NEW.owner_kind AND owner_id = NEW.owner_id
      AND delta_available = NEW.diff_units
  );
  SELECT RAISE(ABORT, 'reconciliation refund exceeds billed units')
  WHERE NEW.disposition = 'REFUNDED' AND NEW.refund_ledger_id IS NOT NULL AND NEW.diff_units > (
    SELECT billed_units FROM billing_ai_procurement WHERE attempt_id = NEW.attempt_id
  ) - (
    SELECT COALESCE(SUM(diff_units), 0) FROM billing_reconciliation_diff
    WHERE attempt_id = NEW.attempt_id AND disposition = 'REFUNDED' AND id <> OLD.id
  );
  -- UPDATE OR REPLACE must not remove another effective refund through a unique-key conflict.
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: refunded reconciliation record is immutable')
  WHERE EXISTS (
    SELECT 1 FROM billing_reconciliation_diff r
    WHERE r.disposition = 'REFUNDED' AND r.id <> OLD.id AND (
      r.rowid = NEW.rowid OR r.id = NEW.id
      OR (r.attempt_id = NEW.attempt_id AND r.reason = NEW.reason)
      OR (NEW.disposition = 'REFUNDED' AND r.refund_ledger_id = NEW.refund_ledger_id)
    )
  );
  SELECT RAISE(ABORT, 'refunded reconciliation record is immutable')
  WHERE OLD.disposition = 'REFUNDED' AND (
    NEW.rowid IS NOT OLD.rowid OR NEW.id IS NOT OLD.id OR NEW.attempt_id IS NOT OLD.attempt_id
    OR NEW.reason IS NOT OLD.reason OR NEW.month IS NOT OLD.month OR NEW.product IS NOT OLD.product
    OR NEW.owner_kind IS NOT OLD.owner_kind OR NEW.owner_id IS NOT OLD.owner_id
    OR NEW.diff_units IS NOT OLD.diff_units OR NEW.diff_bps IS NOT OLD.diff_bps
    OR NEW.disposition IS NOT OLD.disposition OR NEW.refund_ledger_id IS NOT OLD.refund_ledger_id
    OR NEW.created_at IS NOT OLD.created_at
  );
END;

CREATE TRIGGER billing_reconciliation_refund_no_delete
BEFORE DELETE ON billing_reconciliation_diff
WHEN OLD.disposition = 'REFUNDED' BEGIN
  SELECT RAISE(ABORT, 'refunded reconciliation record is immutable');
END;

-- REPLACE can bypass DELETE triggers when recursive triggers are off.
CREATE TRIGGER billing_reconciliation_refund_no_replace
BEFORE INSERT ON billing_reconciliation_diff
WHEN EXISTS (
  SELECT 1 FROM billing_reconciliation_diff r
  WHERE r.disposition = 'REFUNDED' AND (
    r.rowid = NEW.rowid OR r.id = NEW.id
    OR (r.attempt_id = NEW.attempt_id AND r.reason = NEW.reason)
    OR (NEW.disposition = 'REFUNDED' AND r.refund_ledger_id = NEW.refund_ledger_id)
  )
) BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: refunded reconciliation record is immutable');
END;

-- The same refund ceiling must survive changes to the referenced purchase.
CREATE TRIGGER billing_ai_procurement_refund_limit_update
BEFORE UPDATE OF billed_units ON billing_ai_procurement
WHEN NEW.billed_units < (
  SELECT SUM(diff_units) FROM billing_reconciliation_diff
  WHERE attempt_id = OLD.attempt_id AND disposition = 'REFUNDED'
) BEGIN
  SELECT RAISE(ABORT, 'reconciliation refund exceeds billed units');
END;

CREATE TRIGGER billing_ai_procurement_refund_limit_insert
BEFORE INSERT ON billing_ai_procurement
WHEN NEW.billed_units < (
  SELECT SUM(diff_units) FROM billing_reconciliation_diff
  WHERE attempt_id = NEW.attempt_id AND disposition = 'REFUNDED'
) BEGIN
  SELECT RAISE(ABORT, 'reconciliation refund exceeds billed units');
END;

-- Once a refund exists, procurement identity and settled units are immutable.
-- BEFORE UPDATE fires before REPLACE conflict resolution, so UPDATE OR REPLACE
-- cannot swap a non-refunded purchase onto a refunded attempt_id or seq.
CREATE TRIGGER billing_ai_procurement_refund_guard_update
BEFORE UPDATE ON billing_ai_procurement
WHEN EXISTS (
  SELECT 1 FROM billing_reconciliation_diff r
  WHERE r.disposition = 'REFUNDED'
    AND (r.attempt_id = OLD.attempt_id OR r.attempt_id = NEW.attempt_id)
) OR EXISTS (
  SELECT 1 FROM billing_ai_procurement p
  WHERE (p.rowid = NEW.rowid OR p.seq = NEW.seq OR p.attempt_id = NEW.attempt_id)
    AND p.rowid <> OLD.rowid
    AND EXISTS (
      SELECT 1 FROM billing_reconciliation_diff r
      WHERE r.attempt_id = p.attempt_id AND r.disposition = 'REFUNDED'
    )
) BEGIN
  SELECT RAISE(ABORT, 'refunded procurement record is immutable')
  WHERE NEW.rowid IS NOT OLD.rowid OR NEW.seq IS NOT OLD.seq
    OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.product IS NOT OLD.product
    OR NEW.owner_kind IS NOT OLD.owner_kind OR NEW.owner_id IS NOT OLD.owner_id;
  SELECT RAISE(ABORT, 'refunded procurement billed_units are immutable')
  WHERE NEW.billed_units IS NOT OLD.billed_units
    AND NEW.billed_units >= (
      SELECT COALESCE(SUM(diff_units), 0) FROM billing_reconciliation_diff
      WHERE attempt_id = OLD.attempt_id AND disposition = 'REFUNDED'
    );
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: refunded procurement record is immutable')
  WHERE EXISTS (
    SELECT 1 FROM billing_ai_procurement p
    WHERE p.rowid <> OLD.rowid
      AND (p.rowid = NEW.rowid OR p.seq = NEW.seq OR p.attempt_id = NEW.attempt_id)
      AND EXISTS (
        SELECT 1 FROM billing_reconciliation_diff r
        WHERE r.attempt_id = p.attempt_id AND r.disposition = 'REFUNDED'
      )
  );
END;

CREATE TRIGGER billing_ai_procurement_refund_guard_insert
BEFORE INSERT ON billing_ai_procurement
WHEN EXISTS (
  SELECT 1 FROM billing_ai_procurement p
  WHERE (p.rowid = NEW.rowid OR p.seq = NEW.seq OR p.attempt_id = NEW.attempt_id)
    AND EXISTS (
      SELECT 1 FROM billing_reconciliation_diff r
      WHERE r.attempt_id = p.attempt_id AND r.disposition = 'REFUNDED'
    )
) AND NEW.billed_units >= (
  SELECT COALESCE(SUM(diff_units), 0) FROM billing_reconciliation_diff
  WHERE attempt_id = NEW.attempt_id AND disposition = 'REFUNDED'
) BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: refunded procurement record is immutable');
END;

-- A settled amount may be revised down (for example to a zero-usage record)
-- but never raised; refunds can never exceed the original settled units.
CREATE TRIGGER billing_ai_procurement_billed_units_no_increase
BEFORE UPDATE OF billed_units ON billing_ai_procurement
WHEN NEW.billed_units > OLD.billed_units AND NOT EXISTS (
  SELECT 1 FROM billing_reconciliation_diff r
  WHERE r.disposition = 'REFUNDED' AND r.attempt_id = OLD.attempt_id
) BEGIN
  SELECT RAISE(ABORT, 'procurement billed_units cannot be increased');
END;
