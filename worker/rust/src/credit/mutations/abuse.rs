use serde::Deserialize;
use serde_json::json;
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement};

use super::procurement::{Attribution, ProcurementRequest, TerminationReason, UsageSource};
use crate::core::{
    http::{ApiError, ApiResult},
    idempotency::digest,
    identity::Owner,
    storage::{decimal, guard, integer, prepare},
    units::Amount,
};

const CONSECUTIVE_ABORT_LIMIT: i64 = 3;
const DAILY_RISK_LIMIT_MICRO_CNY: i128 = 1_000_000;
const SHANGHAI_OFFSET_MS: i64 = 8 * 60 * 60 * 1_000;
const DAY_MS: i64 = 24 * 60 * 60 * 1_000;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum Status {
    Normal,
    Limited,
}

impl Status {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "NORMAL",
            Self::Limited => "LIMITED",
        }
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum Policy {
    Normal,
    ForceNonStreamAndCapInput,
}

impl Policy {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "NORMAL",
            Self::ForceNonStreamAndCapInput => "FORCE_NON_STREAM_AND_CAP_INPUT",
        }
    }
}

#[derive(Deserialize)]
pub(super) struct AbuseRow {
    id: String,
    day_key: String,
    consecutive_aborts: i64,
    daily_risk_micro_cny: Amount,
    status: Status,
    policy: Policy,
    triggered_at: Option<i64>,
    trigger_reason: Option<String>,
    released_at: Option<i64>,
    released_by: Option<String>,
    updated_at: i64,
}

pub(super) fn read(
    db: &D1Database,
    owner: &Owner,
    actor_user_id: &str,
) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT id, day_key, consecutive_aborts,
                CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny, status, policy,
                triggered_at, trigger_reason, released_at, released_by, updated_at
         FROM billing_abuse_state
         WHERE owner_kind=? AND owner_id=? AND actor_user_id=?",
        &[
            owner.kind.as_str().into(),
            owner.id.as_str().into(),
            actor_user_id.into(),
        ],
    )
}

pub(super) fn policy_name(row: Option<&AbuseRow>) -> &'static str {
    row.map_or("NORMAL", |row| row.policy.as_str())
}

pub(super) struct Update<'a> {
    pub(super) owner: &'a Owner,
    pub(super) actor_user_id: &'a str,
    pub(super) existing: Option<&'a AbuseRow>,
    pub(super) day_key: &'a str,
    pub(super) procurement: &'a ProcurementRequest,
    pub(super) now: i64,
}

// None preserves the streak, Some(false) resets it and Some(true) counts one abort.
fn abort_event(
    reason: TerminationReason,
    source: UsageSource,
    attribution: Attribution,
) -> Option<bool> {
    if attribution == Attribution::PlatformFault {
        return None;
    }
    match reason {
        TerminationReason::UserAbort => Some(source != UsageSource::Official),
        TerminationReason::NormalComplete => Some(false),
        TerminationReason::UpstreamError
        | TerminationReason::PlatformFault
        | TerminationReason::Unknown => None,
    }
}

