//! Monthly financial overview for platform administrators.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Value, json};
use worker::{D1Database, D1PreparedStatement, Request};

use crate::core::{
    calendar::Interval,
    http::{ApiError, ApiReply, ApiResult},
    pricing,
    storage::{self, prepare},
    units::Amount,
};
use crate::maintenance::{ROLLUP_JOB, month_bounds};
use crate::orders::period_revenue;

use super::finance::{cost_minor_from_micro, gross_margin_bps, revenue_for_period};
use super::query::{AdminQuery, valid_month};

#[derive(Deserialize)]
struct RollupRow {
    provider: String,
    model: String,
    call_count: Amount,
    estimated_input_tokens: Amount,
    estimated_output_tokens: Amount,
    input_hit_tokens: Amount,
    input_miss_tokens: Amount,
    output_tokens: Amount,
    cost_micro_cny: Amount,
    billed_units: Amount,
    platform_fault_micro_cny: Amount,
    hold_overrun_micro_cny: Amount,
    abort_risk_micro_cny: Amount,
    updated_at: i64,
}

#[derive(Deserialize)]
struct StatementRow {
    provider: String,
    currency: String,
    actual_cost_minor: Amount,
    note: Option<String>,
    updated_by: String,
    updated_at: i64,
}

#[derive(Deserialize)]
struct RevenueRow {
    month_index: i64,
    amount_minor: Amount,
    interval: Interval,
    ai_revenue_minor: Amount,
}

#[derive(Deserialize)]
struct AnnualCloseout {
    amount_minor: Amount,
    first_unrecognized: usize,
}

#[derive(Deserialize)]
struct RefundRow {
    amount_minor: Amount,
}

#[derive(Deserialize)]
struct FeeRow {
    fee_minor: Amount,
}

#[derive(Deserialize)]
struct CursorRow {
    last_seq: Amount,
    updated_at: i64,
}

fn rollup_read(db: &D1Database, month: &str) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT provider, model, CAST(call_count AS TEXT) AS call_count,
                CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
                CAST(estimated_output_tokens AS TEXT) AS estimated_output_tokens,
                CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
                CAST(input_miss_tokens AS TEXT) AS input_miss_tokens,
                CAST(output_tokens AS TEXT) AS output_tokens,
                CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
                CAST(billed_units AS TEXT) AS billed_units,
                CAST(platform_fault_micro_cny AS TEXT) AS platform_fault_micro_cny,
                CAST(hold_overrun_micro_cny AS TEXT) AS hold_overrun_micro_cny,
                CAST(abort_risk_micro_cny AS TEXT) AS abort_risk_micro_cny,
                updated_at
         FROM billing_ai_monthly_rollup WHERE month=? ORDER BY provider, model",
        &[month.into()],
    )
}

fn statements_read(db: &D1Database, month: &str) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT provider, currency, CAST(actual_cost_minor AS TEXT) AS actual_cost_minor,
                note, updated_by, updated_at
         FROM billing_provider_statement WHERE month=? ORDER BY provider",
        &[month.into()],
    )
}

fn revenue_read(db: &D1Database, start: i64, end: i64) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT c.month_index, CAST(o.amount_minor AS TEXT) AS amount_minor, o.interval,
                CAST(o.ai_revenue_minor AS TEXT) AS ai_revenue_minor
         FROM billing_credit_period c JOIN billing_order o ON o.id=c.order_id
         WHERE c.starts_at>=? AND c.starts_at<? AND c.status<>'REVOKED'",
        &[storage::integer(start)?, storage::integer(end)?],
    )
}

// The upgrade batch uses the same ID for the audit and ledger rows.
// Query by audit month even when the original grant started earlier.
// The unique EXPIRE ledger entry links its audit to the last old period.
// A grant revoked at the cutover has earned neither its share nor AI face value.
fn closeouts_read(db: &D1Database, start: i64, end: i64) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT CAST(o.amount_minor AS TEXT) AS amount_minor,
                c.month_index + CASE WHEN c.status='REVOKED' THEN 0 ELSE 1 END AS first_unrecognized
         FROM billing_audit a
         JOIN billing_credit_ledger l ON l.id=a.id AND l.credit_period_id=a.target_id
              AND l.kind='EXPIRE' AND l.audit_id=a.id
         JOIN billing_credit_period c ON c.id=l.credit_period_id
         JOIN billing_order o ON o.id=c.order_id
         WHERE a.created_at>=? AND a.created_at<? AND a.operation='billing.credit.expire'
           AND json_extract(a.details_json,'$.reason')='UPGRADE'
           AND o.interval='YEAR' AND o.status='PAID'",
        &[storage::integer(start)?, storage::integer(end)?],
    )
}

