//! Real-time abuse risk listing and administrator release.

use serde::Deserialize;
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::{D1Database, Request};

use crate::app::RequestContext;
use crate::core::{
    http::{ApiError, ApiReply, ApiResult, generated_id as new_id, valid_id},
    idempotency::{self, Audit, RECEIPT_TTL_MS, ReceiptKey, Success},
    identity::{Owner, OwnerKind},
    storage::{self, CommitFailure, decimal, guard, integer, prepare},
    units::Amount,
};
use crate::maintenance::shanghai_day_key;

use super::query::{AdminQuery, require_empty_object, valid_identifier, valid_search};

const CALLING_SERVICE: &str = "billing-admin";
const RELEASE_OPERATION: &str = "billing.admin.abuse.release";

#[derive(Deserialize)]
struct AbuseListRow {
    id: String,
    owner_kind: OwnerKind,
    owner_id: String,
    actor_user_id: String,
    day_key: String,
    consecutive_aborts: i64,
    daily_risk_micro_cny: Amount,
    status: String,
    policy: String,
    triggered_at: Option<i64>,
    trigger_reason: Option<String>,
    released_at: Option<i64>,
    released_by: Option<String>,
    updated_at: i64,
}

#[derive(Deserialize)]
struct StatsRow {
    total_count: i64,
    limited_count: i64,
    consecutive_subject_count: i64,
    consecutive_total: i64,
    today_risk: Amount,
    released_count: i64,
}

