//! Seat reads, authorization, reconciliation, and idempotent admin mutations.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::{Value, json};
use worker::{D1Database, D1PreparedStatement, Request};

use crate::{
    app::{RequestContext, Route},
    core::{
        http::{ApiError, ApiReply, ApiResult, generated_id, read_json, valid_id},
        idempotency::{self, Audit, RECEIPT_TTL_MS, Receipt, ReceiptKey, Success},
        identity::{VerifiedUser, active_tenant_members},
        storage::{self, CommitFailure, guard, integer, prepare},
    },
};

use super::repository::{Capacity, Seat, Team};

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
        Route::WorkSeat => {
            let target = request
                .headers()
                .get("X-Molis-Seat-Subject")
                .map_err(|_| ApiError::INVALID_REQUEST)?
                .filter(|id| valid_id(id))
                .ok_or(ApiError::INVALID_REQUEST)?;
            service.work_assignment(&target).await
        }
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
    // This projection is for the authenticated Work binding only. A normal
    // seat read retains the policy's self-only filter and never reaches it.
    async fn work_assignment(&self, target: &str) -> ApiResult<ApiReply> {
        let (seats, capacity) = self.read_snapshot(self.context.now).await?;
        let (seats, _, _) = self.current_snapshot(seats, capacity, None).await?;
        let assignment = seats.iter().find(|row| row.user_id == target);
        Ok(ApiReply::ok(json!({
            "product": self.team.product, "ownerKind": "TENANT", "ownerId": self.team.tenant_id,
            "userId": target, "seatId": assignment.map(|row| &row.seat_id),
        })))
    }

    async fn summary(&self) -> ApiResult<ApiReply> {
        let (seats, capacity) = self.read_snapshot(self.context.now).await?;
        let (seats, capacity, _) = self.current_snapshot(seats, capacity, None).await?;
        let used = seats.len();
        let assigned = seats.iter().any(|seat| seat.user_id == self.user.user_id);
        let items: Vec<_> = seats
            .into_iter()
            .filter(|seat| !self.user.self_only || seat.user_id == self.user.user_id)
            .collect();
        Ok(ApiReply::ok(json!({
            "product": self.team.product, "ownerKind": "TENANT", "ownerId": self.team.tenant_id,
            "subscriptionActive": capacity.is_some(), "seatLimit": capacity.and_then(|plan| plan.seat_limit),
            "usedSeats": used, "mySeatAssigned": assigned, "items": items,
        })))
    }

    async fn read_snapshot(&self, now: i64) -> ApiResult<(Vec<Seat>, Option<Capacity>)> {
        let [seats, capacity] = storage::batch_read(
            self.db,
            [self.team.list(self.db)?, self.team.capacity(self.db, now)?],
        )
        .await?;
        Ok((storage::rows(&seats)?, storage::first_row(&capacity)?))
    }

    async fn current_snapshot(
        &self,
        mut seats: Vec<Seat>,
        mut capacity: Option<Capacity>,
        target: Option<&str>,
    ) -> ApiResult<(Vec<Seat>, Option<Capacity>, Option<String>)> {
        if self.user.tenant_disabled() {
            return Ok((seats, capacity, None));
        }
        for attempt in 0..3 {
            let mut ids: Vec<_> = target.into_iter().collect();
            ids.extend(seats.iter().filter_map(|seat| {
                let user_id = seat.user_id.as_str();
                (Some(user_id) != target).then_some(user_id)
            }));
            let mut active = HashMap::new();
            let mut generations = HashSet::new();
            for chunk in ids.chunks(200) {
                let batch = active_tenant_members(
                    self.context.env,
                    self.team.tenant_id,
                    chunk,
                    self.context.request_id,
                )
                .await?;
                for (user_id, membership_id) in batch {
                    if !generations.insert(membership_id.clone())
                        || active.insert(user_id, membership_id).is_some()
                    {
                        return Err(ApiError::AUTH_UNAVAILABLE);
                    }
                }
            }
            let departed: Vec<_> = seats
                .iter()
                .filter(|seat| {
                    seat.membership_id.is_none()
                        || active.get(&seat.user_id) != seat.membership_id.as_ref()
                })
                .collect();
            if departed.is_empty() {
                return Ok((seats, capacity, target.and_then(|id| active.remove(id))));
            }
            self.reconcile(&departed).await?;
            if target.is_some_and(|id| !active.contains_key(id)) {
                return Err(ApiError::NOT_FOUND);
            }
            if attempt < 2 {
                (seats, capacity) = self.read_snapshot(self.context.now).await?;
            }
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
        let prepared = if operation == ASSIGN {
            let [receipt, seats, capacity] = storage::batch_read(
                self.db,
                [
                    key.read(self.db, now)?,
                    self.team.list(self.db)?,
                    self.team.capacity(self.db, now)?,
                ],
            )
            .await?;
            if let Some(receipt) = Receipt::verify(storage::first_row(&receipt)?, &hash)? {
                return ApiReply::stored(receipt.response_status, &receipt.response_json);
            }
            self.assign(
                target,
                storage::rows(&seats)?,
                storage::first_row(&capacity)?,
            )
            .await
        } else {
            let [receipt, seat] = storage::batch_read(
                self.db,
                [
                    key.read(self.db, now)?,
                    self.team.find_active(self.db, target)?,
                ],
            )
            .await?;
            if let Some(receipt) = Receipt::verify(storage::first_row(&receipt)?, &hash)? {
                return ApiReply::stored(receipt.response_status, &receipt.response_json);
            }
            self.revoke(storage::first_row(&seat)?)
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
                    let (seats, capacity) = self.read_snapshot(self.commit_time()).await?;
                    Self::check_capacity(&seats, target, capacity)?;
                }
                Err(error.into_api_error())
            }
        }
    }

    async fn assign(
        &self,
        target: &str,
        seats: Vec<Seat>,
        capacity: Option<Capacity>,
    ) -> ApiResult<(Vec<D1PreparedStatement>, ApiReply)> {
        let (seats, capacity, membership) =
            self.current_snapshot(seats, capacity, Some(target)).await?;
        let membership_id = membership.ok_or(ApiError::NOT_FOUND)?;
        Self::check_capacity(&seats, target, capacity)?;
        let seat = Seat {
            seat_id: generated_id(),
            user_id: target.into(),
            membership_id: Some(membership_id),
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

    fn check_capacity(seats: &[Seat], target: &str, capacity: Option<Capacity>) -> ApiResult<()> {
        let limit = capacity
            .and_then(|plan| plan.seat_limit)
            .ok_or(ApiError::SUBSCRIPTION_REQUIRED)?;
        if seats.iter().any(|seat| seat.user_id == target) {
            return Err(ApiError::SEAT_ALREADY_ASSIGNED);
        }
        if i128::try_from(seats.len()).map_err(|_| ApiError::BILLING_UNAVAILABLE)? >= limit.wide() {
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

    fn revoke(&self, seat: Option<Seat>) -> ApiResult<(Vec<D1PreparedStatement>, ApiReply)> {
        let seat = seat.ok_or(ApiError::NOT_FOUND)?;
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
