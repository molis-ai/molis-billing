use serde::Deserialize;
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::{ApiError, ApiReply, ApiResult, generated_id as new_id, valid_id},
    idempotency::{self, Audit, RECEIPT_TTL_MS, ReceiptKey, Success},
    storage::{self, CommitFailure, decimal, guard, integer, prepare},
    units::Amount,
};

use super::super::{
    model::{CreditPeriod, Delta, LedgerEntry},
    periods::sync_credit_periods,
    snapshot,
};
use super::{
    abuse::shanghai_day_key,
    runner::Write,
    types::{AuditDetails, INVALID, Usage, update_period},
};

const ABSOLUTE_THRESHOLD_UNITS: i128 = 5_000_000;
const RELATIVE_THRESHOLD_DENOMINATOR: i128 = 100;
const BPS_SCALE: i128 = 10_000;
const ADJUST_OPERATION: &str = "billing.credit.adjust_refund";
const INCOMPLETE_OPERATION: &str = "billing.credit.adjust_refund.incomplete";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AdjustRequest {
    #[serde(flatten)]
    pub(super) usage: Usage,
    pub(super) attempt_id: String,
    pub(super) reason: String,
    pub(super) diff_units: Amount,
    #[serde(default)]
    pub(super) bug_confirmed: bool,
}

