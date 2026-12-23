//! Private platform billing administration routing and authorization boundary.

use worker::Request;

use crate::app::{RequestContext, Route};
use crate::core::{
    http::{ApiError, ApiReply, ApiResult},
    identity::{authorize_platform_admin, require_internal_channel},
};

use super::{abuse, calls, orders, overview, pricing, statements};

const FORBIDDEN_HEADERS: [&str; 4] = ["Cookie", "Origin", "X-CSRF-Token", "X-Actor-User-Id"];

pub(crate) async fn handle(
    route: &Route<'_>,
    mut request: Request,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    require_internal_channel(&request, ctx.env)?;
    for header in FORBIDDEN_HEADERS {
        if request
            .headers()
            .has(header)
            .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
        {
            return Err(ApiError::NOT_FOUND);
        }
    }
    let actor = authorize_platform_admin(&request, ctx.env, ctx.request_id).await?;
    let db = ctx.db()?;
    match route {
        Route::AdminOverview => overview::handle(&request, &db).await,
        Route::AdminStatements(month) => {
            statements::update(month, &mut request, &db, &actor, ctx).await
        }
        Route::AdminPricing => pricing::handle(&request),
        Route::AdminOrders => orders::list(&request, &db, ctx).await,
        Route::AdminOrder(id) => orders::detail(id, &request, &db, ctx).await,
        Route::AdminOrderRefund(id) => orders::refund(id, &mut request, &db, &actor, ctx).await,
        Route::AdminCalls => calls::list(&request, &db).await,
        Route::AdminCall(attempt) => calls::detail(attempt, &request, &db).await,
        Route::AdminAbuse => abuse::list(&request, &db, ctx).await,
        Route::AdminAbuseRelease(id) => abuse::release(id, &mut request, &db, &actor, ctx).await,
        _ => Err(ApiError::NOT_FOUND),
    }
}
