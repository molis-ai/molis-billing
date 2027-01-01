-- Filter by the verified subject before calculating deadlines. A cancelled
-- future term must not change either a deadline or the last disclosed terms.
WITH terms AS (
  SELECT p.starts_at, p.ends_at, o.cloud_history_disclosed, v.history_retention_days
  FROM billing_order_service_period p
  JOIN billing_order o ON o.id=p.order_id AND o.status='PAID'
  JOIN billing_plan_version v ON v.plan_id=o.plan_id AND v.plan_version=o.plan_version
  WHERE p.product=?1 AND p.owner_kind=?2 AND p.owner_id=?3 AND p.revoked_at IS NULL
), summary AS (
  SELECT MAX(ends_at) AS paid_through_at,
         COALESCE(MAX(starts_at<=?4 AND ?4<ends_at),0) AS active,
         COALESCE(MAX(starts_at>?4),0) AS has_future,
         MAX(CASE WHEN cloud_history_disclosed=0 AND history_retention_days>90
             THEN ends_at + history_retention_days*86400000 END) AS protected_until
  FROM terms
), latest AS (
  SELECT cloud_history_disclosed,history_retention_days FROM terms
  WHERE starts_at<=?4 ORDER BY starts_at DESC LIMIT 1
)
SELECT active, has_future, paid_through_at, protected_until,
       CASE WHEN paid_through_at<=?4 THEN paid_through_at END AS ended_at,
       MAX(paid_through_at + 7776000000, COALESCE(protected_until,0)) AS cleanup_at,
       COALESCE(cloud_history_disclosed,0) AS cleanup_disclosed,
       CAST(history_retention_days AS TEXT) AS history_retention_days
FROM summary LEFT JOIN latest ON TRUE