fn list_query(
    db: &D1Database,
    query: &AdminQuery,
    page: &crate::core::pagination::Page,
) -> ApiResult<worker::D1PreparedStatement> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<JsValue> = Vec::new();
    if let Some(status) = query.get("status") {
        if !matches!(status, "NORMAL" | "LIMITED") {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("status=?");
        values.push(status.into());
    }
    if let Some(kind) = query.get("ownerKind") {
        if !matches!(kind, "USER" | "TENANT") {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("owner_kind=?");
        values.push(kind.into());
    }
    if let Some(owner_id) = query.get("ownerId") {
        if !valid_id(owner_id) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("owner_id=?");
        values.push(owner_id.into());
    }
    if let Some(actor) = query.get("actorUserId") {
        if !valid_id(actor) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("actor_user_id=?");
        values.push(actor.into());
    }
    if let Some(search) = query.get("q") {
        if !valid_search(search) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("(instr(lower(id),lower(?))>0 OR instr(lower(owner_id),lower(?))>0 OR instr(lower(actor_user_id),lower(?))>0)");
        values.extend([
            JsValue::from_str(search),
            JsValue::from_str(search),
            JsValue::from_str(search),
        ]);
    }
    if let Some(cursor) = &page.cursor {
        clauses.push("(updated_at, id) < (?, ?)");
        values.extend([integer(cursor.created_at)?, cursor.id.as_str().into()]);
    }
    let filters = clauses
        .iter()
        .map(|clause| format!(" AND {clause}"))
        .collect::<String>();
    let sql = format!(
        "SELECT id, owner_kind, owner_id, actor_user_id, day_key, consecutive_aborts,
                CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny, status, policy,
                triggered_at, trigger_reason, released_at, released_by, updated_at
         FROM billing_abuse_state WHERE 1=1{filters}
         ORDER BY updated_at DESC, id DESC LIMIT ?"
    );
    values.push((page.limit + 1).into());
    prepare(db, &sql, &values)
}

fn stats_query(db: &D1Database, today: &str) -> ApiResult<worker::D1PreparedStatement> {
    prepare(
        db,
        "SELECT
           (SELECT COUNT(*) FROM billing_abuse_state) AS total_count,
           (SELECT COUNT(*) FROM billing_abuse_state WHERE status='LIMITED') AS limited_count,
           (SELECT COUNT(*) FROM billing_abuse_state WHERE consecutive_aborts>0)
             AS consecutive_subject_count,
           (SELECT COALESCE(SUM(consecutive_aborts),0) FROM billing_abuse_state) AS consecutive_total,
           CAST((SELECT COALESCE(SUM(daily_risk_micro_cny),0) FROM billing_abuse_state
                 WHERE day_key=?) AS TEXT) AS today_risk,
           (SELECT COUNT(*) FROM billing_abuse_state WHERE released_at IS NOT NULL)
             AS released_count",
        &[today.into()],
    )
}

fn row_json(row: &AbuseListRow) -> Value {
    json!({
        "id": row.id,
        "ownerKind": row.owner_kind,
        "ownerId": row.owner_id,
        "actorUserId": row.actor_user_id,
        "dayKey": row.day_key,
        "consecutiveAborts": row.consecutive_aborts,
        "dailyRiskMicroCny": row.daily_risk_micro_cny,
        "status": row.status,
        "policy": row.policy,
        "triggeredAt": row.triggered_at,
        "triggerReason": row.trigger_reason,
        "releasedAt": row.released_at,
        "releasedBy": row.released_by,
        "updatedAt": row.updated_at,
    })
}

pub(super) async fn list(
    request: &Request,
    db: &D1Database,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    let query = AdminQuery::parse(
        request,
        &[
            "limit",
            "cursor",
            "status",
            "q",
            "ownerKind",
            "ownerId",
            "actorUserId",
        ],
    )?;
    let page = query.page()?;
    let today = shanghai_day_key(ctx.now);
    let [stats_result, list_result] = storage::batch_read(
        db,
        [stats_query(db, &today)?, list_query(db, &query, &page)?],
    )
    .await?;
    let stats: StatsRow =
        storage::first_row(&stats_result)?.ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let mut rows: Vec<AbuseListRow> = storage::rows(&list_result)?;
    let next_cursor = page.paginate_rows(&mut rows, |row| (row.updated_at, &row.id));
    let items: Vec<Value> = rows.iter().map(row_json).collect();
    Ok(ApiReply::ok(json!({
        "items": items,
        "nextCursor": next_cursor,
        "timeZone": "Asia/Shanghai",
        "dayKey": today,
        "stats": {
            "totalCount": stats.total_count,
            "limitedCount": stats.limited_count,
            "consecutiveAbortSubjects": stats.consecutive_subject_count,
            "consecutiveAbortsTotal": stats.consecutive_total,
            "dailyRiskMicroCny": stats.today_risk,
            "releasedCount": stats.released_count,
        },
    })))
}

#[derive(Deserialize)]
struct AbuseStateRow {
    id: String,
    owner_kind: OwnerKind,
    owner_id: String,
    actor_user_id: String,
    day_key: String,
    consecutive_aborts: i64,
    daily_risk_micro_cny: Amount,
    status: String,
    policy: String,
    triggered_at: Option<i64>,
    trigger_reason: Option<String>,
    released_at: Option<i64>,
    released_by: Option<String>,
    updated_at: i64,
}

async fn read_state(db: &D1Database, id: &str) -> ApiResult<Option<AbuseStateRow>> {
    prepare(
        db,
        "SELECT id, owner_kind, owner_id, actor_user_id, day_key, consecutive_aborts,
                CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny, status, policy,
                triggered_at, trigger_reason, released_at, released_by, updated_at
         FROM billing_abuse_state WHERE id=?",
        &[id.into()],
    )?
    .first(None)
    .await
    .map_err(|_| ApiError::BILLING_UNAVAILABLE)
}

pub(super) async fn release(
    id: &str,
    request: &mut Request,
    db: &D1Database,
    actor: &str,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    if !valid_identifier(id) {
        return Err(ApiError::INVALID_REQUEST);
    }
    require_empty_object(request).await?;
    let key = idempotency::header(request)?;
    let now = ctx.now;
    let admin_owner = Owner {
        kind: OwnerKind::User,
        id: actor.to_owned(),
    };
    let receipt_key = ReceiptKey {
        calling_service: CALLING_SERVICE,
        actor_user_id: actor,
        operation: RELEASE_OPERATION,
        product: "WORK",
        owner: &admin_owner,
        key: &key,
    };
    let hash = receipt_key.request_hash(id, &json!({}));
    for attempt in 0..4 {
        if let Some(receipt) = receipt_key.lookup(db, now, &hash).await? {
            return ApiReply::stored(receipt.response_status, &receipt.response_json);
        }
        let row = read_state(db, id).await?.ok_or(ApiError::NOT_FOUND)?;
        let changed = row.status != "NORMAL"
            || row.policy != "NORMAL"
            || row.consecutive_aborts != 0
            || row.daily_risk_micro_cny != Amount::ZERO
            || row.triggered_at.is_some()
            || row.trigger_reason.is_some();
        let released_at = if changed { Some(now) } else { row.released_at };
        let released_by = if changed {
            Some(actor.to_owned())
        } else {
            row.released_by.clone()
        };
        let updated_at = if changed { now } else { row.updated_at };
        let consecutive = if changed { 0 } else { row.consecutive_aborts };
        let daily_risk = if changed {
            Amount::ZERO
        } else {
            row.daily_risk_micro_cny
        };
        let state = json!({
            "id": row.id,
            "ownerKind": row.owner_kind,
            "ownerId": row.owner_id,
            "actorUserId": row.actor_user_id,
            "dayKey": row.day_key,
            "consecutiveAborts": consecutive,
            "dailyRiskMicroCny": daily_risk,
            "status": "NORMAL",
            "policy": "NORMAL",
            "triggeredAt": Value::Null,
            "triggerReason": Value::Null,
            "releasedAt": released_at,
            "releasedBy": released_by,
            "updatedAt": updated_at,
            "changed": changed,
        });
        let response = json!({ "data": state });
        let audit_id = new_id();
        let details = json!({
            "changed": changed,
            "previousStatus": row.status,
            "previousPolicy": row.policy,
            "previousConsecutiveAborts": row.consecutive_aborts,
            "previousDailyRiskMicroCny": row.daily_risk_micro_cny,
            "releasedAt": released_at,
            "releasedBy": released_by,
        });
        let owner = Owner {
            kind: row.owner_kind,
            id: row.owner_id.clone(),
        };
        let audit = Audit {
            id: &audit_id,
            calling_service: CALLING_SERVICE,
            actor_user_id: Some(actor),
            operation: RELEASE_OPERATION,
            target_id: id,
            product: "WORK",
            owner: &owner,
            request_id: ctx.request_id,
            details: &details,
            created_at: now,
        };
        let mut batch = Vec::new();
        if changed {
            batch.push(guard(
                db,
                "EXISTS (SELECT 1 FROM billing_abuse_state WHERE id=? AND updated_at=?
                   AND status=? AND policy=? AND consecutive_aborts=?
                   AND daily_risk_micro_cny=CAST(? AS INTEGER) AND day_key=?)",
                &[
                    row.id.as_str().into(),
                    integer(row.updated_at)?,
                    row.status.as_str().into(),
                    row.policy.as_str().into(),
                    integer(row.consecutive_aborts)?,
                    decimal(row.daily_risk_micro_cny),
                    row.day_key.as_str().into(),
                ],
            )?);
            batch.push(prepare(
                db,
                "UPDATE billing_abuse_state
                 SET consecutive_aborts=0, daily_risk_micro_cny=CAST(? AS INTEGER),
                     status='NORMAL', policy='NORMAL', triggered_at=NULL, trigger_reason=NULL,
                     released_at=?, released_by=?, updated_at=?
                 WHERE id=?",
                &[
                    decimal(Amount::ZERO),
                    integer(now)?,
                    actor.into(),
                    integer(now)?,
                    row.id.as_str().into(),
                ],
            )?);
        }
        batch.push(audit.prepare(db)?);
        match receipt_key
            .commit(
                db,
                batch,
                Success {
                    request_hash: &hash,
                    response_status: 200,
                    response: &response,
                    audit_id: &audit_id,
                    created_at: now,
                    expires_at: now + RECEIPT_TTL_MS,
                },
            )
            .await
        {
            Ok(()) => {
                return Ok(ApiReply {
                    status: 200,
                    body: response,
                });
            }
            Err(CommitFailure::GuardRejected) if attempt < 3 => {}
            Err(CommitFailure::GuardRejected) => return Err(ApiError::VERSION_CONFLICT),
            Err(CommitFailure::Database) => {
                if let Some(receipt) = receipt_key.lookup(db, now, &hash).await? {
                    return ApiReply::stored(receipt.response_status, &receipt.response_json);
                }
                if attempt == 3 {
                    return Err(ApiError::BILLING_UNAVAILABLE);
                }
            }
        }
    }
    Err(ApiError::VERSION_CONFLICT)
}
