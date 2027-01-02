use serde::Deserialize;
use serde_json::{Value, json};
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::{ApiError, ApiReply, ApiResult, generated_id as new_id},
    idempotency::{self, Audit, RECEIPT_TTL_MS, ReceiptKey, Success},
    storage::{self, CommitFailure, guard, integer, prepare},
    units::Amount,
};

use super::super::{
    model::{CreditPeriod, CreditScope, Delta, LedgerEntry},
    periods::sync_credit_periods,
    snapshot,
};
use super::{
    abuse::{self, AbuseRow, Update as AbuseUpdate, shanghai_day_key},
    holds::{HoldRow, HoldStatus, read_hold},
    procurement::{Attribution, ProcurementRequest, Record, UsageSource},
    runner::Write,
    types::{AuditDetails, INVALID, Usage, update_period},
};

const SETTLE_OPERATION: &str = "billing.credit.settle";
const RECONCILE_OPERATION: &str = "billing.credit.settle.reconciled";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CapRequest {
    #[serde(flatten)]
    pub(super) usage: Usage,
    pub(super) mode: String,
    pub(super) requested_units: Amount,
    pub(super) procurement: ProcurementRequest,
}

#[derive(Deserialize)]
struct CapPeriod {
    id: String,
    order_id: String,
    starts_at: i64,
    expires_at: i64,
    granted: Amount,
    available: Amount,
    reserved: Amount,
    consumed: Amount,
    expired: Amount,
    version: i64,
    status: String,
}

impl CapPeriod {
    fn into_credit_period(self) -> CreditPeriod {
        CreditPeriod {
            id: self.id,
            starts_at: self.starts_at,
            expires_at: self.expires_at,
            granted: self.granted,
            available: self.available,
            reserved: self.reserved,
            consumed: self.consumed,
            expired: self.expired,
            version: self.version,
            status: self.status,
        }
    }
}

fn held_period(
    db: &D1Database,
    scope: &CreditScope<'_>,
    id: &str,
) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        "SELECT p.id, p.order_id, p.starts_at, p.expires_at, p.version, p.status,
                CAST(p.granted AS TEXT) AS granted,
                CAST(p.available AS TEXT) AS available,
                CAST(p.reserved AS TEXT) AS reserved,
                CAST(p.consumed AS TEXT) AS consumed,
                CAST(p.expired AS TEXT) AS expired
         FROM billing_credit_period p JOIN billing_credit_hold h ON h.credit_period_id=p.id
         WHERE h.id=? AND h.product=? AND h.owner_kind=? AND h.owner_id=?",
        &[
            id.into(),
            scope.product.into(),
            scope.owner.kind.as_str().into(),
            scope.owner.id.as_str().into(),
        ],
    )
}

fn reconcile_reason(row: &HoldRow, now: i64) -> &'static str {
    match row.status {
        HoldStatus::Closed => "HOLD_CLOSED",
        HoldStatus::Expired => "HOLD_EXPIRED",
        HoldStatus::Open if now >= row.expires_at => "HOLD_EXPIRED",
        HoldStatus::Open => "PERIOD_EXPIRED",
    }
}

fn stored_attempt(details_json: &str, hash: &str) -> ApiResult<ApiReply> {
    let details: Value =
        serde_json::from_str(details_json).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    if details["requestHash"].as_str() != Some(hash) {
        return Err(ApiError::IDEMPOTENCY_CONFLICT);
    }
    Ok(ApiReply {
        status: 200,
        body: details["result"].clone(),
    })
}

