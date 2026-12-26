SELECT * FROM (
WITH events AS (/* page */),
calls AS (
    SELECT DISTINCT h.id, h.credit_period_id, h.actor_user_id, h.calling_service,
           h.amount, h.settled, h.released, h.reserved, h.expired, h.occurred_at, h.updated_at,
           coalesce(h.billing_task_id, p.task_id) AS task_id, h.task_type, h.call_type, h.task_detail,
           p.prompt_id, p.model, p.input_hit_tokens + p.input_miss_tokens AS input,
           p.output_tokens, p.usage_source
    FROM events e
    JOIN billing_credit_hold h ON h.id=e.hold_id AND h.credit_period_id=e.credit_period_id
        AND h.actor_user_id=e.actor_user_id AND h.product=e.product
        AND h.owner_kind=e.owner_kind AND h.owner_id=e.owner_id
    LEFT JOIN billing_ai_procurement p ON p.seq=(
        SELECT MAX(x.seq) FROM billing_ai_procurement x WHERE x.hold_id=h.id
    )
    WHERE e.kind IN ('HOLD','SETTLE','RELEASE')
),
-- A period belongs to one product and owner. Count each hold once even when
-- multiple attempts or an earlier page refer to the same reservation.
task_keys AS (
    SELECT DISTINCT credit_period_id, actor_user_id, calling_service, task_id
    FROM calls WHERE task_id IS NOT NULL AND task_id!=''
),
members AS (
    SELECT k.task_id, h.id, h.credit_period_id, h.actor_user_id, h.calling_service,
           h.amount, h.settled, h.released, h.expired, h.reserved, h.occurred_at,
           h.task_type, h.task_detail
    FROM task_keys k JOIN billing_credit_hold h ON h.credit_period_id=k.credit_period_id
        AND h.actor_user_id=k.actor_user_id AND h.calling_service=k.calling_service
        AND h.billing_task_id=k.task_id
    UNION ALL
    SELECT DISTINCT k.task_id, h.id, h.credit_period_id, h.actor_user_id, h.calling_service,
           h.amount, h.settled, h.released, h.expired, h.reserved, h.occurred_at, h.task_type, h.task_detail
    FROM task_keys k
    JOIN billing_ai_procurement p ON p.credit_period_id=k.credit_period_id
        AND p.actor_user_id=k.actor_user_id AND p.task_id=k.task_id
    JOIN billing_credit_hold h ON h.id=p.hold_id AND h.calling_service=k.calling_service
        AND h.credit_period_id=k.credit_period_id AND h.actor_user_id=k.actor_user_id
    WHERE h.billing_task_id IS NULL AND p.seq=(SELECT MAX(x.seq) FROM billing_ai_procurement x WHERE x.hold_id=h.id)
),
totals AS (
    SELECT credit_period_id, actor_user_id, calling_service, task_id,
           CASE WHEN min(task_type) != max(task_type) THEN 'OTHER' ELSE min(task_type) END AS task_type,
           CASE WHEN min(task_detail) = max(task_detail) THEN min(task_detail) END AS task_detail,
           json_object('amount',CAST(sum(amount) AS TEXT),'settled',CAST(sum(settled) AS TEXT),
             'released',CAST(sum(released) AS TEXT),'expired',CAST(sum(expired) AS TEXT),
             'reserved',CAST(sum(reserved) AS TEXT),'count',count(*),'startedAt',min(occurred_at)) AS summary
    FROM members GROUP BY credit_period_id, actor_user_id, calling_service, task_id
)
SELECT e.*, CASE WHEN c.id IS NOT NULL THEN json_object(
    'amount',CAST(c.amount AS TEXT),'reserved',CAST(c.reserved AS TEXT),
    'settled',CAST(c.settled AS TEXT),'released',CAST(c.released AS TEXT),'expired',CAST(c.expired AS TEXT),
    'startedAt',c.occurred_at,'updatedAt',c.updated_at,'service',c.calling_service,
    'taskType',coalesce(t.task_type, c.task_type),
    'taskDetail',CASE WHEN t.task_id IS NULL THEN c.task_detail ELSE t.task_detail END,
    'callType',c.call_type,
    'taskId',c.task_id,'purpose',c.prompt_id,'model',c.model,'source',c.usage_source,
    'input',CAST(c.input AS TEXT),'output',CAST(c.output_tokens AS TEXT),'totals',json(t.summary)
) END AS usage
FROM events e
LEFT JOIN calls c ON c.id=e.hold_id AND c.actor_user_id=e.actor_user_id AND c.credit_period_id=e.credit_period_id
    AND e.kind IN ('HOLD','SETTLE','RELEASE')
LEFT JOIN totals t ON t.task_id=c.task_id AND t.credit_period_id=c.credit_period_id
    AND t.actor_user_id=c.actor_user_id AND t.calling_service=c.calling_service
) ORDER BY created_at DESC,id DESC
