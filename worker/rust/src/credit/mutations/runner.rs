use serde_json::{Value, json};
use worker::{D1Database, Request};

use crate::{
    app::{RequestContext, Route},
    core::{
        http::{ApiError, ApiReply, ApiResult, generated_id as new_id, read_json},
        idempotency::{self, Audit, RECEIPT_TTL_MS, ReceiptKey, Success},
        identity::{OwnerKind, require_active_tenant_member},
        logging::RequestEvents,
        storage::{self, CommitFailure, MAX_INTEGER, prepare},
        units::Amount,
    },
    seats::{seat_guard, seat_probe},
};

use super::super::{
    model::{CreditPeriod, LedgerEntry},
    periods::{self, sync_credit_periods},
    snapshot,
};
use super::{
    abuse::{self, AbuseRow},
    adjust_refund::AdjustRequest,
    cap_to_hold::CapRequest,
    holds::{HoldRow, find_hold, read_hold},
    renew,
    types::{
        AI_HOLD_TTL_MS, AuditDetails, CLOCK_TOLERANCE_MS, ConsumeRequest, HOLD_LIFETIME_MS,
        HoldRequest, INSUFFICIENT, INVALID, Operation, Segment, SettleRequest, Usage,
    },
};

pub(super) struct Write<'a> {
    pub(super) db: &'a D1Database,
    pub(super) usage: &'a Usage,
    membership_id: Option<String>,
    pub(super) events: RequestEvents<'a>,
    pub(super) idempotency_key: &'a str,
    pub(super) now: i64,
}

pub(in crate::credit) async fn handle(
    route: &Route<'_>,
    mut request: Request,
    context: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    let db = context.db()?;
    let now = context.now;
    let events = RequestEvents::new(context.env, context.request_id);
    let idempotency_key = idempotency::header(&request)?;

    let body: Value = read_json(&mut request).await?.ok_or(INVALID)?;
    let make = |usage, membership_id| Write {
        membership_id,
        db: &db,
        usage,
        idempotency_key: &idempotency_key,
        events,
        now,
    };
    match route {
        Route::CreateHold => {
            let input: HoldRequest = parse(&body)?;
            if let Some(task) = &input.task {
                task.validate(&input.usage)?;
            }
            input.usage.validate(now)?;
            check_amount(input.amount)?;
            let expires_at = input.expires_at(now)?;
            if expires_at <= input.usage.occurred_at || expires_at > MAX_INTEGER {
                return Err(INVALID);
            }
            let membership = authorize_new_team_usage(context, &input.usage).await?;
            make(&input.usage, membership)
                .run(Operation::Hold(&input), &body, None)
                .await
        }
        Route::Consume => {
            let input: ConsumeRequest = parse(&body)?;
            input.usage.validate(now)?;
            check_amount(input.amount)?;
            let membership = authorize_new_team_usage(context, &input.usage).await?;
            make(&input.usage, membership)
                .run(Operation::Consume(&input), &body, None)
                .await
        }
        Route::SettleHold(id) => {
            if body.get("mode").is_some() {
                let input: CapRequest = parse(&body)?;
                input.usage.validate(now)?;
                let write = make(&input.usage, None);
                let events = write.events;
                write
                    .settle_cap_to_hold(id, &input, &body)
                    .await
                    .inspect_err(|error| {
                        events.credit("settle", input.requested_units, Some(error));
                    })
            } else {
                let input: SettleRequest = parse(&body)?;
                input.usage.validate(now)?;
                make(&input.usage, None)
                    .settle(id, &input.segments, &body)
                    .await
            }
        }
        Route::RenewHold(id) => {
            let usage: Usage = parse(&body)?;
            usage.validate(now)?;
            let sequence = renew::parse_sequence(&usage.reference_id, &idempotency_key)?;
            make(&usage, None)
                .run(Operation::Renew(id, sequence), &body, None)
                .await
        }
        Route::ReleaseHold(id) => {
            let usage: Usage = parse(&body)?;
            usage.validate(now)?;
            make(&usage, None)
                .run(Operation::Release(id), &body, None)
                .await
        }
        Route::AdjustRefund => {
            let input: AdjustRequest = parse(&body)?;
            input.usage.validate(now)?;
            input.validate()?;
            make(&input.usage, None).adjust_refund(&input, &body).await
        }
        _ => Err(ApiError::NOT_FOUND),
    }
}