impl Write<'_> {
    pub(super) async fn settle_cap_to_hold(
        &self,
        id: &str,
        input: &CapRequest,
        body: &Value,
    ) -> ApiResult<ApiReply> {
        if input.mode != "CAP_TO_HOLD" {
            return Err(INVALID);
        }
        input.procurement.validate_input(self.usage, self.now)?;
        let scope = self.usage.scope();
        let key = ReceiptKey {
            calling_service: &self.usage.calling_service,
            actor_user_id: &self.usage.actor_user_id,
            operation: SETTLE_OPERATION,
            product: &self.usage.product,
            owner: &self.usage.owner,
            key: self.idempotency_key,
        };
        let hash = key.request_hash(id, body);
        let attempt_audit_id = format!(
            "credit-attempt-{}",
            idempotency::digest(&json!(input.procurement.attempt_id))
        );
        for _ in 0..4 {
            let [timeout, archive, grant] = snapshot::probes(self.db, &scope, self.now)?;
            let abuse_read = abuse::read(self.db, &self.usage.owner, &self.usage.actor_user_id)?;
            let attempt_read = prepare(
                self.db,
                "SELECT details_json FROM billing_audit WHERE id=?",
                &[attempt_audit_id.as_str().into()],
            )?;
            let [
                receipt,
                attempt,
                timeout,
                archive,
                grant,
                hold,
                period,
                abuse,
            ] = storage::batch_read(
                self.db,
                [
                    key.read(self.db, self.now)?,
                    attempt_read,
                    timeout,
                    archive,
                    grant,
                    read_hold(self.db, &scope, id)?,
                    held_period(self.db, &scope, id)?,
                    abuse_read,
                ],
            )
            .await?;
            let row = storage::first_row::<HoldRow>(&hold)?.ok_or(ApiError::NOT_FOUND)?;
            row.verify(self.usage)?;
            let receipt = idempotency::Receipt::verify(storage::first_row(&receipt)?, &hash)?;
            if let Some(receipt) = receipt {
                return ApiReply::stored(receipt.response_status, &receipt.response_json);
            }
            if let Some(audit) = storage::first_row::<AuditDetails>(&attempt)? {
                return stored_attempt(&audit.details_json, &hash);
            }
            if snapshot::due([&timeout, &archive, &grant])? {
                sync_credit_periods(self.db, &scope, self.now, self.events).await?;
                continue;
            }
            let period_row =
                storage::first_row::<CapPeriod>(&period)?.ok_or(ApiError::BILLING_UNAVAILABLE)?;
            if period_row.id != row.credit_period_id {
                return Err(ApiError::BILLING_UNAVAILABLE);
            }
            let order_id = period_row.order_id.clone();
            let period = period_row.into_credit_period();
            let abuse_row = storage::first_row::<AbuseRow>(&abuse)?;
            let occurred_at = input
                .procurement
                .occurred_at
                .unwrap_or(self.usage.occurred_at);
            // An upgrade moved the outstanding reservation into expired. Only work
            // that actually predates the cutover can still draw on that amount.
            let before_cutover = row.created_at.max(row.occurred_at)..period.expires_at;
            let upgraded = row.upgraded != 0
                && row.status == HoldStatus::Expired
                && period.status == "EXPIRED"
                && row.expired != Amount::ZERO
                && self.now < row.expires_at
                && before_cutover.contains(&self.usage.occurred_at)
                && before_cutover.contains(&occurred_at);
            let active = row.status == HoldStatus::Open
                && self.now < row.expires_at
                && period.status == "ACTIVE"
                && self.now < period.expires_at;
            if !active && !upgraded {
                let reason = reconcile_reason(&row, self.now);
                if let Some(reply) = self
                    .commit_reconcile(&key, &hash, &attempt_audit_id, input, &row, reason)
                    .await?
                {
                    return Ok(reply);
                }
                continue;
            }
            let reserved = if upgraded { row.expired } else { row.reserved };
            input
                .procurement
                .validate_settlement(input.requested_units, reserved)?;
            let settled = if input.requested_units < reserved {
                input.requested_units
            } else {
                reserved
            };
            let released = reserved.apply(-settled.wide())?;
            let mut updated_hold = row.snapshot();
            updated_hold.reserved = Amount::ZERO;
            updated_hold.settled = updated_hold.settled.apply(settled.wide())?;
            updated_hold.status = "CLOSED";
            let mut settlement = Delta {
                consumed: settled.wide(),
                ..Delta::default()
            };
            // Procurement records the entire unbilled remainder in both cases.
            // Only an active reservation returns it to the available balance.
            let delta = if upgraded {
                updated_hold.expired = released;
                settlement.expired = -settled.wide();
                settlement
            } else {
                updated_hold.released = updated_hold.released.apply(released.wide())?;
                settlement.reserved = -settled.wide();
                Delta {
                    available: released.wide(),
                    reserved: -reserved.wide(),
                    ..settlement
                }
            };
            let settle_ledger_id = (settled != Amount::ZERO).then(new_id);
            let release_ledger_id = (!upgraded && released != Amount::ZERO).then(new_id);
            let record = Record {
                input: &input.procurement,
                hold_id: &row.id,
                credit_period_id: &period.id,
                order_id: &order_id,
                product: &self.usage.product,
                owner: &self.usage.owner,
                actor_user_id: &self.usage.actor_user_id,
                reserved,
                billed: settled,
                released,
                occurred_at,
                created_at: self.now,
            };
            let settled_segments: Vec<Value> = settle_ledger_id
                .as_ref()
                .map(|ledger_id| {
                    vec![json!({
                        "occurredAt": self.usage.occurred_at,
                        "amount": settled,
                        "ledgerId": ledger_id,
                    })]
                })
                .unwrap_or_default();
            let response = json!({
                "data": {
                    "hold": &updated_hold,
                    "settledSegments": settled_segments,
                    "procurement": record.response(),
                }
            });
            let detail = json!({
                "referenceId": self.usage.reference_id,
                "requestHash": hash,
                "attemptId": input.procurement.attempt_id,
                "result": response,
            });
            let audit = Audit {
                id: &attempt_audit_id,
                calling_service: &self.usage.calling_service,
                actor_user_id: Some(&self.usage.actor_user_id),
                operation: SETTLE_OPERATION,
                target_id: &row.id,
                product: &self.usage.product,
                owner: &self.usage.owner,
                request_id: self.events.id,
                details: &detail,
                created_at: self.now,
            };
            let mut batch = vec![
                guard(
                    self.db,
                    "NOT EXISTS (SELECT 1 FROM billing_audit WHERE id=?)",
                    &[attempt_audit_id.as_str().into()],
                )?,
                guard(
                    self.db,
                    "NOT EXISTS (SELECT 1 FROM billing_ai_procurement WHERE attempt_id=?)",
                    &[input.procurement.attempt_id.as_str().into()],
                )?,
            ];
            batch.extend(row.update(self.db, &updated_hold, self.now)?);
            batch.extend(update_period(self.db, &period, &delta, self.now)?);
            batch.push(audit.prepare(self.db)?);
            if let Some(ledger_id) = &settle_ledger_id {
                batch.push(
                    LedgerEntry {
                        id: ledger_id,
                        period_id: &period.id,
                        hold_id: Some(&row.id),
                        kind: "SETTLE",
                        delta: settlement,
                        reference: Some(&self.usage.reference_id),
                        actor: Some(&self.usage.actor_user_id),
                        occurred_at: self.usage.occurred_at,
                    }
                    .prepare(self.db, &audit)?,
                );
            }
            if let Some(ledger_id) = &release_ledger_id {
                batch.push(
                    LedgerEntry {
                        id: ledger_id,
                        period_id: &period.id,
                        hold_id: Some(&row.id),
                        kind: "RELEASE",
                        delta: Delta {
                            available: released.wide(),
                            reserved: -released.wide(),
                            ..Delta::default()
                        },
                        reference: Some(&self.usage.reference_id),
                        actor: Some(&self.usage.actor_user_id),
                        occurred_at: self.usage.occurred_at,
                    }
                    .prepare(self.db, &audit)?,
                );
            }
            batch.push(record.prepare(self.db)?);
            let day_key = shanghai_day_key(occurred_at);
            let platform_fault = input.procurement.attribution == Attribution::PlatformFault;
            let aborted = input.procurement.abort_risk_micro_cny != Amount::ZERO
                || (input.procurement.attribution == Attribution::User
                    && matches!(
                        input.procurement.usage_source,
                        UsageSource::FallbackEstimate | UsageSource::PartialOfficial
                    ));
            if let Some(statements) = abuse::plan_update(
                self.db,
                &AbuseUpdate {
                    owner: &self.usage.owner,
                    actor_user_id: &self.usage.actor_user_id,
                    existing: abuse_row.as_ref(),
                    day_key: &day_key,
                    abort_risk: input.procurement.abort_risk_micro_cny,
                    aborted,
                    platform_fault,
                    now: self.now,
                },
            )? {
                batch.extend(statements);
            }
            let committed = key
                .commit(
                    self.db,
                    batch,
                    Success {
                        request_hash: &hash,
                        response_status: 200,
                        response: &response,
                        audit_id: &attempt_audit_id,
                        created_at: self.now,
                        expires_at: self.now + RECEIPT_TTL_MS,
                    },
                )
                .await;
            match committed {
                Ok(_) => {
                    self.events.credit("settle", settled, None);
                    return Ok(ApiReply {
                        status: 200,
                        body: response,
                    });
                }
                Err(error) => {
                    if let Some(reply) = self.replay_cap(&key, &hash, &attempt_audit_id).await? {
                        return Ok(reply);
                    }
                    if error != CommitFailure::GuardRejected {
                        return Err(error.into_api_error());
                    }
                }
            }
        }
        Err(ApiError::VERSION_CONFLICT)
    }

    async fn commit_reconcile(
        &self,
        key: &ReceiptKey<'_>,
        hash: &str,
        attempt_audit_id: &str,
        input: &CapRequest,
        row: &HoldRow,
        reason: &'static str,
    ) -> ApiResult<Option<ApiReply>> {
        let response = json!({
            "data": {
                "hold": row.snapshot(),
                "settledSegments": Vec::<Value>::new(),
                "procurement": Value::Null,
                "reconciled": true,
                "reconciliationReason": reason,
            }
        });
        let detail = json!({
            "referenceId": self.usage.reference_id,
            "requestHash": hash,
            "attemptId": input.procurement.attempt_id,
            "reconciliation": {
                "reason": reason,
                "holdStatus": row.status.as_str(),
                "requestedUnits": input.requested_units,
                "procurement": input.procurement.reconciliation_summary(self.usage),
            },
            "result": response,
        });
        let audit = Audit {
            id: attempt_audit_id,
            calling_service: &self.usage.calling_service,
            actor_user_id: Some(&self.usage.actor_user_id),
            operation: RECONCILE_OPERATION,
            target_id: &row.id,
            product: &self.usage.product,
            owner: &self.usage.owner,
            request_id: self.events.id,
            details: &detail,
            created_at: self.now,
        };
        let batch = vec![
            guard(
                self.db,
                "NOT EXISTS (SELECT 1 FROM billing_audit WHERE id=?)",
                &[attempt_audit_id.into()],
            )?,
            guard(
                self.db,
                "EXISTS (SELECT 1 FROM billing_credit_hold WHERE id=? AND version=?)",
                &[row.id.as_str().into(), integer(row.version)?],
            )?,
            audit.prepare(self.db)?,
        ];
        match key
            .commit(
                self.db,
                batch,
                Success {
                    request_hash: hash,
                    response_status: 200,
                    response: &response,
                    audit_id: attempt_audit_id,
                    created_at: self.now,
                    expires_at: self.now + RECEIPT_TTL_MS,
                },
            )
            .await
        {
            Ok(_) => {
                self.events.reconcile(reason, input.requested_units, None);
                Ok(Some(ApiReply {
                    status: 200,
                    body: response,
                }))
            }
            Err(error) => {
                if let Some(reply) = self.replay_cap(key, hash, attempt_audit_id).await? {
                    return Ok(Some(reply));
                }
                if error == CommitFailure::GuardRejected {
                    Ok(None)
                } else {
                    Err(error.into_api_error())
                }
            }
        }
    }

    async fn replay_cap(
        &self,
        key: &ReceiptKey<'_>,
        hash: &str,
        audit_id: &str,
    ) -> ApiResult<Option<ApiReply>> {
        if let Some(receipt) = key.lookup(self.db, self.now, hash).await? {
            return ApiReply::stored(receipt.response_status, &receipt.response_json).map(Some);
        }
        let details = prepare(
            self.db,
            "SELECT details_json FROM billing_audit WHERE id=?",
            &[audit_id.into()],
        )?
        .first::<String>(Some("details_json"))
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
        match details {
            Some(details) => stored_attempt(&details, hash).map(Some),
            None => Ok(None),
        }
    }
}