pub(super) fn plan_update(
    db: &D1Database,
    update: &Update<'_>,
) -> ApiResult<Option<Vec<D1PreparedStatement>>> {
    let call = update.procurement;
    let Some(aborted) = abort_event(call.termination_reason, call.usage_source, call.attribution)
    else {
        return Ok(None);
    };
    let existing = update.existing;
    if existing.is_none() && !aborted {
        return Ok(None);
    }
    let same_day = existing.is_some_and(|row| row.day_key == update.day_key);
    if let Some(row) = existing
        && !aborted
        && row.status == Status::Normal
        && row.consecutive_aborts == 0
        && same_day
    {
        return Ok(None);
    }
    let base_daily = existing
        .filter(|_| same_day)
        .map_or(Amount::ZERO, |row| row.daily_risk_micro_cny);
    let consecutive = if aborted {
        existing
            .map_or(0, |row| row.consecutive_aborts)
            .checked_add(1)
            .ok_or(ApiError::BILLING_UNAVAILABLE)?
    } else {
        0
    };
    let daily = if aborted {
        base_daily.apply(call.abort_risk_micro_cny.wide())?
    } else {
        base_daily
    };
    let (status, policy, triggered_at, trigger_reason, released_at, released_by) = match existing {
        Some(row) if row.status == Status::Limited => (
            Status::Limited,
            row.policy,
            row.triggered_at,
            row.trigger_reason.clone(),
            row.released_at,
            row.released_by.clone(),
        ),
        _ if consecutive >= CONSECUTIVE_ABORT_LIMIT
            || daily.wide() >= DAILY_RISK_LIMIT_MICRO_CNY =>
        {
            let reason = if consecutive >= CONSECUTIVE_ABORT_LIMIT {
                "CONSECUTIVE_ABORTS"
            } else {
                "DAILY_RISK"
            };
            (
                Status::Limited,
                Policy::ForceNonStreamAndCapInput,
                Some(update.now),
                Some(reason.to_owned()),
                None,
                None,
            )
        }
        _ => (
            Status::Normal,
            Policy::Normal,
            existing.and_then(|row| row.triggered_at),
            existing.and_then(|row| row.trigger_reason.clone()),
            existing.and_then(|row| row.released_at),
            existing.and_then(|row| row.released_by.clone()),
        ),
    };
    let mut statements = Vec::with_capacity(2);
    if let Some(row) = existing {
        statements.push(guard(
            db,
            "EXISTS (SELECT 1 FROM billing_abuse_state WHERE id=? AND updated_at=? AND day_key=?
             AND consecutive_aborts=? AND daily_risk_micro_cny=CAST(? AS INTEGER) AND status=? AND policy=?)",
            &[
                row.id.as_str().into(),
                integer(row.updated_at)?,
                row.day_key.as_str().into(),
                integer(row.consecutive_aborts)?,
                decimal(row.daily_risk_micro_cny),
                row.status.as_str().into(),
                row.policy.as_str().into(),
            ],
        )?);
        statements.push(prepare(
            db,
            "UPDATE billing_abuse_state
             SET day_key=?, consecutive_aborts=?, daily_risk_micro_cny=CAST(? AS INTEGER),
                 status=?, policy=?, triggered_at=?, trigger_reason=?, released_at=?,
                 released_by=?, updated_at=?
             WHERE id=?",
            &[
                update.day_key.into(),
                integer(consecutive)?,
                decimal(daily),
                status.as_str().into(),
                policy.as_str().into(),
                optional_integer(triggered_at)?,
                optional_text(trigger_reason.as_deref()),
                optional_integer(released_at)?,
                optional_text(released_by.as_deref()),
                integer(update.now)?,
                row.id.as_str().into(),
            ],
        )?);
    } else {
        let id = format!(
            "abuse-{}",
            digest(&json!([
                update.owner.kind.as_str(),
                update.owner.id.as_str(),
                update.actor_user_id
            ]))
        );
        statements.push(guard(
            db,
            "NOT EXISTS (SELECT 1 FROM billing_abuse_state
             WHERE owner_kind=? AND owner_id=? AND actor_user_id=?)",
            &[
                update.owner.kind.as_str().into(),
                update.owner.id.as_str().into(),
                update.actor_user_id.into(),
            ],
        )?);
        statements.push(prepare(
            db,
            "INSERT INTO billing_abuse_state
             (id, owner_kind, owner_id, actor_user_id, day_key, consecutive_aborts,
              daily_risk_micro_cny, status, policy, triggered_at, trigger_reason, released_at,
              released_by, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?, ?)",
            &[
                id.as_str().into(),
                update.owner.kind.as_str().into(),
                update.owner.id.as_str().into(),
                update.actor_user_id.into(),
                update.day_key.into(),
                integer(consecutive)?,
                decimal(daily),
                status.as_str().into(),
                policy.as_str().into(),
                optional_integer(triggered_at)?,
                optional_text(trigger_reason.as_deref()),
                optional_integer(released_at)?,
                optional_text(released_by.as_deref()),
                integer(update.now)?,
            ],
        )?);
    }
    Ok(Some(statements))
}

fn optional_integer(value: Option<i64>) -> ApiResult<JsValue> {
    value.map_or(Ok(JsValue::NULL), integer)
}

fn optional_text(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, JsValue::from_str)
}

/// Asia/Shanghai has used a fixed UTC+8 offset since 1991.
pub(super) fn shanghai_day_key(at_ms: i64) -> String {
    let days = (at_ms + SHANGHAI_OFFSET_MS).div_euclid(DAY_MS);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_usage_is_only_an_abort_when_the_user_stopped() {
        for source in [
            UsageSource::PartialOfficial,
            UsageSource::FallbackEstimate,
            UsageSource::Zero,
        ] {
            assert_eq!(
                abort_event(TerminationReason::NormalComplete, source, Attribution::User),
                Some(false)
            );
            assert_eq!(
                abort_event(TerminationReason::UserAbort, source, Attribution::User),
                Some(true)
            );
            assert_eq!(
                abort_event(
                    TerminationReason::UserAbort,
                    source,
                    Attribution::PlatformFault
                ),
                None
            );
            for reason in [
                TerminationReason::UpstreamError,
                TerminationReason::PlatformFault,
                TerminationReason::Unknown,
            ] {
                assert_eq!(abort_event(reason, source, Attribution::User), None);
            }
        }
        assert_eq!(
            abort_event(
                TerminationReason::UserAbort,
                UsageSource::Official,
                Attribution::User
            ),
            Some(false)
        );
    }

    #[test]
    fn shanghai_day_keys_follow_utc_plus_eight() {
        assert_eq!(shanghai_day_key(0), "1970-01-01");
        assert_eq!(shanghai_day_key(-8 * 60 * 60 * 1_000 - 1), "1969-12-31");
        assert_eq!(shanghai_day_key(1_798_732_800_000), "2027-01-01");
        assert_eq!(shanghai_day_key(1_798_732_799_999), "2026-12-31");
    }
}
