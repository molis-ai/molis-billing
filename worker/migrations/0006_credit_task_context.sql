-- Display metadata is captured when a hold opens, including holds later released without a receipt.
ALTER TABLE billing_credit_hold ADD COLUMN billing_task_id TEXT;
ALTER TABLE billing_credit_hold ADD COLUMN task_type TEXT
  CHECK (task_type IN ('CHAT','TASK','DOCUMENT','SUMMARY','TITLE','MEMORY','REVIEW','SYSTEM','OTHER'));
ALTER TABLE billing_credit_hold ADD COLUMN call_type TEXT
  CHECK (call_type IN ('CHAT','TASK','DOCUMENT','SUMMARY','TITLE','MEMORY','REVIEW','SYSTEM','OTHER'));
ALTER TABLE billing_credit_hold ADD COLUMN task_detail TEXT
  CHECK (task_detail IS NULL OR (owner_kind='USER' AND length(task_detail) BETWEEN 1 AND 80));

CREATE INDEX billing_credit_hold_task
  ON billing_credit_hold (credit_period_id, actor_user_id, calling_service, billing_task_id)
  WHERE billing_task_id IS NOT NULL;