async fn authorize_new_team_usage(
    context: &RequestContext<'_>,
    usage: &Usage,
) -> ApiResult<Option<String>> {
    if usage.owner.kind == OwnerKind::Tenant {
        return require_active_tenant_member(
            context.env,
            &usage.owner.id,
            &usage.actor_user_id,
            context.request_id,
        )
        .await
        .map(Some);
    }
    Ok(None)
}

fn parse<T: serde::de::DeserializeOwned>(body: &Value) -> ApiResult<T> {
    serde_json::from_value(body.clone()).map_err(|_| INVALID)
}

fn check_amount(amount: Amount) -> ApiResult<()> {
    if amount != Amount::ZERO {
        Ok(())
    } else {
        Err(INVALID)
    }
}

impl Write<'_> {
    async fn settle(&self, id: &str, segments: &[Segment], body: &Value) -> ApiResult<ApiReply> {
        if segments.len() > 16
            || segments.is_empty()
            || segments
                .windows(2)
                .any(|rows| rows[0].occurred_at > rows[1].occurred_at)
        {
            return Err(INVALID);
        }
        for segment in segments {
            check_amount(segment.amount)?;
            if segment.occurred_at < 0
                || segment.occurred_at > self.now.saturating_add(CLOCK_TOLERANCE_MS)
            {
                return Err(INVALID);
            }
        }
        let mut settled = Vec::with_capacity(segments.len());
        let mut hold = Value::Null;
        for (index, segment) in segments.iter().enumerate() {
            match self
                .run(
                    Operation::Settle(id, *segment),
                    body,
                    Some((index, index + 1 == segments.len())),
                )
                .await
            {
                Ok(reply) => {
                    settled.push(reply.body["data"]["settledSegments"][0].clone());
                    hold = reply.body["data"]["hold"].clone();
                }
                Err(error) if error == INSUFFICIENT => {
                    return Err(error
                        .with_data(json!({"settledSegments": settled, "failedSegment": segment})));
                }
                Err(error) => return Err(error),
            }
        }
        Ok(ApiReply::ok(
            json!({ "hold": hold, "settledSegments": settled }),
        ))
    }
}

