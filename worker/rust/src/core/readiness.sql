SELECT
  EXISTS (SELECT current_version FROM billing_plan LIMIT 1) AS plans,
  EXISTS (SELECT tier_rank,created_at,sync_enabled,storage_limit_bytes,history_retention_days,seat_limit,ai_revenue_minor FROM billing_plan_version LIMIT 1) AS plan_versions,
  EXISTS (SELECT version,ai_revenue_minor FROM billing_order LIMIT 1) AS orders,
  EXISTS (SELECT anchor_at FROM billing_subscription LIMIT 1) AS subscriptions,
  EXISTS (SELECT credits_complete FROM billing_order_service_period LIMIT 1) AS service_periods,
  EXISTS (SELECT external_event_id,fee_minor FROM billing_payment_event LIMIT 1) AS payment_events,
  EXISTS (SELECT version FROM billing_credit_period LIMIT 1) AS credit_periods,
  EXISTS (SELECT version,renew_count FROM billing_credit_hold LIMIT 1) AS credit_holds,
  EXISTS (SELECT delta_available FROM billing_credit_ledger LIMIT 1) AS credit_ledger,
  EXISTS (SELECT version FROM billing_team_seat LIMIT 1) AS seats,
  EXISTS (SELECT request_id FROM billing_audit LIMIT 1) AS audit,
  EXISTS (SELECT expires_at FROM billing_idempotency_receipt LIMIT 1) AS receipts,
  EXISTS (SELECT failure FROM billing_write_guard LIMIT 1) AS write_guard,
  EXISTS (SELECT month,provider,actual_cost_minor FROM billing_provider_statement LIMIT 1) AS provider_statements,
  EXISTS (SELECT seq,attempt_id,hold_id,credit_period_id,order_id,billed_units,termination_reason,metering_status,usage_evidence,model_version,tokenizer_version,tokenizer_sha256,usage_source,attribution FROM billing_ai_procurement LIMIT 1) AS ai_procurement,
  EXISTS (SELECT month,provider,model,cost_micro_cny,billed_units,pending_calls,partial_calls,estimated_calls FROM billing_ai_monthly_rollup LIMIT 1) AS ai_monthly_rollup,
  EXISTS (SELECT credit_period_id,order_id,cost_micro_cny FROM billing_period_cost_rollup LIMIT 1) AS period_cost_rollup,
  EXISTS (SELECT job_name,last_seq FROM billing_rollup_cursor LIMIT 1) AS rollup_cursor,
  EXISTS (SELECT owner_kind,owner_id,actor_user_id,day_key,status,policy FROM billing_abuse_state LIMIT 1) AS abuse_state,
  EXISTS (SELECT attempt_id,reason,month,diff_units,disposition,refund_ledger_id FROM billing_reconciliation_diff LIMIT 1) AS reconciliation_diff,
  (SELECT COUNT(*) = 15 FROM sqlite_schema WHERE type='index' AND name IN (
    'billing_idempotency_route_scope', 'billing_team_seat_active_unique', 'billing_team_seat_tenant_active',
    'billing_credit_period_order', 'billing_credit_hold_actor', 'billing_ai_procurement_page', 'billing_ai_procurement_provider_model',
    'billing_ai_procurement_subject', 'billing_ai_procurement_order', 'billing_ai_procurement_period',
    'billing_period_cost_rollup_order', 'billing_abuse_state_page', 'billing_abuse_state_updated', 'billing_reconciliation_diff_month',
    'billing_reconciliation_refund_ledger_unique'
  )) AND (SELECT COUNT(*) = 9 FROM sqlite_schema WHERE type='trigger' AND name IN (
    'billing_reconciliation_refund_insert', 'billing_reconciliation_refund_update',
    'billing_reconciliation_refund_no_delete', 'billing_reconciliation_refund_no_replace',
    'billing_ai_procurement_refund_limit_update', 'billing_ai_procurement_refund_limit_insert',
    'billing_ai_procurement_refund_guard_update', 'billing_ai_procurement_refund_guard_insert',
    'billing_ai_procurement_billed_units_no_increase'
  )) AND (SELECT COUNT(*) = 2 FROM sqlite_schema WHERE type='table' AND name IN (
    'billing_cloud_cleanup_claim', 'billing_seat_capacity_reset'
  )) AND (SELECT COUNT(*) = 5 FROM sqlite_schema WHERE type='trigger' AND name IN (
    'billing_cloud_checkout_guard', 'billing_seat_reset_identity_guard',
    'billing_cloud_history_terms_immutable', 'billing_cloud_activation_guard',
    'billing_seat_capacity_reset_on_activation'
  )) AS ok