impl AdjustRequest {
    pub(super) fn validate(&self) -> ApiResult<()> {
        let printable = self
            .reason
            .bytes()
            .all(|byte| (0x20..=0x7e).contains(&byte) || byte >= 0x80);
        if !valid_id(&self.attempt_id)
            || self.reason.is_empty()
            || self.reason.len() > 128
            || !printable
            || self.diff_units == Amount::ZERO
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct ProcurementRow {
    credit_period_id: String,
    billed_units: Amount,
    occurred_at: i64,
}

#[derive(Deserialize)]
struct RefundedRow {
    refunded: Amount,
}

fn month_key(at_ms: i64) -> ApiResult<String> {
    let day = shanghai_day_key(at_ms);
    let month = day.get(..7).ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let bytes = month.as_bytes();
    let valid = bytes.len() == 7
        && bytes[4] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..].iter().all(u8::is_ascii_digit)
        && month[5..]
            .parse::<u32>()
            .is_ok_and(|value| (1..=12).contains(&value));
    if !valid {
        return Err(ApiError::BILLING_UNAVAILABLE);
    }
    Ok(month.to_owned())
}

fn stored_adjust(details_json: &str, hash: &str) -> ApiResult<ApiReply> {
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

fn adjust_guard(
    db: &D1Database,
    audit_id: &str,
    input: &AdjustRequest,
    disposition: &str,
    diff: Amount,
    usage: &Usage,
) -> ApiResult<D1PreparedStatement> {
    guard(
        db,
        "NOT EXISTS (SELECT 1 FROM billing_audit WHERE id=?)
         AND NOT EXISTS (SELECT 1 FROM billing_reconciliation_diff WHERE attempt_id=? AND reason=?)
         AND CAST(? AS INTEGER) <= (
           SELECT CAST(billed_units AS INTEGER) FROM billing_ai_procurement
           WHERE attempt_id=? AND product=? AND owner_kind=? AND owner_id=?)
         AND (? <> 'REFUNDED' OR CAST(? AS INTEGER) <= (
           SELECT CAST(billed_units AS INTEGER) FROM billing_ai_procurement
           WHERE attempt_id=? AND product=? AND owner_kind=? AND owner_id=?)
           - COALESCE((SELECT SUM(diff_units) FROM billing_reconciliation_diff
             WHERE attempt_id=? AND product=? AND owner_kind=? AND owner_id=?
               AND disposition='REFUNDED'), 0))",
        &[
            audit_id.into(),
            input.attempt_id.as_str().into(),
            input.reason.as_str().into(),
            decimal(diff),
            input.attempt_id.as_str().into(),
            usage.product.as_str().into(),
            usage.owner.kind.as_str().into(),
            usage.owner.id.as_str().into(),
            disposition.into(),
            decimal(diff),
            input.attempt_id.as_str().into(),
            usage.product.as_str().into(),
            usage.owner.kind.as_str().into(),
            usage.owner.id.as_str().into(),
            input.attempt_id.as_str().into(),
            usage.product.as_str().into(),
            usage.owner.kind.as_str().into(),
            usage.owner.id.as_str().into(),
        ],
    )
}

impl Write<'_> {
    pub(super) async fn adjust_refund(
        &self,
        input: &AdjustRequest,
        body: &Value,
    ) -> ApiResult<ApiReply> {
        let scope = self.usage.scope();
        let key = ReceiptKey {
            calling_service: &self.usage.calling_service,
            actor_user_id: &self.usage.actor_user_id,
            operation: ADJUST_OPERATION,
            product: &self.usage.product,
            owner: &self.usage.owner,
            key: self.idempotency_key,
        };
        let hash = key.request_hash(&input.attempt_id, body);
        let audit_id = format!(
            "credit-adjust-{}",
            idempotency::digest(&json!([input.attempt_id, input.reason]))
        );
        for _ in 0..4 {
            let [timeout, archive, grant] = snapshot::probes(self.db, &scope, self.now)?;
            let audit_read = prepare(
                self.db,
                "SELECT details_json FROM billing_audit WHERE id=?",
                &[audit_id.as_str().into()],
            )?;
            let procurement_read = prepare(
                self.db,
                "SELECT credit_period_id, CAST(billed_units AS TEXT) AS billed_units, occurred_at
                 FROM billing_ai_procurement
                 WHERE attempt_id=? AND product=? AND owner_kind=? AND owner_id=?",
                &[
                    input.attempt_id.as_str().into(),
                    self.usage.product.as_str().into(),
                    self.usage.owner.kind.as_str().into(),
                    self.usage.owner.id.as_str().into(),
                ],
            )?;
            let original_read = prepare(
                self.db,
                "SELECT p.id, p.starts_at, p.expires_at, p.version, p.status,
                        CAST(p.granted AS TEXT) AS granted,
                        CAST(p.available AS TEXT) AS available,
                        CAST(p.reserved AS TEXT) AS reserved,
                        CAST(p.consumed AS TEXT) AS consumed,
                        CAST(p.expired AS TEXT) AS expired
                 FROM billing_credit_period p
                 JOIN billing_ai_procurement a ON a.credit_period_id=p.id
                 WHERE a.attempt_id=? AND a.product=? AND a.owner_kind=? AND a.owner_id=?",
                &[
                    input.attempt_id.as_str().into(),
                    self.usage.product.as_str().into(),
                    self.usage.owner.kind.as_str().into(),
                    self.usage.owner.id.as_str().into(),
                ],
            )?;
            let refunded_read = prepare(
                self.db,
                "SELECT CAST(COALESCE(SUM(diff_units), 0) AS TEXT) AS refunded
                 FROM billing_reconciliation_diff
                 WHERE attempt_id=? AND product=? AND owner_kind=? AND owner_id=?
                   AND disposition='REFUNDED'",
                &[
                    input.attempt_id.as_str().into(),
                    self.usage.product.as_str().into(),
                    self.usage.owner.kind.as_str().into(),
                    self.usage.owner.id.as_str().into(),
                ],
            )?;
            let current_read = prepare(
                self.db,
                "SELECT id, starts_at, expires_at, version, status,
                        CAST(granted AS TEXT) AS granted,
                        CAST(available AS TEXT) AS available,
                        CAST(reserved AS TEXT) AS reserved,
                        CAST(consumed AS TEXT) AS consumed,
                        CAST(expired AS TEXT) AS expired
                 FROM billing_credit_period
                 WHERE product=? AND owner_kind=? AND owner_id=?
                   AND status='ACTIVE' AND starts_at<=? AND expires_at>?
                 ORDER BY starts_at DESC, id DESC LIMIT 1",
                &[
                    self.usage.product.as_str().into(),
                    self.usage.owner.kind.as_str().into(),
                    self.usage.owner.id.as_str().into(),
                    integer(self.now)?,
                    integer(self.now)?,
                ],
            )?;
            let [
                receipt,
                audit,
                timeout,
                archive,
                grant,
                procurement,
                original_period,
                refunded,
                current_period,
            ] = storage::batch_read(
                self.db,
                [
                    key.read(self.db, self.now)?,
                    audit_read,
                    timeout,
                    archive,
                    grant,
                    procurement_read,
                    original_read,
                    refunded_read,
                    current_read,
                ],
            )
            .await?;
            let receipt = idempotency::Receipt::verify(storage::first_row(&receipt)?, &hash)?;
            if let Some(receipt) = receipt {
                return ApiReply::stored(receipt.response_status, &receipt.response_json);
            }
            if let Some(audit) = storage::first_row::<AuditDetails>(&audit)? {
                return stored_adjust(&audit.details_json, &hash);
            }
            let procurement =
                storage::first_row::<ProcurementRow>(&procurement)?.ok_or(ApiError::NOT_FOUND)?;
            if snapshot::due([&timeout, &archive, &grant])? {
                sync_credit_periods(self.db, &scope, self.now, self.events).await?;
                continue;
            }
            let original_period = storage::first_row::<CreditPeriod>(&original_period)?;
            let current_period = storage::first_row::<CreditPeriod>(&current_period)?;
            let refunded = storage::first_row::<RefundedRow>(&refunded)?
                .map_or(Amount::ZERO, |row| row.refunded);
            let diff = input.diff_units;
            if diff > procurement.billed_units {
                return Err(INVALID);
            }
            if refunded > procurement.billed_units {
                return Err(ApiError::BILLING_UNAVAILABLE);
            }
            let refund = input.bug_confirmed
                || diff.wide() >= ABSOLUTE_THRESHOLD_UNITS
                || (procurement.billed_units != Amount::ZERO
                    && diff.wide() * RELATIVE_THRESHOLD_DENOMINATOR
                        >= procurement.billed_units.wide());
            let remaining = procurement.billed_units.apply(-refunded.wide())?;
            if refund && diff > remaining {
                return Err(INVALID);
            }
            let diff_bps = i64::try_from(diff.wide() * BPS_SCALE / procurement.billed_units.wide())
                .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
            let month = month_key(procurement.occurred_at)?;
            let original_id = procurement.credit_period_id;
            let disposition = if refund { "REFUNDED" } else { "AUDIT_ONLY" };
            let refunded_after = if refund {
                refunded.apply(diff.wide())?
            } else {
                refunded
            };
            let target = if refund {
                let original = original_period.ok_or(ApiError::BILLING_UNAVAILABLE)?;
                if original.id != original_id {
                    return Err(ApiError::BILLING_UNAVAILABLE);
                }
                if original.status == "ACTIVE" && self.now < original.expires_at {
                    if original.consumed < diff {
                        return Err(ApiError::BILLING_UNAVAILABLE);
                    }
                    Some((
                        original,
                        "ORIGINAL_PERIOD",
                        Delta {
                            available: diff.wide(),
                            consumed: -diff.wide(),
                            ..Delta::default()
                        },
                    ))
                } else if let Some(current) = current_period
                    && current.status == "ACTIVE"
                    && current.starts_at <= self.now
                    && self.now < current.expires_at
                {
                    Some((
                        current,
                        "CURRENT_PERIOD",
                        Delta {
                            granted: diff.wide(),
                            available: diff.wide(),
                            ..Delta::default()
                        },
                    ))
                } else {
                    return self
                        .report_incomplete(input, &hash, &month, diff, diff_bps, &original_id)
                        .await;
                }
            } else {
                None
            };
            let applied_to = target.as_ref().map(|(_, applied_to, _)| *applied_to);
            let applied_period_id = target.as_ref().map(|(period, _, _)| period.id.clone());
            let refund_ledger_id = refund.then(new_id);
            let response = json!({
                "data": {
                    "attemptId": input.attempt_id,
                    "reason": input.reason,
                    "month": month,
                    "diffUnits": diff,
                    "diffBps": diff_bps,
                    "disposition": disposition,
                    "refundLedgerId": refund_ledger_id.as_deref(),
                    "originalCreditPeriodId": original_id,
                    "appliedCreditPeriodId": applied_period_id.as_deref(),
                    "appliedTo": applied_to,
                    "refundedUnits": refunded_after,
                }
            });
            let detail = json!({
                "referenceId": self.usage.reference_id,
                "requestHash": hash,
                "attemptId": input.attempt_id,
                "reason": input.reason,
                "month": month,
                "diffUnits": diff,
                "diffBps": diff_bps,
                "disposition": disposition,
                "originalCreditPeriodId": original_id,
                "appliedCreditPeriodId": applied_period_id.as_deref(),
                "appliedTo": applied_to,
                "refundLedgerId": refund_ledger_id.as_deref(),
                "result": response,
            });
            let audit = Audit {
                id: &audit_id,
                calling_service: &self.usage.calling_service,
                actor_user_id: Some(&self.usage.actor_user_id),
                operation: ADJUST_OPERATION,
                target_id: &input.attempt_id,
                product: &self.usage.product,
                owner: &self.usage.owner,
                request_id: self.events.id,
                details: &detail,
                created_at: self.now,
            };
            let mut batch = vec![adjust_guard(
                self.db,
                &audit_id,
                input,
                disposition,
                diff,
                self.usage,
            )?];
            batch.push(audit.prepare(self.db)?);
            if let Some((period, _, delta)) = &target {
                batch.extend(update_period(self.db, period, delta, self.now)?);
                if let Some(ledger_id) = &refund_ledger_id {
                    batch.push(
                        LedgerEntry {
                            id: ledger_id,
                            period_id: &period.id,
                            hold_id: None,
                            kind: "ADJUST_REFUND",
                            delta: *delta,
                            reference: Some(&self.usage.reference_id),
                            actor: Some(&self.usage.actor_user_id),
                            occurred_at: self.usage.occurred_at,
                        }
                        .prepare(self.db, &audit)?,
                    );
                }
            }
            let diff_id = new_id();
            batch.push(prepare(
                self.db,
                "INSERT INTO billing_reconciliation_diff
                 (id, attempt_id, reason, month, product, owner_kind, owner_id,
                  diff_units, diff_bps, disposition, refund_ledger_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?, ?)",
                &[
                    diff_id.as_str().into(),
                    input.attempt_id.as_str().into(),
                    input.reason.as_str().into(),
                    month.as_str().into(),
                    self.usage.product.as_str().into(),
                    self.usage.owner.kind.as_str().into(),
                    self.usage.owner.id.as_str().into(),
                    decimal(diff),
                    integer(diff_bps)?,
                    disposition.into(),
                    refund_ledger_id
                        .as_deref()
                        .map_or(JsValue::NULL, JsValue::from_str),
                    integer(self.now)?,
                ],
            )?);
            let committed = key
                .commit(
                    self.db,
                    batch,
                    Success {
                        request_hash: &hash,
                        response_status: 200,
                        response: &response,
                        audit_id: &audit_id,
                        created_at: self.now,
                        expires_at: self.now + RECEIPT_TTL_MS,
                    },
                )
                .await;
            match committed {
                Ok(_) => {
                    self.events.credit("adjust_refund", diff, None);
                    return Ok(ApiReply {
                        status: 200,
                        body: response,
                    });
                }
                Err(error) => {
                    if let Some(reply) = self.replay_adjust(&key, &hash, &audit_id).await? {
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

    async fn report_incomplete(
        &self,
        input: &AdjustRequest,
        hash: &str,
        month: &str,
        diff: Amount,
        diff_bps: i64,
        original_id: &str,
    ) -> ApiResult<ApiReply> {
        let data = json!({
            "attemptId": input.attempt_id,
            "reason": input.reason,
            "month": month,
            "diffUnits": diff,
            "diffBps": diff_bps,
            "disposition": "REFUNDED",
            "originalCreditPeriodId": original_id,
            "incomplete": "NO_ACTIVE_CREDIT_PERIOD",
            "retryable": true,
        });
        let error = ApiError::new(
            409,
            "ADJUST_REFUND_INCOMPLETE",
            "Refund adjustment requires an active credit period",
        )
        .with_data(data);
        let incomplete_audit_id = new_id();
        let detail = json!({
            "referenceId": self.usage.reference_id,
            "requestHash": hash,
            "attemptId": input.attempt_id,
            "reason": input.reason,
            "month": month,
            "diffUnits": diff,
            "diffBps": diff_bps,
            "disposition": "REFUNDED",
            "originalCreditPeriodId": original_id,
            "incomplete": "NO_ACTIVE_CREDIT_PERIOD",
            "retryable": true,
        });
        let audit = Audit {
            id: &incomplete_audit_id,
            calling_service: &self.usage.calling_service,
            actor_user_id: Some(&self.usage.actor_user_id),
            operation: INCOMPLETE_OPERATION,
            target_id: &input.attempt_id,
            product: &self.usage.product,
            owner: &self.usage.owner,
            request_id: self.events.id,
            details: &detail,
            created_at: self.now,
        };
        match storage::commit(self.db, vec![audit.prepare(self.db)?]).await {
            Ok(_) => {
                self.events.credit("adjust_refund", diff, Some(&error));
                Err(error)
            }
            Err(error) => Err(error.into_api_error()),
        }
    }

    async fn replay_adjust(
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
            Some(details) => stored_adjust(&details, hash).map(Some),
            None => Ok(None),
        }
    }
}
