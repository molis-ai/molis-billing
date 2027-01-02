//! AI procurement call listing and detail for platform administrators.

use serde::Deserialize;
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::{D1Database, Request};

use crate::core::{
    calendar::Interval,
    http::{ApiError, ApiReply, ApiResult, valid_id},
    identity::OwnerKind,
    pagination::Page,
    storage::{self, integer, prepare},
    units::Amount,
};

use super::query::{AdminQuery, valid_search, valid_slug};

const SELECT_CALLS: &str = "SELECT attempt_id, hold_id, credit_period_id, order_id, product,
       owner_kind, owner_id, actor_user_id, task_id, prompt_id, provider, model,
       upstream_request_id, pricing_version, termination_reason, metering_status, usage_evidence, model_version, tokenizer_version, tokenizer_sha256, usage_source, attribution,
       CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
       CAST(estimated_output_tokens AS TEXT) AS estimated_output_tokens,
       CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
       CAST(input_miss_tokens AS TEXT) AS input_miss_tokens,
       CAST(output_tokens AS TEXT) AS output_tokens,
       CAST(reserved_units AS TEXT) AS reserved_units,
       CAST(billed_units AS TEXT) AS billed_units,
       CAST(released_units AS TEXT) AS released_units,
       CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
       CAST(hold_overrun_micro_cny AS TEXT) AS hold_overrun_micro_cny,
       CAST(abort_risk_micro_cny AS TEXT) AS abort_risk_micro_cny,
       fault_reason, occurred_at, created_at, CAST(seq AS TEXT) AS cursor_seq
FROM billing_ai_procurement";

#[derive(Deserialize)]
struct CallRow {
    attempt_id: String,
    hold_id: String,
    credit_period_id: String,
    order_id: String,
    product: String,
    owner_kind: OwnerKind,
    owner_id: String,
    actor_user_id: String,
    task_id: Option<String>,
    prompt_id: String,
    provider: String,
    model: String,
    upstream_request_id: Option<String>,
    pricing_version: String,
    termination_reason: String,
    metering_status: String,
    usage_evidence: Option<String>,
    model_version: Option<String>,
    tokenizer_version: Option<String>,
    tokenizer_sha256: Option<String>,
    usage_source: String,
    attribution: String,
    estimated_input_tokens: Amount,
    estimated_output_tokens: Amount,
    input_hit_tokens: Amount,
    input_miss_tokens: Amount,
    output_tokens: Amount,
    reserved_units: Amount,
    billed_units: Amount,
    released_units: Amount,
    cost_micro_cny: Amount,
    hold_overrun_micro_cny: Amount,
    abort_risk_micro_cny: Amount,
    fault_reason: Option<String>,
    occurred_at: i64,
    created_at: i64,
    cursor_seq: String,
}

fn add_checked(first: i128, second: i128) -> ApiResult<i128> {
    first
        .checked_add(second)
        .ok_or(ApiError::BILLING_UNAVAILABLE)
}

fn call_json(row: &CallRow) -> ApiResult<Value> {
    let estimated_total = add_checked(
        row.estimated_input_tokens.wide(),
        row.estimated_output_tokens.wide(),
    )?;
    let actual_total = add_checked(
        add_checked(row.input_hit_tokens.wide(), row.input_miss_tokens.wide())?,
        row.output_tokens.wide(),
    )?;
    let budget_diff = actual_total
        .checked_sub(estimated_total)
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    Ok(json!({
        "attemptId": row.attempt_id,
        "holdId": row.hold_id,
        "creditPeriodId": row.credit_period_id,
        "orderId": row.order_id,
        "product": row.product,
        "ownerKind": row.owner_kind,
        "ownerId": row.owner_id,
        "actorUserId": row.actor_user_id,
        "taskId": row.task_id,
        "promptId": row.prompt_id,
        "provider": row.provider,
        "model": row.model,
        "upstreamRequestId": row.upstream_request_id,
        "pricingVersion": row.pricing_version,
        "terminationReason": row.termination_reason,
        "meteringStatus": row.metering_status,
        "usageEvidence": row.usage_evidence,
        "modelVersion": row.model_version,
        "tokenizerVersion": row.tokenizer_version,
        "tokenizerSha256": row.tokenizer_sha256,
        "usageSource": row.usage_source,
        "attribution": row.attribution,
        "estimatedInputTokens": row.estimated_input_tokens,
        "estimatedOutputTokens": row.estimated_output_tokens,
        "inputHitTokens": row.input_hit_tokens,
        "inputMissTokens": row.input_miss_tokens,
        "outputTokens": row.output_tokens,
        "estimatedTotalTokens": estimated_total.to_string(),
        "actualTotalTokens": actual_total.to_string(),
        "budgetTokenDiff": budget_diff.to_string(),
        "reservedUnits": row.reserved_units,
        "billedUnits": row.billed_units,
        "releasedUnits": row.released_units,
        "costMicroCny": row.cost_micro_cny,
        "holdOverrunMicroCny": row.hold_overrun_micro_cny,
        "abortRiskMicroCny": row.abort_risk_micro_cny,
        "faultReason": row.fault_reason,
        "occurredAt": row.occurred_at,
        "createdAt": row.created_at,
    }))
}

