use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use worker::{D1Database, Request};

use crate::{
    app::{RequestContext, Route},
    core::{
        http::{ApiError, ApiReply, ApiResult},
        identity::{VerifiedUser, require_internal_channel},
        logging::RequestEvents,
        pagination::Page,
        storage::{integer, prepare},
        units::{Amount, Signed},
    },
};

use super::{model::CreditScope, mutations, periods, snapshot};

pub(crate) async fn handle_user(
    route: &Route<'_>,
    request: &Request,
    db: &D1Database,
    user: &VerifiedUser,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    let scope = CreditScope {
        owner: &user.owner,
        product: &user.product,
    };
    let data = match route {
        Route::CreditBalance => {
            let at = ctx.now;
            let period = if user.tenant_disabled() {
                periods::period_at(db, &scope, at).await?
            } else {
                snapshot::balance(db, &scope, at, RequestEvents::new(ctx.env, ctx.request_id))
                    .await?
            };
            json!({
                "product": scope.product, "ownerKind": scope.owner.kind, "ownerId": scope.owner.id,
                "available": period.as_ref().map_or(Amount::ZERO, |row| row.available),
                "granted": period.as_ref().map_or(Amount::ZERO, |row| row.granted),
                "reserved": period.as_ref().map_or(Amount::ZERO, |row| row.reserved),
                "consumed": period.as_ref().map_or(Amount::ZERO, |row| row.consumed),
                "currentCreditPeriod": period.map(|row| json!({
                    "startsAt": row.starts_at, "expiresAt": row.expires_at
                })),
            })
        }
        Route::CreditLedger => {
            let page = Page::from_request(request)?;
            ledger(
                db,
                &scope,
                user.self_only.then_some(user.user_id.as_str()),
                page,
            )
            .await?
        }
        _ => return Err(ApiError::NOT_FOUND),
    };
    Ok(ApiReply::ok(data))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
struct LedgerItem {
    id: String,
    kind: String,
    credit_period_id: String,
    hold_id: Option<String>,
    #[serde(
        default,
        deserialize_with = "read_usage",
        skip_serializing_if = "Option::is_none"
    )]
    usage: Option<Value>,
    delta_granted: Signed,
    delta_available: Signed,
    delta_reserved: Signed,
    delta_consumed: Signed,
    delta_expired: Signed,
    reference_id: Option<String>,
    actor_user_id: Option<String>,
    calling_service: String,
    request_id: String,
    occurred_at: i64,
    created_at: i64,
}

fn read_usage<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Value>, D::Error> {
    Option::<String>::deserialize(deserializer)?
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(serde::de::Error::custom)
}

async fn ledger(
    db: &D1Database,
    scope: &CreditScope<'_>,
    actor: Option<&str>,
    page: Page,
) -> ApiResult<Value> {
    let mut sql = String::from(
        "SELECT id, kind, product, owner_kind, owner_id, credit_period_id, hold_id, CAST(delta_granted AS TEXT) AS delta_granted,
                CAST(delta_available AS TEXT) AS delta_available,
                CAST(delta_reserved AS TEXT) AS delta_reserved,
                CAST(delta_consumed AS TEXT) AS delta_consumed,
                CAST(delta_expired AS TEXT) AS delta_expired, reference_id, actor_user_id, calling_service,
                request_id, occurred_at, created_at
         FROM billing_credit_ledger WHERE product=? AND owner_kind=? AND owner_id=?",
    );
    let mut values = scope.values().to_vec();
    if let Some(actor) = actor {
        sql.push_str(" AND actor_user_id=? AND kind IN ('HOLD','SETTLE','RELEASE','CONSUME')");
        values.push(actor.into());
    }
    if let Some(cursor) = &page.cursor {
        sql.push_str(" AND (created_at,id) < (?,?)");
        values.extend([integer(cursor.created_at)?, cursor.id.as_str().into()]);
    }
    sql.push_str(" ORDER BY created_at DESC, id DESC LIMIT ?");
    values.push((page.limit + 1).into());
    let sql = include_str!("ledger.sql").replace("/* page */", &sql);
    let mut items: Vec<LedgerItem> = prepare(db, &sql, &values)?
        .all()
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
        .results()
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let next_cursor = page.paginate_rows(&mut items, |row| (row.created_at, &row.id));
    Ok(json!({ "items": items, "nextCursor": next_cursor }))
}

/// Uses the private Worker entrypoint (or the configured dev loopback) and rejects user credentials.
pub(crate) async fn handle_internal(
    route: &Route<'_>,
    request: Request,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    require_internal_channel(&request, ctx.env)?;
    if request
        .headers()
        .has("Authorization")
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
        || request
            .headers()
            .has("Cookie")
            .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
    {
        return Err(ApiError::NOT_FOUND);
    }
    mutations::handle(route, request, ctx).await
}
