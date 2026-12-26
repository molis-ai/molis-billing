use serde::{Deserialize, Serialize};
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::{ApiError, ApiResult, valid_id},
    identity::{Owner, OwnerKind},
    storage::{decimal, guard, integer, prepare},
    units::Amount,
};

use super::super::model::{CreditPeriod, CreditScope, Delta, SYSTEM};
use super::holds::Hold;

pub(super) const INSUFFICIENT: ApiError = ApiError::INSUFFICIENT_CREDITS;
pub(super) const INVALID: ApiError = ApiError::INVALID_REQUEST;
pub(super) const CLOCK_TOLERANCE_MS: i64 = 5_000;
pub(super) const AI_HOLD_TTL_MS: i64 = 180_000;
pub(super) const HOLD_LIFETIME_MS: i64 = 900_000;
pub(super) const MAX_RENEWALS: i64 = 15;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Usage {
    pub(super) calling_service: String,
    pub(super) actor_user_id: String,
    pub(super) product: String,
    pub(super) owner: Owner,
    pub(super) reference_id: String,
    pub(super) occurred_at: i64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct HoldRequest {
    #[serde(flatten)]
    pub(super) usage: Usage,
    pub(super) amount: Amount,
    pub(super) expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) task: Option<TaskContext>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct TaskContext {
    pub(super) task_id: Option<String>,
    pub(super) task_type: String,
    pub(super) call_type: String,
    pub(super) task_detail: Option<String>,
}

impl TaskContext {
    pub(super) fn validate(&self, usage: &Usage) -> ApiResult<()> {
        const TYPES: [&str; 9] = [
            "CHAT", "TASK", "DOCUMENT", "SUMMARY", "TITLE", "MEMORY", "REVIEW", "SYSTEM", "OTHER",
        ];
        if usage.calling_service != "molis-work"
            || !TYPES.contains(&self.task_type.as_str())
            || !TYPES.contains(&self.call_type.as_str())
            || self.task_id.as_ref().is_some_and(|id| !valid_id(id))
            || self.task_detail.as_ref().is_some_and(|title| {
                usage.owner.kind != OwnerKind::User
                    || title.is_empty()
                    || title.trim() != title
                    || title.chars().count() > 80
                    || title.chars().any(char::is_control)
            })
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ConsumeRequest {
    #[serde(flatten)]
    pub(super) usage: Usage,
    pub(super) amount: Amount,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Segment {
    pub(super) occurred_at: i64,
    pub(super) amount: Amount,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SettleRequest {
    #[serde(flatten)]
    pub(super) usage: Usage,
    pub(super) segments: Vec<Segment>,
}

#[derive(Deserialize)]
pub(super) struct AuditDetails {
    pub(super) details_json: String,
}

impl Usage {
    pub(super) fn validate(&self, now: i64) -> ApiResult<()> {
        if self.product != "WORK"
            || !valid_id(&self.calling_service)
            || self.calling_service == SYSTEM
            || !valid_id(&self.actor_user_id)
            || !valid_id(&self.owner.id)
            || !valid_id(&self.reference_id)
            || self.occurred_at < 0
            || self.occurred_at > now.saturating_add(CLOCK_TOLERANCE_MS)
        {
            return Err(INVALID);
        }
        if self.owner.kind == OwnerKind::User && self.owner.id != self.actor_user_id {
            return Err(ApiError::FORBIDDEN);
        }
        Ok(())
    }

    pub(super) fn scope(&self) -> CreditScope<'_> {
        CreditScope {
            owner: &self.owner,
            product: &self.product,
        }
    }
}

impl HoldRequest {
    pub(super) fn expires_at(&self, now: i64) -> ApiResult<i64> {
        self.expires_at.map_or_else(
            || {
                now.checked_add(AI_HOLD_TTL_MS)
                    .ok_or(ApiError::BILLING_UNAVAILABLE)
            },
            Ok,
        )
    }
}

pub(super) enum Operation<'a> {
    Hold(&'a HoldRequest),
    Consume(&'a ConsumeRequest),
    Settle(&'a str, Segment),
    Release(&'a str),
    Renew(&'a str, i64),
}

impl Operation<'_> {
    pub(super) const fn kind(&self) -> &'static str {
        match self {
            Self::Hold(_) => "billing.credit.hold",
            Self::Consume(_) => "billing.credit.consume",
            Self::Settle(..) => "billing.credit.settle",
            Self::Release(_) => "billing.credit.release",
            Self::Renew(..) => "billing.credit.hold.renew",
        }
    }
}

pub(super) struct Mutation {
    pub(super) statements: Vec<D1PreparedStatement>,
    pub(super) period_id: Option<String>,
    pub(super) hold: Option<Hold>,
    pub(super) ledger_hold: bool,
    pub(super) kind: &'static str,
    pub(super) delta: Delta,
    pub(super) occurred_at: i64,
    pub(super) amount: Option<Amount>,
    pub(super) remaining_available: Option<Amount>,
}

impl Mutation {
    pub(super) fn debit(period: &CreditPeriod, at: i64, amount: Amount, delta: Delta) -> Self {
        Self {
            statements: Vec::new(),
            period_id: Some(period.id.clone()),
            hold: None,
            ledger_hold: false,
            kind: "CONSUME",
            delta,
            occurred_at: at,
            amount: Some(amount),
            remaining_available: None,
        }
    }
}

pub(in crate::credit) fn update_period(
    db: &D1Database,
    period: &CreditPeriod,
    delta: &Delta,
    now: i64,
) -> ApiResult<[D1PreparedStatement; 2]> {
    Ok([
        guard(
            db,
            "EXISTS (SELECT 1 FROM billing_credit_period WHERE id=? AND version=? AND status=?)",
            &[
                period.id.as_str().into(),
                integer(period.version)?,
                period.status.as_str().into(),
            ],
        )?,
        prepare(
            db,
            "UPDATE billing_credit_period
                  SET granted=CAST(? AS INTEGER), available=CAST(? AS INTEGER),
                      reserved=CAST(? AS INTEGER), consumed=CAST(? AS INTEGER),
                      expired=CAST(? AS INTEGER), updated_at=?, version=version+1
                  WHERE id=? AND version=?",
            &[
                decimal(period.granted.apply(delta.granted)?),
                decimal(period.available.apply(delta.available)?),
                decimal(period.reserved.apply(delta.reserved)?),
                decimal(period.consumed.apply(delta.consumed)?),
                decimal(period.expired.apply(delta.expired)?),
                integer(now)?,
                period.id.as_str().into(),
                integer(period.version)?,
            ],
        )?,
    ])
}
