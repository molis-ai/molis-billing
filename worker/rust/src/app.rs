use crate::policy::Capability;
use serde_json::{Value, json};
use worker::{D1Database, Env, Method, Request, Response, Result};

use crate::core::{
    http::{ApiError, ApiReply, ApiResult, json_response, read_json, request_id, valid_id},
    identity::{
        OwnerKind, SessionScope, UserAccess, UserContext, authorize_user, user_session_scope,
    },
    logging::{self, RequestEvents},
    storage,
};
use crate::{
    admin, audit, catalog, credit,
    orders::{Orders, webhook},
    seats,
};

pub(crate) struct RequestContext<'a> {
    pub(crate) env: &'a Env,
    pub(crate) request_id: &'a str,
    pub(crate) now: i64,
    #[cfg(feature = "test-fixture")]
    pub(crate) test: crate::testing::Hooks,
}

impl RequestContext<'_> {
    pub(crate) fn db(&self) -> ApiResult<D1Database> {
        self.env.d1("DB").map_err(|_| ApiError::BILLING_UNAVAILABLE)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Route<'a> {
    Health,
    Readiness,
    Catalog,
    Subscription,
    Lifecycle,
    ListOrders,
    GetOrder(&'a str),
    CreateOrder,
    #[cfg(feature = "mock-payment")]
    MockPay(&'a str),
    Refund(&'a str),
    CreditBalance,
    CreditLedger,
    Entitlement,
    ListSeats,
    WorkSeat,
    AssignSeat,
    RevokeSeat(&'a str),
    PlatformAudit,
    CreateHold,
    RenewHold(&'a str),
    SettleHold(&'a str),
    ReleaseHold(&'a str),
    Consume,
    AdjustRefund,
    AdminOverview,
    AdminStatements(&'a str),
    AdminPricing,
    AdminOrders,
    AdminOrder(&'a str),
    AdminOrderRefund(&'a str),
    AdminCalls,
    AdminCall(&'a str),
    AdminAbuse,
    AdminAbuseRelease(&'a str),
    Webhook(&'a str),
    NotFound,
}

impl Route<'_> {
    fn user_access(&self) -> Option<UserAccess> {
        match self {
            Self::Entitlement | Self::WorkSeat => Some(UserAccess::Entitlement),
            Self::Catalog => Some(UserAccess::Policy(Capability::CatalogRead)),
            Self::Subscription => Some(UserAccess::Policy(Capability::SubscriptionRead)),
            Self::CreditBalance => Some(UserAccess::Policy(Capability::CreditBalanceRead)),
            Self::CreditLedger => Some(UserAccess::Policy(Capability::CreditLedgerRead)),
            Self::ListSeats => Some(UserAccess::Policy(Capability::SeatRead)),
            Self::ListOrders | Self::GetOrder(_) => Some(UserAccess::Policy(Capability::OrderRead)),
            Self::CreateOrder | Self::Refund(_) => {
                Some(UserAccess::Policy(Capability::OrderManage))
            }
            Self::AssignSeat | Self::RevokeSeat(_) => {
                Some(UserAccess::Policy(Capability::SeatManage))
            }
            #[cfg(feature = "mock-payment")]
            Self::MockPay(_) => Some(UserAccess::Policy(Capability::OrderManage)),
            _ => None,
        }
    }

    fn accepts_product_session(&self) -> bool {
        matches!(
            self,
            Self::Subscription | Self::CreditBalance | Self::CreditLedger | Self::Entitlement
        )
    }

    fn paginated(&self) -> bool {
        matches!(self, Self::ListOrders | Self::CreditLedger)
    }

    fn needs_key(&self) -> bool {
        match self {
            Self::CreateOrder | Self::Refund(_) | Self::AssignSeat | Self::RevokeSeat(_) => true,
            #[cfg(feature = "mock-payment")]
            Self::MockPay(_) => true,
            _ => false,
        }
    }

    fn user_body(&self) -> UserBody {
        match self {
            Self::CreateOrder | Self::AssignSeat => UserBody::Json,
            Self::Entitlement | Self::Refund(_) | Self::RevokeSeat(_) => UserBody::EmptyJson,
            #[cfg(feature = "mock-payment")]
            Self::MockPay(_) => UserBody::EmptyJson,
            _ => UserBody::None,
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Self::Health => "/api/v1/health",
            Self::Readiness => "/api/v1/readiness",
            Self::Catalog => "/api/v1/catalog/plans",
            Self::Subscription => "/api/v1/subscriptions",
            Self::Lifecycle => "/internal/v1/subscriptions/lifecycle",
            Self::ListOrders | Self::CreateOrder => "/api/v1/orders",
            Self::GetOrder(_) => "/api/v1/orders/{id}",
            #[cfg(feature = "mock-payment")]
            Self::MockPay(_) => "/api/v1/orders/{id}/mock-pay",
            Self::Refund(_) => "/api/v1/orders/{id}/refund",
            Self::CreditBalance => "/api/v1/credits/balance",
            Self::CreditLedger => "/api/v1/credits/ledger",
            Self::Entitlement => "/api/v1/entitlements/check",
            Self::WorkSeat => "/internal/v1/work/seat",
            Self::ListSeats | Self::AssignSeat => "/api/v1/seats",
            Self::RevokeSeat(_) => "/api/v1/seats/{id}/revoke",
            Self::PlatformAudit => "/internal/v1/audit-events",
            Self::CreateHold => "/internal/v1/credits/holds",
            Self::RenewHold(_) => "/internal/v1/credits/holds/{id}/renew",
            Self::SettleHold(_) => "/internal/v1/credits/holds/{id}/settle",
            Self::ReleaseHold(_) => "/internal/v1/credits/holds/{id}/release",
            Self::Consume => "/internal/v1/credits/consume",
            Self::AdjustRefund => "/internal/v1/credits/adjust-refund",
            Self::AdminOverview => "/internal/v1/admin/overview",
            Self::AdminStatements(_) => "/internal/v1/admin/statements/{month}",
            Self::AdminPricing => "/internal/v1/admin/pricing",
            Self::AdminOrders => "/internal/v1/admin/orders",
            Self::AdminOrder(_) => "/internal/v1/admin/orders/{id}",
            Self::AdminOrderRefund(_) => "/internal/v1/admin/orders/{id}/refund",
            Self::AdminCalls => "/internal/v1/admin/calls",
            Self::AdminCall(_) => "/internal/v1/admin/calls/{attemptId}",
            Self::AdminAbuse => "/internal/v1/admin/abuse",
            Self::AdminAbuseRelease(_) => "/internal/v1/admin/abuse/{id}/release",
            Self::Webhook(_) => "/api/v1/webhooks/{provider}",
            Self::NotFound => "not_found",
        }
    }
}

enum UserBody {
    None,
    EmptyJson,
    Json,
}

fn route(method: Method, path: &str) -> Route<'_> {
    let parts: Vec<_> = path.split('/').collect();
    match (method, parts.as_slice()) {
        (Method::Get, ["", "api", "v1", "health"]) => Route::Health,
        (Method::Get, ["", "api", "v1", "readiness"]) => Route::Readiness,
        (Method::Get, ["", "api", "v1", "catalog", "plans"]) => Route::Catalog,
        (Method::Get, ["", "api", "v1", "subscriptions"]) => Route::Subscription,
        (Method::Post, ["", "internal", "v1", "subscriptions", "lifecycle"]) => Route::Lifecycle,
        (Method::Get, ["", "api", "v1", "orders"]) => Route::ListOrders,
        (Method::Get, ["", "api", "v1", "orders", id]) if valid_id(id) => Route::GetOrder(id),
        (Method::Post, ["", "api", "v1", "orders"]) => Route::CreateOrder,
        #[cfg(feature = "mock-payment")]
        (Method::Post, ["", "api", "v1", "orders", id, "mock-pay"]) if valid_id(id) => {
            Route::MockPay(id)
        }
        (Method::Post, ["", "api", "v1", "orders", id, "refund"]) if valid_id(id) => {
            Route::Refund(id)
        }
        (Method::Get, ["", "api", "v1", "credits", "balance"]) => Route::CreditBalance,
        (Method::Get, ["", "api", "v1", "credits", "ledger"]) => Route::CreditLedger,
        (Method::Post, ["", "api", "v1", "entitlements", "check"]) => Route::Entitlement,
        (Method::Get, ["", "internal", "v1", "work", "seat"]) => Route::WorkSeat,
        (Method::Get, ["", "api", "v1", "seats"]) => Route::ListSeats,
        (Method::Post, ["", "api", "v1", "seats"]) => Route::AssignSeat,
        (Method::Post, ["", "api", "v1", "seats", id, "revoke"]) if valid_id(id) => {
            Route::RevokeSeat(id)
        }
        (Method::Get, ["", "internal", "v1", "audit-events"]) => Route::PlatformAudit,
        (Method::Post, ["", "internal", "v1", "credits", "holds"]) => Route::CreateHold,
        (Method::Post, ["", "internal", "v1", "credits", "holds", id, "renew"]) if valid_id(id) => {
            Route::RenewHold(id)
        }
        (Method::Post, ["", "internal", "v1", "credits", "holds", id, "settle"])
            if valid_id(id) =>
        {
            Route::SettleHold(id)
        }
        (Method::Post, ["", "internal", "v1", "credits", "holds", id, "release"])
            if valid_id(id) =>
        {
            Route::ReleaseHold(id)
        }
        (Method::Post, ["", "internal", "v1", "credits", "consume"]) => Route::Consume,
        (Method::Post, ["", "internal", "v1", "credits", "adjust-refund"]) => Route::AdjustRefund,
        (Method::Get, ["", "internal", "v1", "admin", "overview"]) => Route::AdminOverview,
        (Method::Put, ["", "internal", "v1", "admin", "statements", month]) if valid_id(month) => {
            Route::AdminStatements(month)
        }
        (Method::Get, ["", "internal", "v1", "admin", "pricing"]) => Route::AdminPricing,
        (Method::Get, ["", "internal", "v1", "admin", "orders"]) => Route::AdminOrders,
        (Method::Get, ["", "internal", "v1", "admin", "orders", id]) if valid_id(id) => {
            Route::AdminOrder(id)
        }
        (Method::Post, ["", "internal", "v1", "admin", "orders", id, "refund"]) if valid_id(id) => {
            Route::AdminOrderRefund(id)
        }
        (Method::Get, ["", "internal", "v1", "admin", "calls"]) => Route::AdminCalls,
        (Method::Get, ["", "internal", "v1", "admin", "calls", attempt]) if valid_id(attempt) => {
            Route::AdminCall(attempt)
        }
        (Method::Get, ["", "internal", "v1", "admin", "abuse"]) => Route::AdminAbuse,
        (Method::Post, ["", "internal", "v1", "admin", "abuse", id, "release"]) if valid_id(id) => {
            Route::AdminAbuseRelease(id)
        }
        (Method::Post, ["", "api", "v1", "webhooks", provider]) if valid_id(provider) => {
            Route::Webhook(provider)
        }
        _ => Route::NotFound,
    }
}

pub(crate) async fn handle(request: Request, env: Env) -> Result<Response> {
    let started = storage::now();
    let id = request_id(&request);
    let path = request.path();
    let method = request.inner().method();
    let route = route(request.method(), &path);
    let result = dispatch(&route, &path, request, &env, &id, started).await;
    if let Err(error) = &result {
        let order = match route {
            Route::CreateOrder => Some(("created", "none")),
            #[cfg(feature = "mock-payment")]
            Route::MockPay(_) => Some(("paid", "mock")),
            Route::Refund(_) | Route::AdminOrderRefund(_) => Some((
                "refunded",
                if logging::environment(&env) == "prod" {
                    "none"
                } else if cfg!(feature = "mock-payment") {
                    "mock"
                } else {
                    "none"
                },
            )),
            _ => None,
        };
        if let Some((action, provider)) = order {
            RequestEvents::new(&env, &id).order(action, provider, Some(error));
        }
    }
    if route == Route::Entitlement {
        let (allowed, reason) = match &result {
            Ok(reply) if reply.body["data"]["entitlements"].is_object() => (true, "ok"),
            Ok(reply) if reply.body["data"]["active"] == true => (false, "seat_required"),
            Ok(_) => (false, "inactive"),
            Err(error) => (false, error.code),
        };
        logging::event(
            "billing.entitlement.checked",
            logging::environment(&env),
            &id,
            [("allowed", json!(allowed)), ("reason", json!(reason))],
            result.as_ref().is_err_and(|error| error.status >= 500),
        );
    }
    let (status, error_code, body) = match result {
        Ok(reply) => (reply.status, None, reply.body),
        Err(error) => (error.status, Some(error.code), error.body(&id)),
    };
    if !matches!(route, Route::Health | Route::Readiness) || !(200..300).contains(&status) {
        let code = if (200..400).contains(&status) {
            "none"
        } else {
            error_code.unwrap_or("http_error")
        };
        logging::event(
            "billing.http.request",
            logging::environment(&env),
            &id,
            [
                (
                    "method",
                    json!(match method.as_str() {
                        "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" =>
                            method.as_str(),
                        _ => "OTHER",
                    }),
                ),
                ("route", json!(route.label())),
                ("status", json!(status)),
                ("error_code", json!(code)),
                ("duration_ms", json!((storage::now() - started).max(0))),
            ],
            status >= 500,
        );
    }
    json_response(status, &body, &id)
}

async fn dispatch(
    route: &Route<'_>,
    _path: &str,
    request: Request,
    env: &Env,
    id: &str,
    started: i64,
) -> ApiResult<ApiReply> {
    validate_method(&request)?;
    #[cfg(feature = "test-fixture")]
    let test = crate::testing::Hooks::from_request(&request, env)?;
    #[cfg(feature = "test-fixture")]
    let now = test.now.unwrap_or(started);
    #[cfg(not(feature = "test-fixture"))]
    let now = started;
    let context = RequestContext {
        env,
        request_id: id,
        now,
        #[cfg(feature = "test-fixture")]
        test,
    };
    #[cfg(feature = "test-fixture")]
    if let Some(reply) = crate::testing::dispatch(_path, &request, &context).await {
        return reply;
    }

    match route {
        Route::Health => Ok(ApiReply::ok(json!({
            "status": "UP",
            "service": "molis-billing",
            "environment": env.var("ENVIRONMENT_ID").map_err(|_| ApiError::BILLING_UNAVAILABLE)?.to_string(),
        }))),
        Route::Readiness => {
            let ready = match context.db() {
                Ok(db) => {
                    db.prepare(include_str!("core/readiness.sql"))
                        .first::<i32>(Some("ok"))
                        .await
                }
                Err(_) => return Err(ApiError::new(503, "NOT_READY", "Database unavailable")),
            };
            if !matches!(ready, Ok(Some(1))) {
                return Err(ApiError::new(503, "NOT_READY", "Database unavailable"));
            }
            Ok(ApiReply::ok(json!({"status": "READY", "database": "UP"})))
        }
        Route::Webhook(provider) => {
            let db = context.db()?;
            webhook(Orders::new(&db, &context), provider, request, &context).await
        }
        Route::Lifecycle => crate::orders::lifecycle::handle(request, &context).await,
        Route::PlatformAudit => audit::handle(&request, &context).await,
        Route::CreateHold
        | Route::RenewHold(_)
        | Route::SettleHold(_)
        | Route::ReleaseHold(_)
        | Route::Consume
        | Route::AdjustRefund => credit::handle_internal(route, request, &context).await,
        Route::AdminOverview
        | Route::AdminStatements(_)
        | Route::AdminPricing
        | Route::AdminOrders
        | Route::AdminOrder(_)
        | Route::AdminOrderRefund(_)
        | Route::AdminCalls
        | Route::AdminCall(_)
        | Route::AdminAbuse
        | Route::AdminAbuseRelease(_) => admin::handle(route, request, &context).await,
        route => {
            let access =
                route
                    .user_access()
                    .ok_or(ApiError::new(404, "NOT_FOUND", "Route not found"))?;
            handle_user(route, access, request, &context).await
        }
    }
}

fn validate_method(request: &Request) -> ApiResult<()> {
    let actual = request.inner().method();
    if actual == request.method().as_ref() {
        Ok(())
    } else {
        Err(ApiError::new(
            405,
            "METHOD_NOT_ALLOWED",
            "Method not allowed",
        ))
    }
}

// Internal Work binding only. A public product bearer or a console request alone
// cannot opt into this flow. Auth still verifies the token, owner and capability.
fn work_session(
    route: &Route<'_>,
    subject: &UserContext,
    scope: SessionScope,
    actor: Option<&str>,
) -> ApiResult<SessionScope> {
    if matches!(route, Route::WorkSeat)
        && (actor.is_none() || subject.owner_kind != OwnerKind::Tenant)
    {
        return Err(ApiError::FORBIDDEN);
    }
    let Some(id) = actor else { return Ok(scope) };
    if !matches!(scope, SessionScope::Console)
        || !valid_id(id)
        || subject.product != "WORK"
        || !(matches!(
            route,
            Route::Subscription
                | Route::WorkSeat
                | Route::Catalog
                | Route::CreditBalance
                | Route::CreditLedger
                | Route::ListOrders
        ) || (matches!(route, Route::CreateOrder) && subject.owner_kind == OwnerKind::User))
        || (subject.owner_kind == OwnerKind::User && subject.owner_id.as_deref() != Some(id))
    {
        return Err(ApiError::FORBIDDEN);
    }
    Ok(SessionScope::Product)
}

async fn handle_user(
    route: &Route<'_>,
    access: UserAccess,
    mut request: Request,
    context: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    let scope = user_session_scope(&request, context.env, route.accepts_product_session())?;
    let subject = UserContext::from_request(&request, route.paginated())?;
    let actor = request
        .headers()
        .get("X-Molis-Work-Subject")
        .map_err(|_| ApiError::INVALID_REQUEST)?;
    let scope = work_session(route, &subject, scope, actor.as_deref())?;
    let is_seat_route = matches!(
        route,
        Route::ListSeats | Route::AssignSeat | Route::RevokeSeat(_)
    );
    if is_seat_route && subject.owner_kind != OwnerKind::Tenant {
        return Err(ApiError::INVALID_REQUEST);
    }
    validate_user_request(route, &mut request).await?;
    let user = authorize_user(
        &request,
        context.env,
        subject,
        access,
        scope,
        context.request_id,
        context.now,
    )
    .await?;
    if actor.is_some_and(|id| id != user.user_id) {
        return Err(ApiError::FORBIDDEN);
    }
    let db = context.db()?;
    match route {
        Route::CreditBalance | Route::CreditLedger => {
            credit::handle_user(route, &request, &db, &user, context).await
        }
        Route::WorkSeat | Route::ListSeats | Route::AssignSeat | Route::RevokeSeat(_) => {
            seats::handle(route, request, &db, &user, context).await
        }
        Route::Catalog => {
            let plans = catalog::list_plans(&db, &user.product, user.owner.kind).await?;
            Ok(ApiReply::ok(json!({"items": plans})))
        }
        _ => {
            Orders::new(&db, context)
                .dispatch(
                    route,
                    request,
                    context.env,
                    &user,
                    RequestEvents::new(context.env, context.request_id),
                )
                .await
        }
    }
}

async fn validate_user_request(route: &Route<'_>, request: &mut Request) -> ApiResult<()> {
    let key = request
        .headers()
        .get("Idempotency-Key")
        .map_err(|_| ApiError::INVALID_REQUEST)?;
    if (route.needs_key() && key.is_none()) || key.as_deref().is_some_and(|key| !valid_id(key)) {
        return Err(ApiError::INVALID_REQUEST);
    }
    match route.user_body() {
        UserBody::None if request.inner().body().is_some() => Err(ApiError::INVALID_REQUEST),
        UserBody::EmptyJson => {
            let body = read_json::<serde_json::Map<String, Value>>(request).await?;
            if body.is_some_and(|object| !object.is_empty()) {
                return Err(ApiError::INVALID_REQUEST);
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_only_uses_verified_channel_and_settings_routes() {
        let mut subject = UserContext {
            product: "WORK".into(),
            owner_kind: OwnerKind::User,
            owner_id: Some("user-1".into()),
        };
        let actor = Some("user-1");
        for route in [
            Route::CreateOrder,
            Route::ListOrders,
            Route::CreditBalance,
            Route::Subscription,
            Route::CreditLedger,
            Route::Catalog,
        ] {
            assert!(matches!(
                work_session(&route, &subject, SessionScope::Console, actor),
                Ok(SessionScope::Product)
            ));
            assert!(matches!(
                work_session(&route, &subject, SessionScope::Console, None),
                Ok(SessionScope::Console)
            ));
            assert!(work_session(&route, &subject, SessionScope::Product, actor).is_err());
            assert!(work_session(&route, &subject, SessionScope::Console, Some("other")).is_err());
        }
        assert!(work_session(&Route::Refund("o"), &subject, SessionScope::Console, actor).is_err());
        subject.owner_kind = OwnerKind::Tenant;
        assert!(work_session(&Route::CreateOrder, &subject, SessionScope::Console, actor).is_err());
        subject.product = "OTHER".into();
        assert!(
            work_session(&Route::Subscription, &subject, SessionScope::Console, actor).is_err()
        );
    }

    #[test]
    fn probes_keep_their_existing_routes() {
        assert_eq!(route(Method::Get, "/api/v1/health"), Route::Health);
        assert_eq!(route(Method::Get, "/api/v1/readiness"), Route::Readiness);
        assert_eq!(route(Method::Post, "/api/v1/health"), Route::NotFound);
    }

    #[test]
    fn shared_route_matching_rejects_wrong_method_and_extra_segments() {
        #[cfg(feature = "mock-payment")]
        assert_eq!(
            route(Method::Post, "/api/v1/orders/o-1/mock-pay"),
            Route::MockPay("o-1")
        );
        #[cfg(not(feature = "mock-payment"))]
        assert_eq!(
            route(Method::Post, "/api/v1/orders/o-1/mock-pay"),
            Route::NotFound
        );
        assert_eq!(
            route(Method::Get, "/api/v1/orders/o-1/mock-pay"),
            Route::NotFound
        );
        assert_eq!(
            route(Method::Post, "/internal/v1/credits/holds/h-1/settle"),
            Route::SettleHold("h-1")
        );
        assert_eq!(
            route(Method::Post, "/internal/v1/credits/holds/h-1/settle/"),
            Route::NotFound
        );
        assert_eq!(route(Method::Get, "/api/v1/unknown"), Route::NotFound);
        assert_eq!(
            route(Method::Get, "/internal/v1/admin/overview"),
            Route::AdminOverview
        );
        assert_eq!(
            route(Method::Put, "/internal/v1/admin/statements/2027-01"),
            Route::AdminStatements("2027-01")
        );
        assert_eq!(
            route(Method::Post, "/internal/v1/admin/orders/o-1/refund"),
            Route::AdminOrderRefund("o-1")
        );
        assert_eq!(
            route(Method::Get, "/internal/v1/admin/calls/attempt-1"),
            Route::AdminCall("attempt-1")
        );
        assert_eq!(
            route(Method::Post, "/internal/v1/admin/abuse/abuse-1/release"),
            Route::AdminAbuseRelease("abuse-1")
        );
        assert_eq!(
            route(Method::Get, "/internal/v1/admin/orders/o-1/refund"),
            Route::NotFound
        );
        assert_eq!(
            route(Method::Post, "/internal/v1/admin/statements/2027-01"),
            Route::NotFound
        );
    }
}
