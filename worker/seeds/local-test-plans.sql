-- Local development catalog. Prices are in fen, monthly credits use 10^-8 units and AI revenue is monthly fen.
WITH seed(plan_id, owner_kind, name, monthly_price_minor, yearly_price_minor, monthly_credits, ai_revenue_minor, storage_limit_bytes, history_retention_days, seat_limit, tier_rank) AS (
  VALUES
    ('work-personal-sync', 'USER', '个人同步版', 1900, 19000, 5000000000, 500, 5368709120, 30, NULL, 1),
    ('work-personal-pro', 'USER', '个人专业版', 6900, 69000, 50000000000, 5000, 21474836480, 90, NULL, 2),
    ('work-team-starter', 'TENANT', '团队标准版', 19900, 199000, 150000000000, 15000, 53687091200, 180, 5, 1),
    ('work-team-growth', 'TENANT', '团队进阶版', 49900, 499000, 400000000000, 40000, 214748364800, 365, 15, 2)
)
INSERT INTO billing_plan_version (
  plan_id, plan_version, product, owner_kind, name, currency,
  monthly_price_minor, yearly_price_minor, monthly_credits, ai_revenue_minor, sync_enabled, storage_limit_bytes, history_retention_days, seat_limit, tier_rank
)
SELECT seed.plan_id, 1, 'WORK', seed.owner_kind, seed.name, 'CNY',
       seed.monthly_price_minor, seed.yearly_price_minor, seed.monthly_credits, seed.ai_revenue_minor, 1, seed.storage_limit_bytes, seed.history_retention_days, seed.seat_limit, seed.tier_rank
FROM seed
WHERE NOT EXISTS (
  SELECT 1 FROM billing_plan_version v WHERE v.plan_id = seed.plan_id AND v.plan_version = 1
);

INSERT INTO billing_plan (plan_id, product, owner_kind, sale_status, current_version, updated_at)
SELECT v.plan_id, v.product, v.owner_kind, 'ON_SALE', v.plan_version, v.created_at
FROM billing_plan_version v
WHERE v.plan_id IN ('work-personal-sync', 'work-personal-pro', 'work-team-starter', 'work-team-growth')
  AND v.plan_version = (SELECT MAX(other.plan_version) FROM billing_plan_version other WHERE other.plan_id = v.plan_id)
ON CONFLICT (plan_id) DO NOTHING;

UPDATE billing_plan SET sale_status = 'DISCONTINUED'
WHERE plan_id IN ('work-personal-test', 'work-team-test') AND sale_status = 'ON_SALE';