fn list_query(
    db: &D1Database,
    query: &AdminQuery,
    page: &Page,
) -> ApiResult<worker::D1PreparedStatement> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<JsValue> = Vec::new();
    if let Some(month) = query.get("month") {
        let (start, end) =
            crate::maintenance::month_bounds(month).ok_or(ApiError::INVALID_REQUEST)?;
        clauses.push("occurred_at>=? AND occurred_at<?");
        values.extend([integer(start)?, integer(end)?]);
    }
    if let Some(q) = query.get("q") {
        if !valid_search(q) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push(
            "(instr(lower(attempt_id),lower(?))>0
              OR instr(lower(COALESCE(task_id,'')),lower(?))>0
              OR instr(lower(COALESCE(upstream_request_id,'')),lower(?))>0
              OR instr(lower(order_id),lower(?))>0
              OR instr(lower(prompt_id),lower(?))>0
              OR instr(lower(owner_id),lower(?))>0
              OR instr(lower(actor_user_id),lower(?))>0)",
        );
        for _ in 0..7 {
            values.push(JsValue::from_str(q));
        }
    }
    if let Some(kind) = query.get("ownerKind") {
        if !matches!(kind, "USER" | "TENANT") {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("owner_kind=?");
        values.push(kind.into());
    }
    for (key, clause) in [
        ("ownerId", "owner_id=?"),
        ("actorUserId", "actor_user_id=?"),
        ("orderId", "order_id=?"),
        ("taskId", "task_id=?"),
        ("promptId", "prompt_id=?"),
    ] {
        if let Some(value) = query.get(key) {
            if !valid_id(value) {
                return Err(ApiError::INVALID_REQUEST);
            }
            clauses.push(clause);
            values.push(value.into());
        }
    }
    if let Some(provider) = query.get("provider") {
        if !valid_slug(provider) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("provider=?");
        values.push(provider.into());
    }
    if let Some(model) = query.get("model") {
        if !valid_slug(model) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("model=?");
        values.push(model.into());
    }
    if let Some(source) = query.get("usageSource") {
        if !matches!(
            source,
            "OFFICIAL" | "PARTIAL_OFFICIAL" | "FALLBACK_ESTIMATE" | "ZERO"
        ) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("usage_source=?");
        values.push(source.into());
    }
    if let Some(attribution) = query.get("attribution") {
        if !matches!(
            attribution,
            "USER" | "PLATFORM_FAULT" | "HOLD_OVERRUN" | "ZERO_COST"
        ) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("attribution=?");
        values.push(attribution.into());
    }
    if let Some(cursor) = &page.cursor {
        if cursor
            .id
            .parse::<i64>()
            .ok()
            .filter(|value| *value >= 0)
            .is_none()
        {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("(occurred_at, seq) < (?, CAST(? AS INTEGER))");
        values.extend([integer(cursor.created_at)?, cursor.id.as_str().into()]);
    }
    let filters = clauses
        .iter()
        .map(|clause| format!(" AND {clause}"))
        .collect::<String>();
    values.push((page.limit + 1).into());
    prepare(
        db,
        &format!("{SELECT_CALLS} WHERE 1=1{filters} ORDER BY occurred_at DESC, seq DESC LIMIT ?"),
        &values,
    )
}

pub(super) async fn list(request: &Request, db: &D1Database) -> ApiResult<ApiReply> {
    let query = AdminQuery::parse(
        request,
        &[
            "limit",
            "cursor",
            "month",
            "q",
            "ownerKind",
            "ownerId",
            "actorUserId",
            "orderId",
            "provider",
            "model",
            "taskId",
            "promptId",
            "usageSource",
            "attribution",
        ],
    )?;
    let page = query.page()?;
    let result = list_query(db, &query, &page)?
        .all()
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let mut rows: Vec<CallRow> = storage::rows(&result)?;
    let next_cursor = page.paginate_rows(&mut rows, |row| (row.occurred_at, &row.cursor_seq));
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(call_json(row)?);
    }
    Ok(ApiReply::ok(
        json!({ "items": items, "nextCursor": next_cursor }),
    ))
}

