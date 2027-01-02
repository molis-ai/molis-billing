//! Incremental five-minute aggregation of committed AI procurement records.

use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::{ApiError, ApiResult},
    storage::{self, CommitFailure, decimal, guard, integer, prepare},
    units::Amount,
};

pub(crate) const JOB_NAME: &str = "ai_procurement_rollup";
const BATCH_SIZE: usize = 1_000;
const MAX_BATCHES: u32 = 10;
const SHANGHAI_OFFSET_MS: i64 = 8 * 60 * 60 * 1_000;
const DAY_MS: i64 = 24 * 60 * 60 * 1_000;

pub(crate) struct Progress {
    pub(crate) processed: usize,
}

pub(crate) fn shanghai_day_key(at_ms: i64) -> String {
    let days = (at_ms + SHANGHAI_OFFSET_MS).div_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

pub(crate) fn shanghai_month_key(at_ms: i64) -> String {
    let days = (at_ms + SHANGHAI_OFFSET_MS).div_euclid(DAY_MS);
    let (year, month, _) = civil_from_days(days);
    format!("{year:04}-{month:02}")
}

/// Returns the UTC millisecond boundaries of an Asia/Shanghai calendar month.
pub(crate) fn month_bounds(month: &str) -> Option<(i64, i64)> {
    let bytes = month.as_bytes();
    if bytes.len() != 7
        || bytes[4] != b'-'
        || !bytes[..4].iter().all(u8::is_ascii_digit)
        || !bytes[5..].iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    let year = month[..4].parse::<i64>().ok()?;
    let month_number = month[5..].parse::<i64>().ok()?;
    if !(1..=9_999).contains(&year) || !(1..=12).contains(&month_number) {
        return None;
    }
    let start_day = days_from_civil(year, month_number, 1);
    let (next_year, next_month) = if month_number == 12 {
        (year + 1, 1)
    } else {
        (year, month_number + 1)
    };
    let end_day = days_from_civil(next_year, next_month, 1);
    let start = start_day
        .checked_mul(DAY_MS)?
        .checked_sub(SHANGHAI_OFFSET_MS)?;
    let end = end_day
        .checked_mul(DAY_MS)?
        .checked_sub(SHANGHAI_OFFSET_MS)?;
    Some((start, end))
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (year + i64::from(month <= 2), month, day)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = if month <= 2 { year - 1 } else { year };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let yoe = adjusted_year - era * 400;
    let month_prime = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * month_prime + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[derive(Deserialize)]
struct ProcurementRow {
    seq: Amount,
    credit_period_id: String,
    order_id: String,
    provider: String,
    model: String,
    attribution: String,
    metering_status: String,
    estimated_input_tokens: Amount,
    estimated_output_tokens: Amount,
    input_hit_tokens: Amount,
    input_miss_tokens: Amount,
    output_tokens: Amount,
    billed_units: Amount,
    cost_micro_cny: Amount,
    hold_overrun_micro_cny: Amount,
    abort_risk_micro_cny: Amount,
    occurred_at: i64,
}

#[derive(Default)]
struct MonthlyDelta {
    calls: i128,
    pending_calls: i128,
    partial_calls: i128,
    estimated_calls: i128,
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
}

#[derive(Default)]
struct PeriodDelta {
    cost_micro_cny: i128,
    calls: i128,
}

#[derive(Deserialize)]
struct ExistingMonthly {
    month: String,
    provider: String,
    model: String,
    call_count: Amount,
    pending_calls: Amount,
    partial_calls: Amount,
    estimated_calls: Amount,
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
}

#[derive(Deserialize)]
struct ExistingPeriod {
    credit_period_id: String,
    cost_micro_cny: Amount,
    call_count: Amount,
}

fn add_checked(current: i128, delta: i128) -> ApiResult<i128> {
    current
        .checked_add(delta)
        .filter(|value| *value >= 0)
        .ok_or(ApiError::BILLING_UNAVAILABLE)
}

fn bounded(value: i128) -> ApiResult<Amount> {
    Amount::checked(value)
}

async fn fetch_batch(db: &D1Database, cursor: Amount) -> ApiResult<Vec<ProcurementRow>> {
    let result = prepare(
        db,
        "SELECT CAST(seq AS TEXT) AS seq, credit_period_id, order_id, provider, model, attribution, metering_status,
                CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
                CAST(estimated_output_tokens AS TEXT) AS estimated_output_tokens,
                CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
                CAST(input_miss_tokens AS TEXT) AS input_miss_tokens,
                CAST(output_tokens AS TEXT) AS output_tokens,
                CAST(billed_units AS TEXT) AS billed_units,
                CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
                CAST(hold_overrun_micro_cny AS TEXT) AS hold_overrun_micro_cny,
                CAST(abort_risk_micro_cny AS TEXT) AS abort_risk_micro_cny,
                occurred_at
         FROM billing_ai_procurement
         WHERE seq > CAST(? AS INTEGER)
         ORDER BY billing_ai_procurement.seq ASC LIMIT ?",
        &[decimal(cursor), (BATCH_SIZE as u32).into()],
    )?
    .all()
    .await
    .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    storage::rows(&result)
}

async fn read_cursor(db: &D1Database) -> ApiResult<Option<Amount>> {
    prepare(
        db,
        "SELECT CAST(last_seq AS TEXT) AS last_seq FROM billing_rollup_cursor WHERE job_name=?",
        &[JOB_NAME.into()],
    )?
    .first::<Amount>(Some("last_seq"))
    .await
    .map_err(|_| ApiError::BILLING_UNAVAILABLE)
}

fn existing_months(db: &D1Database, months: &BTreeSet<String>) -> ApiResult<D1PreparedStatement> {
    let list: Vec<&str> = months.iter().map(String::as_str).collect();
    let encoded = serde_json::to_string(&list).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    prepare(
        db,
        "SELECT month, provider, model, CAST(call_count AS TEXT) AS call_count,
                CAST(pending_calls AS TEXT) AS pending_calls,
                CAST(partial_calls AS TEXT) AS partial_calls,
                CAST(estimated_calls AS TEXT) AS estimated_calls,
                CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
                CAST(estimated_output_tokens AS TEXT) AS estimated_output_tokens,
                CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
                CAST(input_miss_tokens AS TEXT) AS input_miss_tokens,
                CAST(output_tokens AS TEXT) AS output_tokens,
                CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
                CAST(billed_units AS TEXT) AS billed_units,
                CAST(platform_fault_micro_cny AS TEXT) AS platform_fault_micro_cny,
                CAST(hold_overrun_micro_cny AS TEXT) AS hold_overrun_micro_cny,
                CAST(abort_risk_micro_cny AS TEXT) AS abort_risk_micro_cny
         FROM billing_ai_monthly_rollup
         WHERE month IN (SELECT value FROM json_each(?))",
        &[JsValue::from_str(&encoded)],
    )
}

fn existing_periods(db: &D1Database, periods: &BTreeSet<String>) -> ApiResult<D1PreparedStatement> {
    let list: Vec<&str> = periods.iter().map(String::as_str).collect();
    let encoded = serde_json::to_string(&list).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    prepare(
        db,
        "SELECT credit_period_id, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
                CAST(call_count AS TEXT) AS call_count
         FROM billing_period_cost_rollup
         WHERE credit_period_id IN (SELECT value FROM json_each(?))",
        &[JsValue::from_str(&encoded)],
    )
}

fn upsert_monthly(
    db: &D1Database,
    month: &str,
    provider: &str,
    model: &str,
    delta: &MonthlyDelta,
    existing: Option<&ExistingMonthly>,
    now: i64,
) -> ApiResult<D1PreparedStatement> {
    let base = |current: Option<Amount>, value: i128| -> ApiResult<i128> {
        add_checked(current.map_or(0, |amount| amount.wide()), value)
    };
    let pending_calls = base(existing.map(|row| row.pending_calls), delta.pending_calls)?;
    let partial_calls = base(existing.map(|row| row.partial_calls), delta.partial_calls)?;
    let estimated_calls = base(
        existing.map(|row| row.estimated_calls),
        delta.estimated_calls,
    )?;
    let calls = base(existing.map(|row| row.call_count), delta.calls)?;
    let estimated_input_tokens = base(
        existing.map(|row| row.estimated_input_tokens),
        delta.estimated_input_tokens,
    )?;
    let estimated_output_tokens = base(
        existing.map(|row| row.estimated_output_tokens),
        delta.estimated_output_tokens,
    )?;
    let input_hit_tokens = base(
        existing.map(|row| row.input_hit_tokens),
        delta.input_hit_tokens,
    )?;
    let input_miss_tokens = base(
        existing.map(|row| row.input_miss_tokens),
        delta.input_miss_tokens,
    )?;
    let output_tokens = base(existing.map(|row| row.output_tokens), delta.output_tokens)?;
    let cost_micro_cny = base(existing.map(|row| row.cost_micro_cny), delta.cost_micro_cny)?;
    let billed_units = base(existing.map(|row| row.billed_units), delta.billed_units)?;
    let platform_fault_micro_cny = base(
        existing.map(|row| row.platform_fault_micro_cny),
        delta.platform_fault_micro_cny,
    )?;
    let hold_overrun_micro_cny = base(
        existing.map(|row| row.hold_overrun_micro_cny),
        delta.hold_overrun_micro_cny,
    )?;
    let abort_risk_micro_cny = base(
        existing.map(|row| row.abort_risk_micro_cny),
        delta.abort_risk_micro_cny,
    )?;
    prepare(
        db,
        "INSERT INTO billing_ai_monthly_rollup
         (month, provider, model, call_count, pending_calls, partial_calls, estimated_calls, estimated_input_tokens, estimated_output_tokens,
          input_hit_tokens, input_miss_tokens, output_tokens, cost_micro_cny, billed_units,
          platform_fault_micro_cny, hold_overrun_micro_cny, abort_risk_micro_cny, updated_at)
         VALUES (?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER),
                 CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER),
                 CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER),
                 CAST(? AS INTEGER), CAST(? AS INTEGER), ?)
         ON CONFLICT(month, provider, model) DO UPDATE SET
           call_count=excluded.call_count,
           pending_calls=excluded.pending_calls,
           partial_calls=excluded.partial_calls,
           estimated_calls=excluded.estimated_calls,
           estimated_input_tokens=excluded.estimated_input_tokens,
           estimated_output_tokens=excluded.estimated_output_tokens,
           input_hit_tokens=excluded.input_hit_tokens,
           input_miss_tokens=excluded.input_miss_tokens,
           output_tokens=excluded.output_tokens,
           cost_micro_cny=excluded.cost_micro_cny,
           billed_units=excluded.billed_units,
           platform_fault_micro_cny=excluded.platform_fault_micro_cny,
           hold_overrun_micro_cny=excluded.hold_overrun_micro_cny,
           abort_risk_micro_cny=excluded.abort_risk_micro_cny,
           updated_at=excluded.updated_at",
        &[
            month.into(),
            provider.into(),
            model.into(),
            decimal(bounded(calls)?),
            decimal(bounded(pending_calls)?),
            decimal(bounded(partial_calls)?),
            decimal(bounded(estimated_calls)?),
            decimal(bounded(estimated_input_tokens)?),
            decimal(bounded(estimated_output_tokens)?),
            decimal(bounded(input_hit_tokens)?),
            decimal(bounded(input_miss_tokens)?),
            decimal(bounded(output_tokens)?),
            decimal(bounded(cost_micro_cny)?),
            decimal(bounded(billed_units)?),
            decimal(bounded(platform_fault_micro_cny)?),
            decimal(bounded(hold_overrun_micro_cny)?),
            decimal(bounded(abort_risk_micro_cny)?),
            integer(now)?,
        ],
    )
}