impl Write<'_> {
    async fn run(
        &self,
        operation: Operation<'_>,
        body: &Value,
        segment: Option<(usize, bool)>,
    ) -> ApiResult<ApiReply> {
        let (action, amount) = match operation {
            Operation::Hold(input) => ("hold", input.amount),
            Operation::Consume(input) => ("consume", input.amount),
            Operation::Settle(_, segment) => ("settle", segment.amount),
            Operation::Release(_) => ("release", Amount::ZERO),
            Operation::Renew(..) => ("renew", Amount::ZERO),
        };
        self.commit_operation(operation, body, segment, action)
            .await
            .inspect_err(|error| self.events.credit(action, amount, Some(error)))
    }

    async fn commit_operation(
        &self,
        operation: Operation<'_>,
        body: &Value,
        segment: Option<(usize, bool)>,
        action: &'static str,
    ) -> ApiResult<ApiReply> {
        let target = match operation {
            Operation::Settle(id, _) | Operation::Release(id) | Operation::Renew(id, _) => id,
            _ => &self.usage.reference_id,
        };
        let name = segment.map_or_else(
            || operation.kind().to_owned(),
            |(index, _)| format!("{}_{index}", operation.kind()),
        );
        let key = ReceiptKey {
            calling_service: &self.usage.calling_service,
            actor_user_id: &self.usage.actor_user_id,
            operation: &name,
            product: &self.usage.product,
            owner: &self.usage.owner,
            key: self.idempotency_key,
        };
        let hash = key.request_hash(target, body);
        // Successful segments remain anchored to the immutable audit entry after receipt cleanup.
        let durable_audit = if segment.is_some() {
            let digest = idempotency::digest(&json!([
                key.calling_service,
                key.actor_user_id,
                key.operation,
                key.product,
                key.owner,
                key.key,
            ]));
            Some(format!("credit-segment-{digest}"))
        } else {
            None
        };
        let scope = self.usage.scope();
        let membership = if scope.owner.kind == OwnerKind::Tenant
            && matches!(operation, Operation::Hold(_) | Operation::Consume(_))
        {
            Some(
                self.membership_id
                    .as_deref()
                    .ok_or(ApiError::SEAT_REQUIRED)?,
            )
        } else {
            None
        };
        for _ in 0..4 {
            let hold_id = match operation {
                Operation::Settle(id, _) | Operation::Release(id) | Operation::Renew(id, _) => {
                    Some(id)
                }
                _ => None,
            };
            let at = match operation {
                Operation::Settle(_, segment) => segment.occurred_at,
                _ => self.usage.occurred_at,
            };
            let [timeout, archive, grant] = snapshot::probes(self.db, &scope, self.now)?;
            let abuse_read = abuse::read(self.db, scope.owner, &self.usage.actor_user_id)?;
            let audit_read = match durable_audit.as_deref() {
                Some(id) => prepare(
                    self.db,
                    "SELECT details_json FROM billing_audit WHERE id=?",
                    &[id.into()],
                )?,
                None => self.db.prepare("SELECT NULL WHERE 0"),
            };
            let (hold_read, held_period_read) = match hold_id {
                Some(id) => (
                    read_hold(self.db, &scope, id)?,
                    prepare(
                        self.db, "SELECT p.id, p.starts_at, p.expires_at, p.version, p.status,
                            CAST(p.granted AS TEXT) AS granted,
                            CAST(p.available AS TEXT) AS available,
                            CAST(p.reserved AS TEXT) AS reserved,
                            CAST(p.consumed AS TEXT) AS consumed,
                            CAST(p.expired AS TEXT) AS expired
                            FROM billing_credit_period p JOIN billing_credit_hold h
                            ON h.credit_period_id=p.id WHERE h.id=? AND h.product=? AND h.owner_kind=? AND h.owner_id=?",
                        &[id.into(),scope.product.into(),scope.owner.kind.as_str().into(),scope.owner.id.as_str().into()],
                    )?,
                ),
                None => (self.db.prepare("SELECT NULL WHERE 0"), self.db.prepare("SELECT NULL WHERE 0")),
            };
            let [
                receipt,
                audit,
                timeout,
                archive,
                grant,
                hold,
                held_period,
                period,
                seat,
                abuse,
            ] = storage::batch_read(
                self.db,
                [
                    key.read(self.db, self.now)?,
                    audit_read,
                    timeout,
                    archive,
                    grant,
                    hold_read,
                    held_period_read,
                    periods::read_period(self.db, &scope, at)?,
                    if let Some(membership_id) = membership {
                        seat_probe(
                            self.db,
                            scope.product,
                            &scope.owner.id,
                            &self.usage.actor_user_id,
                            membership_id,
                        )?
                    } else {
                        self.db.prepare("SELECT 1 AS present")
                    },
                    abuse_read,
                ],
            )
            .await?;
            let row: Option<HoldRow> = storage::first_row(&hold)?;
            if hold_id.is_some() {
                let row = row.as_ref().ok_or(ApiError::NOT_FOUND)?;
                row.verify(self.usage)?;
                if matches!(operation, Operation::Settle(..)) && at < row.occurred_at {
                    return Err(INVALID);
                }
            }
            let receipt = idempotency::Receipt::verify(storage::first_row(&receipt)?, &hash)?;
            let replay = if let Some(receipt) = receipt {
                Some(ApiReply::stored(
                    receipt.response_status,
                    &receipt.response_json,
                )?)
            } else if let Some(audit) = storage::first_row::<AuditDetails>(&audit)? {
                let details: Value = serde_json::from_str(&audit.details_json)
                    .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
                if details["requestHash"] != hash {
                    return Err(ApiError::IDEMPOTENCY_CONFLICT);
                }
                Some(ApiReply {
                    status: 200,
                    body: details["result"].clone(),
                })
            } else {
                None
            };
            if !matches!(operation, Operation::Settle(..))
                && let Some(reply) = replay
            {
                return Ok(reply);
            }
            if membership.is_some() && storage::first_row::<Value>(&seat)?.is_none() {
                return Err(ApiError::SEAT_REQUIRED);
            }
            let held_period: Option<CreditPeriod> = storage::first_row(&held_period)?;
            let same_period = matches!(operation,Operation::Settle(_,seg) if held_period.as_ref().is_some_and(|period|seg.occurred_at<period.expires_at));
            let pending = snapshot::due([&timeout, &archive, &grant])?;
            if pending && (!same_period || replay.is_some()) {
                sync_credit_periods(self.db, &scope, self.now, self.events).await?;
                continue;
            }
            if let Some(mut reply) = replay {
                if let Some(row) = row {
                    reply.body["data"]["hold"] = json!(row.snapshot());
                }
                return Ok(reply);
            }
            let period = storage::first_row(&period)?;
            let renew_capped = match operation {
                Operation::Renew(..) => row.as_ref().is_some_and(|hold| {
                    hold.created_at
                        .checked_add(HOLD_LIFETIME_MS)
                        .is_some_and(|end| self.now.saturating_add(AI_HOLD_TTL_MS) >= end)
                }),
                _ => false,
            };

            let planned = match operation {
                Operation::Hold(input) => self.open(input, period),
                Operation::Consume(input) => self.consume(at, input.amount, period).await,
                Operation::Release(_) => self.release(row.ok_or(ApiError::NOT_FOUND)?, held_period),
                Operation::Settle(_, segment) => {
                    self.settle_one(
                        row.ok_or(ApiError::NOT_FOUND)?,
                        segment,
                        held_period,
                        period,
                    )
                    .await
                }
                Operation::Renew(_, sequence) => {
                    self.renew(&row.ok_or(ApiError::NOT_FOUND)?, sequence)
                }
            };
            let mutation = match planned {
                Ok(mutation) => mutation,
                Err(error) => {
                    if let Some(response) =
                        self.replay(&key, &hash, durable_audit.as_deref()).await?
                    {
                        return Ok(response);
                    }
                    if error == ApiError::VERSION_CONFLICT {
                        continue;
                    }
                    return Err(error);
                }
            };
            let amount = match operation {
                Operation::Hold(input) => input.amount,
                Operation::Release(_) => Amount::checked(-mutation.delta.reserved)?,
                Operation::Consume(input) => input.amount,
                Operation::Settle(_, segment) => segment.amount,
                Operation::Renew(..) => Amount::ZERO,
            };
            let renew_event = match operation {
                Operation::Renew(..) => mutation
                    .hold
                    .as_ref()
                    .map(|hold| (hold.renew_count, hold.expires_at)),
                _ => None,
            };
            let audit_id = durable_audit.clone().unwrap_or_else(new_id);
            let ledger_id = new_id();
            let status = if matches!(operation, Operation::Hold(_)) {
                201
            } else {
                200
            };
            let abuse_policy = abuse::policy_name(storage::first_row::<AbuseRow>(&abuse)?.as_ref());
            let mut response = if status == 201 {
                let remaining = mutation.remaining_available.unwrap_or(Amount::ZERO);
                json!({
                    "data": {
                        "hold": mutation.hold,
                        "remainingAvailable": remaining,
                        "abusePolicy": abuse_policy,
                    }
                })
            } else {
                let settled = mutation.amount.map(|amount| {
                    json!({
                        "occurredAt": mutation.occurred_at, "amount": amount, "ledgerId": ledger_id
                    })
                });
                json!({ "data": { "hold": mutation.hold, "settledSegments": settled.into_iter().collect::<Vec<_>>() } })
            };
            let detail = json!({
                "referenceId": self.usage.reference_id, "requestHash": hash, "result": response,
            });
            let audit = Audit {
                id: &audit_id,
                calling_service: &self.usage.calling_service,
                actor_user_id: Some(&self.usage.actor_user_id),
                operation: operation.kind(),
                target_id: mutation.hold.as_ref().map_or(target, |hold| &hold.id),
                product: &self.usage.product,
                owner: &self.usage.owner,
                request_id: self.events.id,
                details: &detail,
                created_at: self.now,
            };
            let mut batch = mutation.statements;
            if let Some(membership_id) = membership {
                batch.insert(
                    0,
                    seat_guard(
                        self.db,
                        scope.product,
                        &scope.owner.id,
                        &self.usage.actor_user_id,
                        membership_id,
                    )?,
                );
            }
            batch.push(audit.prepare(self.db)?);
            if let Some(period_id) = &mutation.period_id {
                batch.push(
                    LedgerEntry {
                        id: &ledger_id,
                        period_id,
                        hold_id: mutation
                            .hold
                            .as_ref()
                            .filter(|_| mutation.ledger_hold)
                            .map(|hold| hold.id.as_str()),
                        kind: mutation.kind,
                        delta: mutation.delta,
                        reference: Some(&self.usage.reference_id),
                        actor: Some(&self.usage.actor_user_id),
                        occurred_at: mutation.occurred_at,
                    }
                    .prepare(self.db, &audit)?,
                );
            }
            let committed = key
                .commit(
                    self.db,
                    batch,
                    Success {
                        request_hash: &hash,
                        response_status: status,
                        response: &response,
                        audit_id: &audit_id,
                        created_at: self.now,
                        expires_at: self.now + RECEIPT_TTL_MS,
                    },
                )
                .await;
            match committed {
                Ok(_) => {
                    if mutation.period_id.is_some() {
                        self.events.credit(action, amount, None);
                    } else if let Some((renew_count, expires_at)) = renew_event {
                        self.events
                            .renew(renew_count, expires_at, renew_capped, None);
                    }
                    if pending
                        && segment.is_some_and(|(_, last)| last)
                        && let Some(id) = hold_id
                    {
                        sync_credit_periods(self.db, &scope, self.now, self.events).await?;
                        response["data"]["hold"] =
                            json!(find_hold(self.db, &scope, id).await?.snapshot());
                    }
                    return Ok(ApiReply {
                        status,
                        body: response,
                    });
                }
                Err(error) => {
                    if let Some(response) =
                        self.replay(&key, &hash, durable_audit.as_deref()).await?
                    {
                        return Ok(response);
                    }
                    if error != CommitFailure::GuardRejected {
                        return Err(error.into_api_error());
                    }
                }
            }
        }
        Err(ApiError::VERSION_CONFLICT)
    }

    async fn replay(
        &self,
        key: &ReceiptKey<'_>,
        hash: &str,
        audit_id: Option<&str>,
    ) -> ApiResult<Option<ApiReply>> {
        if let Some(receipt) = key.lookup(self.db, self.now, hash).await? {
            return ApiReply::stored(receipt.response_status, &receipt.response_json).map(Some);
        }
        if let Some(audit_id) = audit_id {
            let details = prepare(
                self.db,
                "SELECT details_json FROM billing_audit WHERE id=?",
                &[audit_id.into()],
            )?
            .first::<String>(Some("details_json"))
            .await
            .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
            if let Some(details) = details {
                let details: Value =
                    serde_json::from_str(&details).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
                if details["requestHash"].as_str() != Some(hash) {
                    return Err(ApiError::IDEMPOTENCY_CONFLICT);
                }
                return Ok(Some(ApiReply {
                    status: 200,
                    body: details["result"].clone(),
                }));
            }
        }
        Ok(None)
    }
}