#[derive(Deserialize)]
struct HoldRow {
    id: String,
    credit_period_id: String,
    reference_id: String,
    actor_user_id: String,
    calling_service: String,
    status: String,
    amount: Amount,
    reserved: Amount,
    settled: Amount,
    released: Amount,
    expired: Amount,
    occurred_at: i64,
    created_at: i64,
    expires_at: i64,
    updated_at: i64,
    renew_count: i64,
}

#[derive(Deserialize)]
struct PeriodRow {
    id: String,
    order_id: String,
    month_index: i64,
    starts_at: i64,
    expires_at: i64,
    status: String,
    granted: Amount,
    available: Amount,
    reserved: Amount,
    consumed: Amount,
    expired: Amount,
    version: i64,
}

#[derive(Deserialize)]
struct OrderSummaryRow {
    id: String,
    product: String,
    owner_kind: OwnerKind,
    owner_id: String,
    plan_id: String,
    plan_version: i64,
    interval: Interval,
    currency: String,
    status: String,
    amount_minor: Amount,
    monthly_credits: Amount,
    ai_revenue_minor: Amount,
    created_at: i64,
    paid_at: Option<i64>,
    refunded_at: Option<i64>,
    billing_time_zone: String,
    payment_provider: Option<String>,
    provider_payment_id: Option<String>,
}

#[derive(Deserialize)]
struct DiffRow {
    id: String,
    reason: String,
    month: String,
    diff_units: Amount,
    diff_bps: Amount,
    disposition: String,
    refund_ledger_id: Option<String>,
    created_at: i64,
}

fn hold_json(row: &HoldRow) -> Value {
    json!({
        "id": row.id,
        "creditPeriodId": row.credit_period_id,
        "referenceId": row.reference_id,
        "actorUserId": row.actor_user_id,
        "callingService": row.calling_service,
        "status": row.status,
        "amount": row.amount,
        "reserved": row.reserved,
        "settled": row.settled,
        "released": row.released,
        "expired": row.expired,
        "occurredAt": row.occurred_at,
        "createdAt": row.created_at,
        "expiresAt": row.expires_at,
        "updatedAt": row.updated_at,
        "renewCount": row.renew_count,
    })
}

fn period_json(row: &PeriodRow) -> Value {
    json!({
        "id": row.id,
        "orderId": row.order_id,
        "monthIndex": row.month_index,
        "startsAt": row.starts_at,
        "expiresAt": row.expires_at,
        "status": row.status,
        "granted": row.granted,
        "available": row.available,
        "reserved": row.reserved,
        "consumed": row.consumed,
        "expired": row.expired,
        "version": row.version,
    })
}

fn order_json(row: &OrderSummaryRow) -> Value {
    json!({
        "id": row.id,
        "product": row.product,
        "ownerKind": row.owner_kind,
        "ownerId": row.owner_id,
        "planId": row.plan_id,
        "planVersion": row.plan_version,
        "interval": row.interval,
        "currency": row.currency,
        "status": row.status,
        "amountMinor": row.amount_minor,
        "monthlyCredits": row.monthly_credits,
        "aiRevenueMinor": row.ai_revenue_minor,
        "createdAt": row.created_at,
        "paidAt": row.paid_at,
        "refundedAt": row.refunded_at,
        "billingTimeZone": row.billing_time_zone,
        "paymentProvider": row.payment_provider,
        "providerPaymentId": row.provider_payment_id,
    })
}

