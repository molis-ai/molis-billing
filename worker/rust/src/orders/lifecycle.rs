//! Work's private subscription clock and short-lived cleanup exclusion.
use serde::Deserialize;
use serde_json::json;
use worker::Request;

use crate::{
    app::RequestContext,
    core::{
        calendar::DATE_MAX,
        http::{ApiError, ApiReply, ApiResult, read_json, valid_id},
        identity::{Owner, require_internal_channel},
        storage::{self, integer, prepare},
    },
};

const SNAPSHOT: &str = include_str!("lifecycle.sql");
const LEASE_MS: i64 = 60_000;

#[derive(Deserialize)]
#[serde(rename_all = "UPPERCASE")]
enum Action {
    Check,
    Claim,
    Release,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    product: String,
    owner: Owner,
    action: Action,
    expected_ended_at: Option<i64>,
    claim_id: Option<String>,
}

#[derive(Deserialize)]
struct Snapshot {
    active: i64,
    has_future: i64,
    paid_through_at: Option<i64>,
    ended_at: Option<i64>,
    cleanup_at: Option<i64>,
    protected_until: Option<i64>,
    cleanup_disclosed: i64,
    history_retention_days: Option<String>,
}

pub(crate) async fn handle(
    mut request: Request,
    context: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    require_internal_channel(&request, context.env)?;
    let query: Query = read_json(&mut request)
        .await?
        .ok_or(ApiError::INVALID_REQUEST)?;
    if query.product != "WORK"
        || !valid_id(&query.owner.id)
        || query.claim_id.as_deref().is_some_and(|key| !valid_id(key))
    {
        return Err(ApiError::INVALID_REQUEST);
    }
    let db = context.db()?;
    let now = context.now;
    let scope = [
        query.product.as_str().into(),
        query.owner.kind.as_str().into(),
        query.owner.id.as_str().into(),
        integer(now)?,
    ];
    let mut batch = Vec::new();
    let mut claim = None;
    match (
        &query.action,
        query.claim_id.as_deref(),
        query.expected_ended_at,
    ) {
        (Action::Check, None, None) => {}
        (Action::Release, Some(id), _) => {
            let mut values = scope[..3].to_vec();
            values.push(id.into());
            batch.push(prepare(
                &db,
                "DELETE FROM billing_cloud_cleanup_claim
                 WHERE product=?1 AND owner_kind=?2 AND owner_id=?3 AND claim_id=?4",
                &values,
            )?);
        }
        (Action::Claim, Some(id), Some(end)) if (0..=now).contains(&end) => {
            // Read the generation and acquire its lease in a single write. An
            // already live lease cannot be extended, even by a duplicate job.
            let mut values = scope.to_vec();
            values.extend([integer(end)?, id.into(), integer(now + LEASE_MS)?]);
            batch.push(prepare(&db, &format!(
                "INSERT INTO billing_cloud_cleanup_claim
                 (product,owner_kind,owner_id,ended_at,claim_id,claim_until)
                 SELECT ?1,?2,?3,?5,?6,?7 FROM ({SNAPSHOT})
                 WHERE ended_at=?5 AND active=0 AND has_future=0 AND cleanup_at<=?4
                   AND NOT EXISTS (SELECT 1 FROM billing_order
                     WHERE product=?1 AND owner_kind=?2 AND owner_id=?3
                       AND status='PENDING_PAYMENT' AND payment_expires_at>?4)
                 ON CONFLICT(product,owner_kind,owner_id) DO UPDATE SET
                   ended_at=excluded.ended_at,claim_id=excluded.claim_id,claim_until=excluded.claim_until
                 WHERE billing_cloud_cleanup_claim.claim_until<=?4"), &values)?);
            batch.push(prepare(
                &db,
                "SELECT claim_until FROM billing_cloud_cleanup_claim
                 WHERE product=?1 AND owner_kind=?2 AND owner_id=?3 AND claim_until>?4
                 AND ended_at=?5 AND claim_id=?6",
                &values[..6],
            )?);
            claim = Some(id);
        }
        _ => return Err(ApiError::INVALID_REQUEST),
    }
    batch.push(prepare(&db, SNAPSHOT, &scope)?);
    let results = storage::commit(&db, batch)
        .await
        .map_err(storage::CommitFailure::into_api_error)?;
    let snapshot: Snapshot =
        storage::first_row(results.last().ok_or(ApiError::BILLING_UNAVAILABLE)?)?
            .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    if snapshot
        .cleanup_at
        .is_some_and(|at| !(0..=DATE_MAX).contains(&at))
    {
        return Err(ApiError::BILLING_UNAVAILABLE);
    }
    let until = if claim.is_some() {
        #[derive(Deserialize)]
        struct Lease {
            claim_until: i64,
        }
        let row: Lease = storage::first_row(results.get(1).ok_or(ApiError::BILLING_UNAVAILABLE)?)?
            .ok_or(ApiError::VERSION_CONFLICT)?;
        Some(row.claim_until)
    } else {
        None
    };
    Ok(ApiReply::ok(json!({
        "product": query.product, "owner": query.owner, "now": now,
        "active": snapshot.active != 0, "hasFuture": snapshot.has_future != 0,
        "paidThroughAt": snapshot.paid_through_at, "endedAt": snapshot.ended_at,
        "cleanupAt": snapshot.cleanup_at, "protectedUntil": snapshot.protected_until,
        "cleanupDisclosed": snapshot.cleanup_disclosed != 0,
        "historyRetentionDays": snapshot.history_retention_days,
        "claimId": claim, "claimUntil": until,
    })))
}
