use serde::{Deserialize, Serialize};
use serde_json::json;
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::{ApiError, ApiResult, generated_id as new_id},
    storage::{decimal, guard, integer, prepare},
    units::Amount,
};

use super::super::model::{CreditPeriod, CreditScope, Delta};
use super::{
    runner::Write,
    types::{HoldRequest, INSUFFICIENT, INVALID, Mutation, Usage, update_period},
};

#[derive(Clone, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(in crate::credit) struct Hold {
    pub(crate) id: String,
    pub(crate) credit_period_id: String,
    pub(crate) reference_id: String,
    pub(crate) status: &'static str,
    pub(crate) amount: Amount,
    pub(crate) reserved: Amount,
    pub(crate) settled: Amount,
    pub(crate) released: Amount,
    pub(crate) expired: Amount,
    pub(crate) expires_at: i64,
    pub(crate) renew_count: i64,
}

#[derive(Deserialize)]
pub(in crate::credit) struct HoldRow {
    pub(super) id: String,
    pub(super) credit_period_id: String,
    pub(super) reference_id: String,
    pub(crate) actor_user_id: String,
    pub(super) calling_service: String,
    pub(super) status: HoldStatus,
    pub(super) upgraded: u8,
    pub(super) amount: Amount,
    pub(super) reserved: Amount,
    pub(super) settled: Amount,
    pub(super) released: Amount,
    pub(super) expired: Amount,
    pub(crate) expires_at: i64,
    pub(super) occurred_at: i64,
    pub(super) created_at: i64,
    pub(super) version: i64,
    pub(super) renew_count: i64,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum HoldStatus {
    Open,
    Closed,
    Expired,
}

impl HoldStatus {
    pub(in crate::credit) const fn as_str(self) -> &'static str {
        match self {
            Self::Open => "OPEN",
            Self::Closed => "CLOSED",
            Self::Expired => "EXPIRED",
        }
    }
}

impl Hold {
    // A release can only return value to its own, still usable credit period.
    pub(in crate::credit) fn clear_reservation(
        &mut self,
        period: &CreditPeriod,
        at: i64,
    ) -> ApiResult<Delta> {
        let amount = self.reserved.wide();
        self.reserved = Amount::ZERO;
        let mut delta = Delta {
            reserved: -amount,
            ..Delta::default()
        };
        if period.status == "ACTIVE" && at < period.expires_at {
            self.released = self.released.apply(amount)?;
            delta.available = amount;
        } else {
            self.expired = self.expired.apply(amount)?;
            delta.expired = amount;
        }
        Ok(delta)
    }
}

impl HoldRow {
    pub(in crate::credit) fn snapshot(&self) -> Hold {
        Hold {
            id: self.id.clone(),
            credit_period_id: self.credit_period_id.clone(),
            reference_id: self.reference_id.clone(),
            status: self.status.as_str(),
            amount: self.amount,
            reserved: self.reserved,
            settled: self.settled,
            released: self.released,
            expired: self.expired,
            expires_at: self.expires_at,
            renew_count: self.renew_count,
        }
    }

    pub(super) fn verify(&self, usage: &Usage) -> ApiResult<()> {
        if self.actor_user_id != usage.actor_user_id
            || self.calling_service != usage.calling_service
            || self.reference_id != usage.reference_id
        {
            return Err(ApiError::NOT_FOUND);
        }
        if usage.occurred_at < self.occurred_at {
            return Err(INVALID);
        }
        Ok(())
    }

    pub(in crate::credit) fn update(
        &self,
        db: &D1Database,
        updated: &Hold,
        now: i64,
    ) -> ApiResult<[D1PreparedStatement; 2]> {
        Ok([
            guard(db, "EXISTS (SELECT 1 FROM billing_credit_hold WHERE id=? AND version=?)",
                  &[self.id.as_str().into(), integer(self.version)?])?,
            prepare(db, "UPDATE billing_credit_hold
                      SET reserved=CAST(? AS INTEGER), settled=CAST(? AS INTEGER), released=CAST(? AS INTEGER), expired=CAST(? AS INTEGER), status=?, updated_at=?, version=version+1
                      WHERE id=? AND version=?",
                 &[decimal(updated.reserved), decimal(updated.settled), decimal(updated.released),
                   decimal(updated.expired), updated.status.into(), integer(now)?, self.id.as_str().into(),
                   integer(self.version)?])?,
        ])
    }

    pub(super) fn update_renew(
        &self,
        db: &D1Database,
        updated: &Hold,
        now: i64,
    ) -> ApiResult<[D1PreparedStatement; 2]> {
        Ok([
            guard(
                db,
                "EXISTS (SELECT 1 FROM billing_credit_hold WHERE id=? AND version=? AND status='OPEN' AND renew_count=?)",
                &[
                    self.id.as_str().into(),
                    integer(self.version)?,
                    integer(self.renew_count)?,
                ],
            )?,
            prepare(
                db,
                "UPDATE billing_credit_hold
                 SET expires_at=?, renew_count=?, updated_at=?, version=version+1
                 WHERE id=? AND version=?",
                &[
                    integer(updated.expires_at)?,
                    integer(updated.renew_count)?,
                    integer(now)?,
                    self.id.as_str().into(),
                    integer(self.version)?,
                ],
            )?,
        ])
    }
}

pub(in crate::credit) async fn find_hold(
    db: &D1Database,
    scope: &CreditScope<'_>,
    id: &str,
) -> ApiResult<HoldRow> {
    read_hold(db, scope, id)?
        .first(None)
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
        .ok_or(ApiError::NOT_FOUND)
}