fn diff_json(row: &DiffRow) -> Value {
    json!({
        "id": row.id,
        "reason": row.reason,
        "month": row.month,
        "diffUnits": row.diff_units,
        "diffBps": row.diff_bps,
        "disposition": row.disposition,
        "refundLedgerId": row.refund_ledger_id,
        "createdAt": row.created_at,
    })
}

pub(super) async fn detail(
    attempt_id: &str,
    request: &Request,
    db: &D1Database,
) -> ApiResult<ApiReply> {
    AdminQuery::parse(request, &[])?;
    if !valid_id(attempt_id) {
        return Err(ApiError::INVALID_REQUEST);
    }
    let row: Option<CallRow> = prepare(
        db,
        &format!("{SELECT_CALLS} WHERE attempt_id=?"),
        &[attempt_id.into()],
    )?
    .first(None)
    .await
    .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let row = row.ok_or(ApiError::NOT_FOUND)?;
    let [hold_result, period_result, order_result, diff_result] = storage::batch_read(
        db,
        [
            prepare(
                db,
                "SELECT id, credit_period_id, reference_id, actor_user_id, calling_service,
                        status, CAST(amount AS TEXT) AS amount, CAST(reserved AS TEXT) AS reserved,
                        CAST(settled AS TEXT) AS settled, CAST(released AS TEXT) AS released,
                        CAST(expired AS TEXT) AS expired, occurred_at, created_at, expires_at,
                        updated_at, renew_count
                 FROM billing_credit_hold WHERE id=?",
                &[row.hold_id.as_str().into()],
            )?,
            prepare(
                db,
                "SELECT id, order_id, month_index, starts_at, expires_at, status,
                        CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
                        CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed,
                        CAST(expired AS TEXT) AS expired, version
                 FROM billing_credit_period WHERE id=?",
                &[row.credit_period_id.as_str().into()],
            )?,
            prepare(
                db,
                "SELECT id, product, owner_kind, owner_id, plan_id, plan_version, interval,
                        currency, status, CAST(amount_minor AS TEXT) AS amount_minor,
                        CAST(monthly_credits AS TEXT) AS monthly_credits,
                        CAST(ai_revenue_minor AS TEXT) AS ai_revenue_minor,
                        created_at, paid_at, refunded_at, billing_time_zone,
                        payment_provider, provider_payment_id
                 FROM billing_order WHERE id=?",
                &[row.order_id.as_str().into()],
            )?,
            prepare(
                db,
                "SELECT id, reason, month, CAST(diff_units AS TEXT) AS diff_units,
                        CAST(diff_bps AS TEXT) AS diff_bps, disposition, refund_ledger_id, created_at
                 FROM billing_reconciliation_diff WHERE attempt_id=?
                 ORDER BY created_at, id",
                &[row.attempt_id.as_str().into()],
            )?,
        ],
    )
    .await?;
    let hold = storage::first_row::<HoldRow>(&hold_result)?;
    let period = storage::first_row::<PeriodRow>(&period_result)?;
    let order = storage::first_row::<OrderSummaryRow>(&order_result)?;
    let diffs = storage::rows::<DiffRow>(&diff_result)?;
    let mut data = call_json(&row)?;
    let Value::Object(map) = &mut data else {
        return Err(ApiError::BILLING_UNAVAILABLE);
    };
    map.insert("hold".into(), hold.as_ref().map_or(Value::Null, hold_json));
    map.insert(
        "creditPeriod".into(),
        period.as_ref().map_or(Value::Null, period_json),
    );
    map.insert(
        "order".into(),
        order.as_ref().map_or(Value::Null, order_json),
    );
    map.insert(
        "reconciliationDiffs".into(),
        Value::Array(diffs.iter().map(diff_json).collect()),
    );
    Ok(ApiReply::ok(data))
}
