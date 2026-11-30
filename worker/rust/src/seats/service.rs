//! Seat reads, authorization, reconciliation, and idempotent admin mutations.

use serde::Deserialize;
use serde_json::{Value, json};
use worker::{D1Database, D1PreparedStatement, Request};

use crate::{
    app::{RequestContext, Route},
    core::{
        http::{ApiError, ApiReply, ApiResult, generated_id, read_json, valid_id},
        idempotency::{self, Audit, RECEIPT_TTL_MS, ReceiptKey, Success},
        identity::{Role, VerifiedUser, active_tenant_members, require_active_tenant_member},
        storage::{self, CommitFailure, guard, integer, prepare},
    },
};

use super::repository::{Seat, Team};

const ASSIGN: &str = "billing.seat.assign";
const REVOKE: &str = "billing.seat.revoke";
const RECONCILE: &str = "billing.seat.reconcile";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Assignment {
    user_id: String,
}

pub(crate) async fn handle(
    route: &Route<'_>,
    mut request: Request,
    db: &D1Database,
    user: &VerifiedUser,
    context: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    let team = Team {
        product: &user.product,
        tenant_id: &user.owner.id,
    };
    let service = Seats {
        db,
        team,
        user,
        context,
    };
    match route {
        Route::ListSeats => service.summary().await,
        Route::AssignSeat => {
            let input: Assignment = read_json(&mut request)
                .await?
                .ok_or(ApiError::INVALID_REQUEST)?;
            if !valid_id(&input.user_id) {
                return Err(ApiError::INVALID_REQUEST);
            }
            service.mutate(&request, &input.user_id, ASSIGN).await
        }
        Route::RevokeSeat(target) => service.mutate(&request, target, REVOKE).await,
        _ => Err(ApiError::NOT_FOUND),
    }
}

struct Seats<'a> {
    db: &'a D1Database,
    team: Team<'a>,
    user: &'a VerifiedUser,
    context: &'a RequestContext<'a>,
}