pub(in crate::credit) fn read_hold(
    db: &D1Database,
    scope: &CreditScope<'_>,
    id: &str,
) -> ApiResult<D1PreparedStatement> {
    let mut values = scope.values().to_vec();
    values.push(id.into());
    prepare(
        db,
        "SELECT EXISTS (SELECT 1 FROM billing_credit_ledger l
                    WHERE l.credit_period_id=billing_credit_hold.credit_period_id
                      AND l.kind='EXPIRE' AND l.reference_id IS NOT NULL) AS upgraded,
                    id, credit_period_id, reference_id, actor_user_id, calling_service,
                    status, CAST(amount AS TEXT) AS amount,
                    CAST(reserved AS TEXT) AS reserved,
                    CAST(settled AS TEXT) AS settled,
                    CAST(released AS TEXT) AS released,
                    CAST(expired AS TEXT) AS expired, expires_at, occurred_at, created_at, version,
                    renew_count
              FROM billing_credit_hold WHERE product=? AND owner_kind=? AND owner_id=? AND id=?",
        &values,
    )
}

impl Write<'_> {
    pub(super) fn open(
        &self,
        input: &HoldRequest,
        period: Option<CreditPeriod>,
    ) -> ApiResult<Mutation> {
        let expires_at = input.expires_at(self.now)?;
        if expires_at <= self.now {
            return Err(INVALID);
        }
        let scope = self.usage.scope();
        let period = match period {
            Some(period)
                if period.status == "ACTIVE"
                    && period.expires_at > self.now
                    && period.available >= input.amount =>
            {
                period
            }
            Some(period) => {
                let available = if period.status == "ACTIVE" && period.expires_at > self.now {
                    period.available
                } else {
                    Amount::ZERO
                };
                return Err(INSUFFICIENT.with_data(json!({ "available": available })));
            }
            None => {
                return Err(INSUFFICIENT.with_data(json!({ "available": Amount::ZERO })));
            }
        };
        let remaining_available = period.available.apply(-input.amount.wide())?;
        let hold = Hold {
            id: new_id(),
            credit_period_id: period.id.clone(),
            reference_id: self.usage.reference_id.clone(),
            status: "OPEN",
            amount: input.amount,
            reserved: input.amount,
            settled: Amount::ZERO,
            released: Amount::ZERO,
            expired: Amount::ZERO,
            expires_at,
            renew_count: 0,
        };
        let mut values = vec![hold.id.as_str().into(), period.id.as_str().into()];
        values.extend(scope.values());
        values.extend([
            self.usage.reference_id.as_str().into(),
            self.usage.actor_user_id.as_str().into(),
            self.usage.calling_service.as_str().into(),
            self.events.id.into(),
            decimal(input.amount),
            decimal(input.amount),
            integer(self.usage.occurred_at)?,
            integer(self.now)?,
            integer(expires_at)?,
            integer(self.now)?,
        ]);
        let task = input.task.as_ref();
        let optional = |text: Option<&str>| text.map_or(JsValue::NULL, JsValue::from_str);
        values.extend([
            optional(task.and_then(|t| t.task_id.as_deref())),
            optional(task.map(|t| t.task_type.as_str())),
            optional(task.map(|t| t.call_type.as_str())),
            optional(task.and_then(|t| t.task_detail.as_deref())),
        ]);
        let delta = Delta {
            available: -input.amount.wide(),
            reserved: input.amount.wide(),
            ..Delta::default()
        };
        let mut statements = update_period(self.db, &period, &delta, self.now)?.to_vec();
        statements.push(prepare(self.db, "INSERT INTO billing_credit_hold
            (id, credit_period_id, product, owner_kind, owner_id, reference_id, actor_user_id, calling_service,
             request_id, status, amount, reserved, settled, released, expired, occurred_at, created_at, expires_at, updated_at,
             billing_task_id, task_type, call_type, task_detail)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', CAST(? AS INTEGER), CAST(? AS INTEGER), 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?)", &values)?);
        Ok(Mutation {
            statements,
            period_id: Some(period.id),
            hold: Some(hold),
            ledger_hold: true,
            kind: "HOLD",
            delta,
            occurred_at: self.usage.occurred_at,
            amount: None,
            remaining_available: Some(remaining_available),
        })
    }

    pub(super) fn release(
        &self,
        row: HoldRow,
        period: Option<CreditPeriod>,
    ) -> ApiResult<Mutation> {
        let mut hold = row.snapshot();
        let mut mutation = Mutation {
            statements: Vec::new(),
            period_id: None,
            hold: None,
            ledger_hold: true,
            kind: "RELEASE",
            delta: Delta::default(),
            occurred_at: self.usage.occurred_at,
            amount: None,
            remaining_available: None,
        };
        // The upgrade EXPIRE already accounted for the unused reservation.
        // Close its settlement window without moving any units back to available.
        if row.upgraded != 0 && row.status == HoldStatus::Expired {
            hold.status = "CLOSED";
            mutation
                .statements
                .extend(row.update(self.db, &hold, self.now)?);
        } else if row.status == HoldStatus::Open {
            let period = period.ok_or(ApiError::BILLING_UNAVAILABLE)?;
            if period.id != row.credit_period_id {
                return Err(ApiError::BILLING_UNAVAILABLE);
            }
            mutation.period_id = Some(period.id.clone());
            mutation.delta = hold.clear_reservation(&period, self.now)?;
            hold.status = "CLOSED";
            mutation
                .statements
                .extend(row.update(self.db, &hold, self.now)?);
            mutation
                .statements
                .extend(update_period(self.db, &period, &mutation.delta, self.now)?);
        }
        mutation.hold = Some(hold);
        Ok(mutation)
    }
}