fn upsert_period(
    db: &D1Database,
    credit_period_id: &str,
    order_id: &str,
    delta: &PeriodDelta,
    existing: Option<&ExistingPeriod>,
    now: i64,
) -> ApiResult<D1PreparedStatement> {
    let calls = add_checked(existing.map_or(0, |row| row.call_count.wide()), delta.calls)?;
    let cost = add_checked(
        existing.map_or(0, |row| row.cost_micro_cny.wide()),
        delta.cost_micro_cny,
    )?;
    prepare(
        db,
        "INSERT INTO billing_period_cost_rollup
         (credit_period_id, order_id, cost_micro_cny, call_count, updated_at)
         VALUES (?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), ?)
         ON CONFLICT(credit_period_id) DO UPDATE SET
           order_id=excluded.order_id, cost_micro_cny=excluded.cost_micro_cny,
           call_count=excluded.call_count, updated_at=excluded.updated_at",
        &[
            credit_period_id.into(),
            order_id.into(),
            decimal(bounded(cost)?),
            decimal(bounded(calls)?),
            integer(now)?,
        ],
    )
}

async fn commit_batch(
    db: &D1Database,
    cursor: Option<Amount>,
    rows: &[ProcurementRow],
    now: i64,
) -> Result<(), CommitFailure> {
    let mut monthly: BTreeMap<(String, String, String), MonthlyDelta> = BTreeMap::new();
    let mut periods: BTreeMap<(String, String), PeriodDelta> = BTreeMap::new();
    for row in rows {
        let month = shanghai_month_key(row.occurred_at);
        let monthly_delta = monthly
            .entry((month, row.provider.clone(), row.model.clone()))
            .or_default();
        monthly_delta.pending_calls += i128::from(row.metering_status == "PENDING");
        monthly_delta.partial_calls += i128::from(row.metering_status == "PARTIAL");
        monthly_delta.estimated_calls += i128::from(row.metering_status == "ESTIMATED");
        monthly_delta.calls = monthly_delta
            .calls
            .checked_add(1)
            .ok_or(CommitFailure::Database)?;
        monthly_delta.estimated_input_tokens = monthly_delta
            .estimated_input_tokens
            .checked_add(row.estimated_input_tokens.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.estimated_output_tokens = monthly_delta
            .estimated_output_tokens
            .checked_add(row.estimated_output_tokens.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.input_hit_tokens = monthly_delta
            .input_hit_tokens
            .checked_add(row.input_hit_tokens.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.input_miss_tokens = monthly_delta
            .input_miss_tokens
            .checked_add(row.input_miss_tokens.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.output_tokens = monthly_delta
            .output_tokens
            .checked_add(row.output_tokens.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.cost_micro_cny = monthly_delta
            .cost_micro_cny
            .checked_add(row.cost_micro_cny.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.billed_units = monthly_delta
            .billed_units
            .checked_add(row.billed_units.wide())
            .ok_or(CommitFailure::Database)?;
        if row.attribution == "PLATFORM_FAULT" {
            monthly_delta.platform_fault_micro_cny = monthly_delta
                .platform_fault_micro_cny
                .checked_add(row.cost_micro_cny.wide())
                .ok_or(CommitFailure::Database)?;
        }
        monthly_delta.hold_overrun_micro_cny = monthly_delta
            .hold_overrun_micro_cny
            .checked_add(row.hold_overrun_micro_cny.wide())
            .ok_or(CommitFailure::Database)?;
        monthly_delta.abort_risk_micro_cny = monthly_delta
            .abort_risk_micro_cny
            .checked_add(row.abort_risk_micro_cny.wide())
            .ok_or(CommitFailure::Database)?;
        let period_delta = periods
            .entry((row.credit_period_id.clone(), row.order_id.clone()))
            .or_default();
        period_delta.calls = period_delta
            .calls
            .checked_add(1)
            .ok_or(CommitFailure::Database)?;
        period_delta.cost_micro_cny = period_delta
            .cost_micro_cny
            .checked_add(row.cost_micro_cny.wide())
            .ok_or(CommitFailure::Database)?;
    }
    let months: BTreeSet<String> = monthly.keys().map(|(month, _, _)| month.clone()).collect();
    let period_ids: BTreeSet<String> = periods.keys().map(|(id, _)| id.clone()).collect();
    let [existing_monthly, existing_period] = storage::batch_read(
        db,
        [
            existing_months(db, &months).map_err(|_| CommitFailure::Database)?,
            existing_periods(db, &period_ids).map_err(|_| CommitFailure::Database)?,
        ],
    )
    .await
    .map_err(|_| CommitFailure::Database)?;
    let monthly_map: BTreeMap<(String, String, String), ExistingMonthly> =
        storage::rows::<ExistingMonthly>(&existing_monthly)
            .map_err(|_| CommitFailure::Database)?
            .into_iter()
            .map(|row| {
                (
                    (row.month.clone(), row.provider.clone(), row.model.clone()),
                    row,
                )
            })
            .collect();
    let period_map: BTreeMap<String, ExistingPeriod> =
        storage::rows::<ExistingPeriod>(&existing_period)
            .map_err(|_| CommitFailure::Database)?
            .into_iter()
            .map(|row| (row.credit_period_id.clone(), row))
            .collect();
    let guard_statement = match cursor {
        None => guard(
            db,
            "NOT EXISTS (SELECT 1 FROM billing_rollup_cursor WHERE job_name=?)",
            &[JOB_NAME.into()],
        )
        .map_err(|_| CommitFailure::Database)?,
        Some(value) => guard(
            db,
            "EXISTS (SELECT 1 FROM billing_rollup_cursor WHERE job_name=? AND last_seq=CAST(? AS INTEGER))",
            &[JOB_NAME.into(), decimal(value)],
        )
        .map_err(|_| CommitFailure::Database)?,
    };
    let mut statements = vec![guard_statement];
    for ((month, provider, model), delta) in &monthly {
        statements.push(
            upsert_monthly(
                db,
                month,
                provider,
                model,
                delta,
                monthly_map.get(&(month.clone(), provider.clone(), model.clone())),
                now,
            )
            .map_err(|_| CommitFailure::Database)?,
        );
    }
    for ((period_id, order_id), delta) in &periods {
        statements.push(
            upsert_period(
                db,
                period_id,
                order_id,
                delta,
                period_map.get(period_id),
                now,
            )
            .map_err(|_| CommitFailure::Database)?,
        );
    }
    let last = rows.last().map_or(Amount::ZERO, |row| row.seq);
    statements.push(
        prepare(
            db,
            "INSERT INTO billing_rollup_cursor (job_name, last_seq, updated_at)
             VALUES (?, CAST(? AS INTEGER), ?)
             ON CONFLICT(job_name) DO UPDATE SET
               last_seq=excluded.last_seq, updated_at=excluded.updated_at",
            &[
                JOB_NAME.into(),
                decimal(last),
                integer(now).map_err(|_| CommitFailure::Database)?,
            ],
        )
        .map_err(|_| CommitFailure::Database)?,
    );
    storage::commit(db, statements).await.map(|_| ())
}

pub(crate) async fn run(db: &D1Database, now: i64, deadline: i64) -> ApiResult<Progress> {
    let mut processed = 0usize;
    let mut batches = 0u32;
    while batches < MAX_BATCHES {
        if storage::now() >= deadline {
            break;
        }
        let mut committed = 0usize;
        for attempt in 0..4 {
            let cursor = read_cursor(db).await?;
            let rows = fetch_batch(db, cursor.unwrap_or(Amount::ZERO)).await?;
            if rows.is_empty() {
                return Ok(Progress { processed });
            }
            match commit_batch(db, cursor, &rows, now).await {
                Ok(()) => {
                    committed = rows.len();
                    break;
                }
                Err(CommitFailure::GuardRejected) if attempt < 3 => {}
                Err(CommitFailure::GuardRejected) => return Err(ApiError::VERSION_CONFLICT),
                Err(CommitFailure::Database) => return Err(ApiError::BILLING_UNAVAILABLE),
            }
        }
        if committed == 0 {
            break;
        }
        processed += committed;
        batches += 1;
        if committed < BATCH_SIZE {
            break;
        }
    }
    Ok(Progress { processed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shanghai_month_boundaries_follow_utc_plus_eight() {
        assert_eq!(shanghai_month_key(0), "1970-01");
        assert_eq!(shanghai_month_key(1_798_732_800_000), "2027-01");
        assert_eq!(shanghai_month_key(1_798_732_799_999), "2026-12");
        assert_eq!(
            month_bounds("2027-01"),
            Some((1_798_732_800_000, 1_801_411_200_000))
        );
        assert_eq!(month_bounds("2027-13"), None);
        assert_eq!(month_bounds("0000-01"), None);
        assert_eq!(month_bounds("2027-1"), None);
    }
}