impl Seats<'_> {
    async fn summary(&self) -> ApiResult<ApiReply> {
        let seats = self.list().await?;
        let capacity = self.team.capacity(self.db, self.context.now).await?;
        let used = seats.len();
        let assigned = seats.iter().any(|seat| seat.user_id == self.user.user_id);
        let items: Vec<_> = seats
            .into_iter()
            .filter(|seat| self.user.role != Role::Member || seat.user_id == self.user.user_id)
            .collect();
        Ok(ApiReply::ok(json!({
            "product": self.team.product, "ownerKind": "TENANT", "ownerId": self.team.tenant_id,
            "subscriptionActive": capacity.is_some(), "seatLimit": capacity.and_then(|plan| plan.seat_limit),
            "usedSeats": used, "mySeatAssigned": assigned, "items": items,
        })))
    }

    async fn list(&self) -> ApiResult<Vec<Seat>> {
        for _ in 0..3 {
            let seats = self.team.list(self.db).await?;
            if self.user.tenant_disabled() {
                return Ok(seats);
            }
            let mut departed = Vec::new();
            for chunk in seats.chunks(200) {
                let ids: Vec<_> = chunk.iter().map(|seat| seat.user_id.as_str()).collect();
                let members = active_tenant_members(
                    self.context.env,
                    self.team.tenant_id,
                    &ids,
                    self.context.request_id,
                )
                .await?;
                departed.extend(chunk.iter().filter(|seat| !members.contains(&seat.user_id)));
            }
            if departed.is_empty() {
                return Ok(seats);
            }
            self.reconcile(&departed).await?;
        }
        Err(ApiError::VERSION_CONFLICT)
    }

    async fn reconcile(&self, seats: &[&Seat]) -> ApiResult<()> {
        let now = self.context.now;
        let mut batch = Vec::new();
        for chunk in seats.chunks(200) {
            let ids: Vec<_> = chunk.iter().map(|seat| &seat.seat_id).collect();
            let ids_json = json!(ids).to_string();
            let [product, tenant] = self.team.values();
            let audit_id = generated_id();
            let details = json!({ "seatIds": ids });
            let audit = self.audit(&audit_id, RECONCILE, self.team.tenant_id, None, &details);
            batch.extend([
                guard(
                    self.db,
                    "(SELECT COUNT(*) FROM billing_team_seat WHERE product=? AND tenant_id=?
                      AND status='ACTIVE' AND id IN (SELECT value FROM json_each(?))) = ?",
                    &[
                        product.clone(),
                        tenant.clone(),
                        ids_json.as_str().into(),
                        (chunk.len() as u32).into(),
                    ],
                )?,
                prepare(
                    self.db,
                    "UPDATE billing_team_seat SET status='REVOKED',revoked_reason='MEMBER_LEFT',
                     revoked_at=MAX(assigned_at,?),version=version+1 WHERE product=? AND tenant_id=?
                     AND status='ACTIVE' AND id IN (SELECT value FROM json_each(?))",
                    &[integer(now)?, product, tenant, ids_json.as_str().into()],
                )?,
                audit.prepare(self.db)?,
            ]);
        }
        match storage::commit(self.db, batch).await {
            Ok(_) | Err(CommitFailure::GuardRejected) => Ok(()), // Caller rereads the active set.
            Err(error) => Err(error.into_api_error()),
        }
    }

    async fn mutate(
        &self,
        request: &Request,
        target: &str,
        operation: &'static str,
    ) -> ApiResult<ApiReply> {
        let key_text = idempotency::header(request)?;
        let key = ReceiptKey {
            calling_service: "auth",
            actor_user_id: &self.user.user_id,
            operation,
            product: self.team.product,
            owner: &self.user.owner,
            key: &key_text,
        };
        let hash = key.request_hash(target, &Value::Null);
        let now = self.context.now;
        if let Some(receipt) = key.lookup(self.db, now, &hash).await? {
            return ApiReply::stored(receipt.response_status, &receipt.response_json);
        }
        let prepared = if operation == ASSIGN {
            self.assign(target).await
        } else {
            self.revoke(target).await
        };
        let (mut writes, response) = match prepared {
            Ok(result) => result,
            Err(error) => {
                if let Some(receipt) = key.lookup(self.db, now, &hash).await? {
                    return ApiReply::stored(receipt.response_status, &receipt.response_json);
                }
                return Err(error);
            }
        };
        let audit_id = generated_id();
        let seat_id = response.body["data"]["seatId"]
            .as_str()
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
        writes.push(
            self.audit(
                &audit_id,
                operation,
                seat_id,
                Some(&self.user.user_id),
                &json!({ "userId": target }),
            )
            .prepare(self.db)?,
        );
        let committed = key
            .commit(
                self.db,
                writes,
                Success {
                    request_hash: &hash,
                    response_status: response.status,
                    response: &response.body,
                    audit_id: &audit_id,
                    created_at: now,
                    expires_at: now + RECEIPT_TTL_MS,
                },
            )
            .await;
        match committed {
            Ok(()) => Ok(response),
            Err(error) => {
                if let Some(receipt) = key.lookup(self.db, now, &hash).await? {
                    return ApiReply::stored(receipt.response_status, &receipt.response_json);
                }
                if error == CommitFailure::GuardRejected && operation == ASSIGN {
                    let seats = self.team.list(self.db).await?;
                    self.check_capacity(&seats, target, self.commit_time())
                        .await?;
                }
                Err(error.into_api_error())
            }
        }
    }

    async fn assign(&self, target: &str) -> ApiResult<(Vec<D1PreparedStatement>, ApiReply)> {
        require_active_tenant_member(
            self.context.env,
            self.team.tenant_id,
            target,
            self.context.request_id,
        )
        .await?;
        let seats = self.list().await?;
        self.check_capacity(&seats, target, self.context.now)
            .await?;
        let seat = Seat {
            seat_id: generated_id(),
            user_id: target.into(),
            assigned_by: self.user.user_id.clone(),
            assigned_at: self.context.now,
            version: 1,
        };
        let clock = "CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)".to_owned();
        #[cfg(feature = "test-fixture")]
        let clock = self
            .context
            .test
            .commit_now
            .or(self.context.test.now)
            .map_or(clock, |at| at.to_string());
        let writes = vec![
            self.team
                .assignment_guard(self.db, target, self.context.now, &clock)?,
            self.team.insert(self.db, &seat)?,
        ];
        Ok((writes, ApiReply::new(201, json!(seat))))
    }

    async fn check_capacity(&self, seats: &[Seat], target: &str, at: i64) -> ApiResult<()> {
        let limit = self
            .team
            .capacity(self.db, at)
            .await?
            .and_then(|plan| plan.seat_limit)
            .ok_or(ApiError::SUBSCRIPTION_REQUIRED)?;
        if seats.iter().any(|seat| seat.user_id == target) {
            return Err(ApiError::SEAT_ALREADY_ASSIGNED);
        }
        if i64::try_from(seats.len()).unwrap_or(i64::MAX) >= limit {
            return Err(ApiError::SEAT_LIMIT_REACHED);
        }
        Ok(())
    }

    fn commit_time(&self) -> i64 {
        #[cfg(feature = "test-fixture")]
        if let Some(now) = self.context.test.commit_now.or(self.context.test.now) {
            return now.max(self.context.now);
        }
        storage::now().max(self.context.now)
    }

    async fn revoke(&self, target: &str) -> ApiResult<(Vec<D1PreparedStatement>, ApiReply)> {
        let seat = self
            .team
            .list(self.db)
            .await?
            .into_iter()
            .find(|seat| seat.user_id == target)
            .ok_or(ApiError::NOT_FOUND)?;
        let at = self.context.now.max(seat.assigned_at);
        let writes = vec![
            guard(self.db,
                "EXISTS (SELECT 1 FROM billing_team_seat WHERE id=? AND status='ACTIVE' AND version=?)",
                &[seat.seat_id.as_str().into(), integer(seat.version)?],
            )?,
            prepare(self.db,
                "UPDATE billing_team_seat SET status='REVOKED',revoked_by=?,revoked_reason='MANUAL',
                 revoked_at=?,version=version+1 WHERE id=?",
                &[self.user.user_id.as_str().into(), integer(at)?, seat.seat_id.as_str().into()],
            )?,
        ];
        let mut data = json!(seat);
        data["status"] = json!("REVOKED");
        data["revokedBy"] = json!(self.user.user_id);
        data["revokedReason"] = json!("MANUAL");
        data["revokedAt"] = json!(at);
        data["version"] = json!(seat.version + 1);
        Ok((writes, ApiReply::ok(data)))
    }

    fn audit<'a>(
        &'a self,
        id: &'a str,
        operation: &'a str,
        target_id: &'a str,
        actor_user_id: Option<&'a str>,
        details: &'a Value,
    ) -> Audit<'a> {
        Audit {
            id,
            calling_service: if actor_user_id.is_some() {
                "auth"
            } else {
                "billing"
            },
            actor_user_id,
            operation,
            target_id,
            product: self.team.product,
            owner: &self.user.owner,
            request_id: self.context.request_id,
            details,
            created_at: self.context.now,
        }
    }
}
