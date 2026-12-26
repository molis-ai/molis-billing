CREATE INDEX IF NOT EXISTS billing_ai_hold_lookup ON billing_ai_procurement (hold_id, seq);
CREATE INDEX IF NOT EXISTS billing_ai_task_lookup
  ON billing_ai_procurement (credit_period_id, actor_user_id, task_id, hold_id)
  WHERE task_id IS NOT NULL;
