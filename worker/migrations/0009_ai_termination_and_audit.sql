-- Legacy attempts have no reliable evidence of how the request ended.
ALTER TABLE billing_ai_procurement
  ADD COLUMN termination_reason TEXT NOT NULL DEFAULT 'UNKNOWN'
  CHECK (termination_reason IN ('NORMAL_COMPLETE', 'USER_ABORT', 'UPSTREAM_ERROR', 'PLATFORM_FAULT', 'UNKNOWN'));

ALTER TABLE billing_ai_procurement
  ADD COLUMN metering_status TEXT NOT NULL DEFAULT 'PENDING'
  CHECK (metering_status IN ('CONFIRMED', 'PARTIAL', 'ESTIMATED', 'PENDING'));
-- Prompt, cache hit, cache miss and completion, in order. V = validated,
-- M = missing, I = invalid, T = tokenizer. NULL means no field-level evidence supplied.
ALTER TABLE billing_ai_procurement
  ADD COLUMN usage_evidence TEXT
  CHECK (usage_evidence GLOB '[VMIT][VMI][VMI][VMIT]');

ALTER TABLE billing_ai_monthly_rollup
  ADD COLUMN pending_calls INTEGER NOT NULL DEFAULT 0 CHECK (pending_calls >= 0);
ALTER TABLE billing_ai_monthly_rollup
  ADD COLUMN partial_calls INTEGER NOT NULL DEFAULT 0 CHECK (partial_calls >= 0);
ALTER TABLE billing_ai_procurement ADD COLUMN model_version TEXT;
ALTER TABLE billing_ai_procurement ADD COLUMN tokenizer_version TEXT;
ALTER TABLE billing_ai_procurement ADD COLUMN tokenizer_sha256 TEXT;
ALTER TABLE billing_ai_monthly_rollup
  ADD COLUMN estimated_calls INTEGER NOT NULL DEFAULT 0 CHECK (estimated_calls >= 0);