fn refunds_read(db: &D1Database, start: i64, end: i64) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT CAST(amount_minor AS TEXT) AS amount_minor FROM billing_order
         WHERE status='REFUNDED' AND refunded_at>=? AND refunded_at<?",
        &[storage::integer(start)?, storage::integer(end)?],
    )
}

fn fees_read(db: &D1Database, start: i64, end: i64) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT CAST(fee_minor AS TEXT) AS fee_minor FROM billing_payment_event
         WHERE event_kind='PAYMENT' AND occurred_at>=? AND occurred_at<?",
        &[storage::integer(start)?, storage::integer(end)?],
    )
}

fn cursor_read(db: &D1Database) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT CAST(last_seq AS TEXT) AS last_seq, updated_at
         FROM billing_rollup_cursor WHERE job_name=?",
        &[ROLLUP_JOB.into()],
    )
}

#[derive(Default)]
struct ProviderStats {
    call_count: i128,
    estimated_input_tokens: i128,
    estimated_output_tokens: i128,
    input_hit_tokens: i128,
    input_miss_tokens: i128,
    output_tokens: i128,
    cost_micro_cny: i128,
    billed_units: i128,
    platform_fault_micro_cny: i128,
    hold_overrun_micro_cny: i128,
    abort_risk_micro_cny: i128,
    updated_at: Option<i64>,
    models: Vec<Value>,
}

fn add(current: i128, value: i128) -> ApiResult<i128> {
    current
        .checked_add(value)
        .ok_or(ApiError::BILLING_UNAVAILABLE)
}

fn model_item(row: &RollupRow) -> ApiResult<Value> {
    let call_count =
        i64::try_from(row.call_count.wide()).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let estimated_total = add(
        row.estimated_input_tokens.wide(),
        row.estimated_output_tokens.wide(),
    )?;
    let actual_total = add(
        add(row.input_hit_tokens.wide(), row.input_miss_tokens.wide())?,
        row.output_tokens.wide(),
    )?;
    let budget_diff = actual_total
        .checked_sub(estimated_total)
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    Ok(json!({
        "model": row.model,
        "callCount": call_count,
        "estimatedInputTokens": row.estimated_input_tokens.wide().to_string(),
        "estimatedOutputTokens": row.estimated_output_tokens.wide().to_string(),
        "inputHitTokens": row.input_hit_tokens.wide().to_string(),
        "inputMissTokens": row.input_miss_tokens.wide().to_string(),
        "outputTokens": row.output_tokens.wide().to_string(),
        "estimatedTotalTokens": estimated_total.to_string(),
        "actualTotalTokens": actual_total.to_string(),
        "budgetTokenDiff": budget_diff.to_string(),
        "costMicroCny": row.cost_micro_cny.wide().to_string(),
        "billedUnits": row.billed_units.wide().to_string(),
        "platformFaultCostMicroCny": row.platform_fault_micro_cny.wide().to_string(),
        "holdOverrunMicroCny": row.hold_overrun_micro_cny.wide().to_string(),
        "abortRiskMicroCny": row.abort_risk_micro_cny.wide().to_string(),
        "costSource": "ESTIMATED_ROLLUP",
        "updatedAt": row.updated_at,
    }))
}

fn require_month(query: &AdminQuery) -> ApiResult<&str> {
    let month = query.require("month")?;
    if !valid_month(month) {
        return Err(ApiError::INVALID_REQUEST);
    }
    Ok(month)
}

pub(super) async fn handle(request: &Request, db: &D1Database) -> ApiResult<ApiReply> {
    let query = AdminQuery::parse(request, &["month"])?;
    let month = require_month(&query)?;
    let (start, end) = month_bounds(month).ok_or(ApiError::INVALID_REQUEST)?;
    let [
        rollup_result,
        statements_result,
        revenue_result,
        closeouts_result,
        refunds_result,
        fees_result,
        cursor_result,
    ] = storage::batch_read(
        db,
        [
            rollup_read(db, month)?,
            statements_read(db, month)?,
            revenue_read(db, start, end)?,
            closeouts_read(db, start, end)?,
            refunds_read(db, start, end)?,
            fees_read(db, start, end)?,
            cursor_read(db)?,
        ],
    )
    .await?;
    let rollup_rows: Vec<RollupRow> = storage::rows(&rollup_result)?;
    let statement_rows: Vec<StatementRow> = storage::rows(&statements_result)?;
    let revenue_rows: Vec<RevenueRow> = storage::rows(&revenue_result)?;
    let closeouts: Vec<AnnualCloseout> = storage::rows(&closeouts_result)?;
    let refund_rows: Vec<RefundRow> = storage::rows(&refunds_result)?;
    let fee_rows: Vec<FeeRow> = storage::rows(&fees_result)?;
    let cursor_row: Option<CursorRow> = storage::first_row(&cursor_result)?;

    let mut gross_revenue_minor: i128 = 0;
    let mut ai_revenue_minor: i128 = 0;
    for row in &revenue_rows {
        gross_revenue_minor = add(
            gross_revenue_minor,
            revenue_for_period(row.amount_minor, row.interval, row.month_index)?,
        )?;
        ai_revenue_minor = add(ai_revenue_minor, row.ai_revenue_minor.wide())?;
    }
    for closeout in &closeouts {
        let schedule = period_revenue(closeout.amount_minor, Interval::Year)?;
        let remaining = schedule
            .get(closeout.first_unrecognized..)
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
        for part in remaining {
            gross_revenue_minor = add(gross_revenue_minor, part.wide())?;
        }
    }
    let mut refund_minor: i128 = 0;
    for row in &refund_rows {
        refund_minor = add(refund_minor, row.amount_minor.wide())?;
    }
    let mut payment_fee_minor: i128 = 0;
    for row in &fee_rows {
        payment_fee_minor = add(payment_fee_minor, row.fee_minor.wide())?;
    }
    let net_revenue_minor = gross_revenue_minor
        .checked_sub(refund_minor)
        .and_then(|value| value.checked_sub(payment_fee_minor))
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;

    let mut providers: BTreeMap<String, ProviderStats> = BTreeMap::new();
    let mut total_estimated_input: i128 = 0;
    let mut total_estimated_output: i128 = 0;
    let mut total_input_hit: i128 = 0;
    let mut total_input_miss: i128 = 0;
    let mut total_output: i128 = 0;
    let mut total_fault: i128 = 0;
    let mut total_overrun: i128 = 0;
    let mut total_risk: i128 = 0;
    let mut latest_updated_at: Option<i64> = None;
    for row in &rollup_rows {
        let stats = providers.entry(row.provider.clone()).or_default();
        stats.call_count = add(stats.call_count, row.call_count.wide())?;
        stats.estimated_input_tokens = add(
            stats.estimated_input_tokens,
            row.estimated_input_tokens.wide(),
        )?;
        stats.estimated_output_tokens = add(
            stats.estimated_output_tokens,
            row.estimated_output_tokens.wide(),
        )?;
        stats.input_hit_tokens = add(stats.input_hit_tokens, row.input_hit_tokens.wide())?;
        stats.input_miss_tokens = add(stats.input_miss_tokens, row.input_miss_tokens.wide())?;
        stats.output_tokens = add(stats.output_tokens, row.output_tokens.wide())?;
        stats.cost_micro_cny = add(stats.cost_micro_cny, row.cost_micro_cny.wide())?;
        stats.billed_units = add(stats.billed_units, row.billed_units.wide())?;
        stats.platform_fault_micro_cny = add(
            stats.platform_fault_micro_cny,
            row.platform_fault_micro_cny.wide(),
        )?;
        stats.hold_overrun_micro_cny = add(
            stats.hold_overrun_micro_cny,
            row.hold_overrun_micro_cny.wide(),
        )?;
        stats.abort_risk_micro_cny =
            add(stats.abort_risk_micro_cny, row.abort_risk_micro_cny.wide())?;
        stats.updated_at = Some(
            stats
                .updated_at
                .map_or(row.updated_at, |value| value.max(row.updated_at)),
        );
        stats.models.push(model_item(row)?);
        total_estimated_input = add(total_estimated_input, row.estimated_input_tokens.wide())?;
        total_estimated_output = add(total_estimated_output, row.estimated_output_tokens.wide())?;
        total_input_hit = add(total_input_hit, row.input_hit_tokens.wide())?;
        total_input_miss = add(total_input_miss, row.input_miss_tokens.wide())?;
        total_output = add(total_output, row.output_tokens.wide())?;
        total_fault = add(total_fault, row.platform_fault_micro_cny.wide())?;
        total_overrun = add(total_overrun, row.hold_overrun_micro_cny.wide())?;
        total_risk = add(total_risk, row.abort_risk_micro_cny.wide())?;
        latest_updated_at =
            Some(latest_updated_at.map_or(row.updated_at, |value| value.max(row.updated_at)));
    }
    if let Some(cursor) = &cursor_row {
        latest_updated_at =
            Some(latest_updated_at.map_or(cursor.updated_at, |value| value.max(cursor.updated_at)));
    }

    let statements: BTreeMap<String, StatementRow> = statement_rows
        .into_iter()
        .map(|row| (row.provider.clone(), row))
        .collect();
    let mut all_providers: BTreeSet<String> = providers.keys().cloned().collect();
    all_providers.extend(statements.keys().cloned());

    let mut total_cost: i128 = 0;
    let mut missing_providers: Vec<String> = Vec::new();
    let mut provider_items: Vec<Value> = Vec::new();
    for provider in &all_providers {
        let stats = providers.get(provider);
        let statement = statements.get(provider);
        let has_calls = stats.is_some();
        let estimated_cost = stats.map_or(0, |item| item.cost_micro_cny);
        let statement_cost_micro = statement
            .map(|item| {
                item.actual_cost_minor
                    .wide()
                    .checked_mul(10_000)
                    .ok_or(ApiError::BILLING_UNAVAILABLE)
            })
            .transpose()?;
        let effective_cost = statement_cost_micro.unwrap_or(estimated_cost);
        total_cost = add(total_cost, effective_cost)?;
        if has_calls && statement.is_none() {
            missing_providers.push(provider.clone());
        }
        let provider_fault = stats.map_or(0, |item| item.platform_fault_micro_cny);
        let provider_overrun = stats.map_or(0, |item| item.hold_overrun_micro_cny);
        let provider_risk = stats.map_or(0, |item| item.abort_risk_micro_cny);
        let provider_normal = effective_cost
            .checked_sub(provider_fault)
            .and_then(|value| value.checked_sub(provider_overrun))
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
        let call_count = stats.map_or(Ok(0), |item| {
            i64::try_from(item.call_count).map_err(|_| ApiError::BILLING_UNAVAILABLE)
        })?;
        let estimated_total = match stats {
            Some(item) => add(item.estimated_input_tokens, item.estimated_output_tokens)?,
            None => 0,
        };
        let actual_total = match stats {
            Some(item) => add(
                add(item.input_hit_tokens, item.input_miss_tokens)?,
                item.output_tokens,
            )?,
            None => 0,
        };
        provider_items.push(json!({
            "provider": provider,
            "hasCalls": has_calls,
            "costSource": if statement.is_some() { "STATEMENT" } else { "ESTIMATED_ROLLUP" },
            "missingStatement": has_calls && statement.is_none(),
            "callCount": call_count,
            "estimatedCostMicroCny": estimated_cost.to_string(),
            "statementCostMinor": statement.map(|item| item.actual_cost_minor),
            "statementCostMicroCny": statement_cost_micro.map(|value| value.to_string()),
            "effectiveCostMicroCny": effective_cost.to_string(),
            "userCostMicroCny": provider_normal.to_string(),
            "platformFaultCostMicroCny": provider_fault.to_string(),
            "holdOverrunMicroCny": provider_overrun.to_string(),
            "abortRiskMicroCny": provider_risk.to_string(),
            "estimatedInputTokens": stats.map_or(0, |item| item.estimated_input_tokens).to_string(),
            "estimatedOutputTokens": stats.map_or(0, |item| item.estimated_output_tokens).to_string(),
            "inputHitTokens": stats.map_or(0, |item| item.input_hit_tokens).to_string(),
            "inputMissTokens": stats.map_or(0, |item| item.input_miss_tokens).to_string(),
            "outputTokens": stats.map_or(0, |item| item.output_tokens).to_string(),
            "estimatedTotalTokens": estimated_total.to_string(),
            "actualTotalTokens": actual_total.to_string(),
            "budgetTokenDiff": (actual_total - estimated_total).to_string(),
            "billedUnits": stats.map_or(0, |item| item.billed_units).to_string(),
            "currency": statement.map(|item| item.currency.as_str()),
            "note": statement.and_then(|item| item.note.as_deref()),
            "updatedBy": statement.map(|item| item.updated_by.as_str()),
            "updatedAt": statement.map(|item| item.updated_at).or_else(|| stats.and_then(|item| item.updated_at)),
            "models": stats.map(|item| item.models.clone()).unwrap_or_default(),
        }));
    }
    let cost_source = if missing_providers.is_empty() {
        "STATEMENT"
    } else {
        "ESTIMATED_ROLLUP"
    };
    let estimated_total_tokens = add(total_estimated_input, total_estimated_output)?;
    let actual_total_tokens = add(add(total_input_hit, total_input_miss)?, total_output)?;
    let budget_diff = actual_total_tokens
        .checked_sub(estimated_total_tokens)
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let margin_bps = gross_margin_bps(net_revenue_minor, total_cost)?;
    let net_profit_micro = net_revenue_minor
        .checked_mul(10_000)
        .and_then(|value| value.checked_sub(total_cost))
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let total_cost_minor = cost_minor_from_micro(total_cost);
    let user_cost = total_cost
        .checked_sub(total_fault)
        .and_then(|value| value.checked_sub(total_overrun))
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let has_data = !rollup_rows.is_empty()
        || !statements.is_empty()
        || !revenue_rows.is_empty()
        || !closeouts.is_empty()
        || !refund_rows.is_empty()
        || !fee_rows.is_empty();
    let data = json!({
        "month": month,
        "hasData": has_data,
        "currency": "CNY",
        "targetMarginBps": pricing::TARGET_MARGIN_BPS,
        "pricingVersion": pricing::VERSION,
        "revenue": {
            "grossRevenueMinor": gross_revenue_minor.to_string(),
            "aiRevenueMinor": ai_revenue_minor.to_string(),
            "refundMinor": refund_minor.to_string(),
            "paymentFeeMinor": payment_fee_minor.to_string(),
            "netRevenueMinor": net_revenue_minor.to_string(),
        },
        "grossRevenueMinor": gross_revenue_minor.to_string(),
        "aiRevenueMinor": ai_revenue_minor.to_string(),
        "refundMinor": refund_minor.to_string(),
        "paymentFeeMinor": payment_fee_minor.to_string(),
        "netRevenueMinor": net_revenue_minor.to_string(),
        "grossMarginBps": margin_bps,
        "netProfitMicroCny": net_profit_micro.to_string(),
        "totalCostMicroCny": total_cost.to_string(),
        "totalCostMinor": total_cost_minor.to_string(),
        "costSource": cost_source,
        "estimated": !missing_providers.is_empty(),
        "missingProviders": missing_providers,
        "costAttribution": {
            "userCostMicroCny": user_cost.to_string(),
            "platformFaultCostMicroCny": total_fault.to_string(),
            "holdOverrunMicroCny": total_overrun.to_string(),
            "abortRiskMicroCny": total_risk.to_string(),
        },
        "budgetTokens": {
            "estimatedTotalTokens": estimated_total_tokens.to_string(),
            "actualTotalTokens": actual_total_tokens.to_string(),
            "diff": budget_diff.to_string(),
            "overBudget": budget_diff > 0,
        },
        "providers": provider_items,
        "rollupCursor": cursor_row.as_ref().map(|row| json!({
            "lastSeq": row.last_seq.wide().to_string(),
            "updatedAt": row.updated_at,
        })),
        "aggregationUpdatedAt": latest_updated_at,
    });
    Ok(ApiReply::ok(data))
}
