//! Identity comes from a fresh server-to-server Auth assertion for the specific subject.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::policy::{self, Capability, Grant, Role};
use std::collections::{HashMap, HashSet};
use subtle::ConstantTimeEq;
use wasm_bindgen::{JsValue, prelude::wasm_bindgen};
use worker::{Env, Request};

use crate::core::{
    http::{ApiError, ApiResult, valid_id},
    logging, storage,
};

const VERIFY_SUBJECT: &str = "/internal/v1/subjects/verify";
const VERIFY_MEMBERS: &str = "/internal/v1/tenants/members/verify";
const AUTHORIZE_AUDIT: &str = "/internal/v1/platform/audit/authorize";
const AUTHORIZE_ADMIN: &str = "/internal/v1/platform/billing/authorize";
const ADMIN_PERMISSION: &str = "PLATFORM_PERMISSION_WRITE";
const INTERNAL_HEADER: &str = "X-Molis-Internal-Secret";

#[wasm_bindgen(module = "/src/runtime/foundation.js")]
extern "C" {
    #[wasm_bindgen(catch, js_name = authFetch)]
    async fn auth_fetch(
        env: &JsValue,
        path: &str,
        authorization: &str,
        body: &str,
        request_id: &str,
        etag: &str,
    ) -> Result<String, JsValue>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub(crate) enum OwnerKind {
    User,
    Tenant,
}

impl OwnerKind {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::User => "USER",
            Self::Tenant => "TENANT",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct Owner {
    pub(crate) kind: OwnerKind,
    pub(crate) id: String,
}

#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
enum TenantStatus {
    Active,
    Disabled,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VerifiedUser {
    pub(crate) user_id: String,
    pub(crate) product: String,
    pub(crate) owner: Owner,
    role: Role,
    tenant_status: Option<TenantStatus>,
    role_policy_version: Option<u64>,
    #[serde(skip)]
    pub(crate) self_only: bool,
    #[serde(skip)]
    pub(crate) can_read_orders: bool,
}

impl VerifiedUser {
    pub(crate) fn tenant_disabled(&self) -> bool {
        self.tenant_status == Some(TenantStatus::Disabled)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum UserAccess {
    Policy(Capability),
    Entitlement,
}

pub(crate) enum SessionScope {
    Console,
    Product,
}

#[derive(Debug)]
pub(crate) struct UserContext {
    pub(crate) product: String,
    pub(crate) owner_kind: OwnerKind,
    pub(crate) owner_id: Option<String>,
}

impl UserContext {
    pub(crate) fn from_request(request: &Request, paginated: bool) -> ApiResult<Self> {
        let url = request.url().map_err(|_| ApiError::INVALID_REQUEST)?;
        let mut product = None;
        let mut kind = None;
        let mut id = None;
        for (key, value) in url.query_pairs() {
            let slot = match key.as_ref() {
                "product" => &mut product,
                "ownerKind" => &mut kind,
                "ownerId" => &mut id,
                "limit" | "cursor" if paginated => continue,
                _ => return Err(ApiError::INVALID_REQUEST),
            };
            if slot.replace(value.into_owned()).is_some() {
                return Err(ApiError::INVALID_REQUEST);
            }
        }
        let owner_kind = match kind.as_deref() {
            None | Some("USER") => OwnerKind::User,
            Some("TENANT") => OwnerKind::Tenant,
            _ => return Err(ApiError::INVALID_REQUEST),
        };
        if id.as_ref().is_some_and(|value| !valid_id(value))
            || (owner_kind == OwnerKind::Tenant && id.is_none())
            || product.as_deref().is_some_and(|value| value != "WORK")
        {
            return Err(ApiError::INVALID_REQUEST);
        }
        Ok(Self {
            product: product.unwrap_or_else(|| "WORK".into()),
            owner_kind,
            owner_id: id,
        })
    }
}

pub(crate) fn require_internal_channel(request: &Request, env: &Env) -> ApiResult<()> {
    let secret = env
        .secret("MOLIS_INTERNAL_SECRET")
        .ok()
        .map(|value| value.to_string())
        .filter(|value| valid_secret(value))
        .ok_or(ApiError::BILLING_UNAVAILABLE)?;
    let candidate = request
        .headers()
        .get(INTERNAL_HEADER)
        .ok()
        .flatten()
        .filter(|value| valid_secret(value))
        .ok_or(ApiError::NOT_FOUND)?;
    if !bool::from(secret.as_bytes().ct_eq(candidate.as_bytes())) {
        return Err(ApiError::NOT_FOUND);
    }
    Ok(())
}

pub(crate) fn user_session_scope(
    request: &Request,
    env: &Env,
    product_supported: bool,
) -> ApiResult<SessionScope> {
    if product_supported
        && !request
            .headers()
            .has(INTERNAL_HEADER)
            .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
    {
        return Ok(SessionScope::Product);
    }
    require_internal_channel(request, env)?;
    Ok(SessionScope::Console)
}

fn valid_secret(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) async fn authorize_user(
    request: &Request,
    env: &Env,
    subject: UserContext,
    access: UserAccess,
    scope: SessionScope,
    request_id: &str,
    now: i64,
) -> ApiResult<VerifiedUser> {
    let mut owner = json!({ "kind": subject.owner_kind });
    if let Some(id) = &subject.owner_id {
        owner["id"] = json!(id);
    }
    let allow_disabled_tenant = subject.owner_kind == OwnerKind::Tenant
        && matches!(access, UserAccess::Policy(code) if policy::allows_disabled(code));
    let mut body =
        json!({ "product": subject.product, "scopeId": policy::SUBSCRIPTION, "owner": owner });
    if allow_disabled_tenant {
        body["allowDisabledTenant"] = json!(true);
    }
    if matches!(scope, SessionScope::Product) {
        body["sessionScope"] = json!("ANY");
    }
    let data = call_auth(env, VERIFY_SUBJECT, &bearer(request)?, body, request_id).await?;
    let mut verified: VerifiedUser =
        serde_json::from_value(data).map_err(|_| ApiError::AUTH_UNAVAILABLE)?;
    if !valid_id(&verified.user_id)
        || !valid_id(&verified.owner.id)
        || verified.product != subject.product
        || verified.owner.kind != subject.owner_kind
        || subject.owner_id.is_some_and(|id| id != verified.owner.id)
        || (verified.owner.kind == OwnerKind::User
            && (verified.role != Role::Personal || verified.owner.id != verified.user_id))
        || (verified.owner.kind == OwnerKind::User && verified.tenant_status.is_some())
        || (verified.owner.kind == OwnerKind::Tenant && verified.role == Role::Personal)
        || (allow_disabled_tenant && verified.tenant_status.is_none())
    {
        return Err(ApiError::AUTH_UNAVAILABLE);
    }
    if verified.tenant_disabled()
        && (!allow_disabled_tenant || !verified.role.can_read_disabled_tenant())
    {
        return Err(ApiError::TENANT_DISABLED);
    }
    if let UserAccess::Policy(capability) = access {
        match policy::effective_grant(
            env,
            request_id,
            verified.role_policy_version,
            verified.role,
            capability,
            now,
        )
        .await
        {
            Grant::None => return Err(ApiError::FORBIDDEN),
            Grant::SelfOnly => verified.self_only = verified.owner.kind == OwnerKind::Tenant,
            Grant::All => {}
        }
        if capability == Capability::SubscriptionRead {
            verified.can_read_orders =
                policy::cached_grant(verified.role, Capability::OrderRead) == Grant::All;
        }
    }
    Ok(verified)
}

pub(crate) async fn authorize_platform_audit(
    request: &Request,
    env: &Env,
    request_id: &str,
) -> ApiResult<()> {
    let data = call_auth(
        env,
        AUTHORIZE_AUDIT,
        &bearer(request)?,
        json!({}),
        request_id,
    )
    .await
    .map_err(|failure| match failure {
        // A missing private authorization route is an unavailable dependency.
        failure if failure == ApiError::NOT_FOUND => ApiError::AUTH_UNAVAILABLE,
        failure => failure,
    })?;
    if !data["userId"].as_str().is_some_and(valid_id) || data["permission"] != "AUDIT_READ" {
        return Err(ApiError::AUTH_UNAVAILABLE);
    }
    Ok(())
}

/// New team usage requires current membership. The private caller supplies the actor.
pub(crate) async fn authorize_platform_admin(
    request: &Request,
    env: &Env,
    request_id: &str,
) -> ApiResult<String> {
    let data = call_auth(
        env,
        AUTHORIZE_ADMIN,
        &bearer(request)?,
        json!({}),
        request_id,
    )
    .await
    .map_err(|failure| match failure {
        // A missing private authorization route is an unavailable dependency.
        failure if failure == ApiError::NOT_FOUND => ApiError::AUTH_UNAVAILABLE,
        failure => failure,
    })?;
    let Some(user_id) = data["userId"].as_str().filter(|id| valid_id(id)) else {
        return Err(ApiError::AUTH_UNAVAILABLE);
    };
    if data["permission"] != ADMIN_PERMISSION {
        return Err(ApiError::AUTH_UNAVAILABLE);
    }
    Ok(user_id.to_owned())
}

pub(crate) async fn require_active_tenant_member(
    env: &Env,
    tenant_id: &str,
    actor: &str,
    request_id: &str,
) -> ApiResult<String> {
    let mut members = active_tenant_members(env, tenant_id, &[actor], request_id).await?;
    members.remove(actor).ok_or(ApiError::NOT_FOUND)
}

/// Verifies only the submitted IDs and rejects an assertion for a disabled tenant.
pub(crate) async fn active_tenant_members(
    env: &Env,
    tenant_id: &str,
    user_ids: &[&str],
    request_id: &str,
) -> ApiResult<HashMap<String, String>> {
    let data = call_auth(
        env,
        VERIFY_MEMBERS,
        "",
        json!({ "tenantId": tenant_id, "userIds": user_ids }),
        request_id,
    )
    .await?;
    const INVALID: ApiError = ApiError::AUTH_UNAVAILABLE;
    let roster = data.as_object().ok_or(INVALID)?;
    if roster.keys().any(|key| {
        !matches!(
            key.as_str(),
            "tenantId" | "tenantStatus" | "activeMembers" | "nextCursor"
        )
    }) || data["tenantId"].as_str() != Some(tenant_id)
        || !data["nextCursor"].is_null()
    {
        return Err(INVALID);
    }
    let status = data["tenantStatus"].as_str().ok_or(INVALID)?;
    if !matches!(status, "ACTIVE" | "DISABLED") {
        return Err(INVALID);
    }
    let rows = data["activeMembers"].as_array().ok_or(INVALID)?;
    let mut members = HashMap::new();
    let mut generations = HashSet::new();
    for item in rows {
        // Serde also accepts positional arrays for structs. Only named fields prove a roster row.
        let row = item.as_object().ok_or(INVALID)?;
        let user_id = item["userId"].as_str().ok_or(INVALID)?;
        let membership_id = item["membershipId"].as_str().ok_or(INVALID)?;
        if row.len() != 3
            || !matches!(item["role"].as_str(), Some("OWNER" | "ADMIN" | "MEMBER"))
            || !user_ids.contains(&user_id)
            || !valid_id(membership_id)
            || !generations.insert(membership_id)
            || members
                .insert(user_id.to_owned(), membership_id.to_owned())
                .is_some()
        {
            return Err(INVALID);
        }
    }
    if status == "DISABLED" {
        return Err(ApiError::TENANT_DISABLED);
    }
    Ok(members)
}

fn bearer(request: &Request) -> ApiResult<String> {
    request
        .headers()
        .get("Authorization")
        .ok()
        .flatten()
        .filter(|value| {
            value.strip_prefix("Bearer ").is_some_and(|token| {
                !token.is_empty() && !token.bytes().any(|byte| byte.is_ascii_whitespace())
            })
        })
        .ok_or(ApiError::UNAUTHENTICATED)
}

pub(crate) async fn call_auth(
    env: &Env,
    path: &str,
    authorization: &str,
    body: Value,
    request_id: &str,
) -> ApiResult<Value> {
    call_auth_request(env, path, authorization, body, request_id, "").await
}

pub(crate) async fn fetch_role_policy(
    env: &Env,
    request_id: &str,
    version: u64,
) -> ApiResult<Value> {
    let etag = format!("\"v{version}\"");
    call_auth_request(env, policy::POLICY_PATH, "", Value::Null, request_id, &etag).await
}

async fn call_auth_request(
    env: &Env,
    path: &str,
    authorization: &str,
    body: Value,
    request_id: &str,
    etag: &str,
) -> ApiResult<Value> {
    let started = storage::now();
    let result = fetch_auth(
        env,
        path,
        authorization,
        &body.to_string(),
        request_id,
        etag,
    )
    .await;
    let (status, error) = match &result {
        Ok((status, result)) => (*status, result.as_ref().err()),
        Err(error) => (error.status, Some(error)),
    };
    logging::event(
        "billing.upstream.request",
        logging::environment(env),
        request_id,
        [
            ("upstream", json!("molis-auth")),
            (
                "action",
                json!(match path {
                    VERIFY_SUBJECT => "authorize_user",
                    VERIFY_MEMBERS => "verify_members",
                    policy::POLICY_PATH => "load_role_policy",
                    AUTHORIZE_ADMIN => "authorize_platform_admin",
                    _ => "authorize_platform_audit",
                }),
            ),
            ("status", json!(status)),
            (
                "outcome",
                json!(if error.is_some() { "failed" } else { "success" }),
            ),
            (
                "error_code",
                json!(error.map_or("none", |error| error.code)),
            ),
            ("duration_ms", json!((storage::now() - started).max(0))),
        ],
        status >= 500,
    );
    result?.1
}

fn valid_auth_success(path: &str, result: &Value) -> bool {
    if !result["data"].is_object() || !result["error"].is_null() {
        return false;
    }
    // A partial roster can turn an omitted member into a permanent seat revocation.
    path != VERIFY_MEMBERS
        || result.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| match key.as_str() {
                "data" | "error" => true,
                "nextCursor" => value.is_null(),
                _ => false,
            })
        })
}

async fn fetch_auth(
    env: &Env,
    path: &str,
    authorization: &str,
    body: &str,
    request_id: &str,
    etag: &str,
) -> ApiResult<(u16, ApiResult<Value>)> {
    let raw = auth_fetch(env.as_ref(), path, authorization, body, request_id, etag)
        .await
        .map_err(|_| ApiError::AUTH_UNAVAILABLE)?;
    let mut response: AuthResponse =
        serde_json::from_str(&raw).map_err(|_| ApiError::AUTH_UNAVAILABLE)?;
    let result = match (response.status, response.result["error"]["code"].as_str()) {
        (304, None) if path == policy::POLICY_PATH && response.etag.as_deref() == Some(etag) => {
            Ok(Value::Null)
        }
        (200, None) if valid_auth_success(path, &response.result) => {
            Ok(response.result["data"].take())
        }
        (401, Some("UNAUTHENTICATED")) => Err(ApiError::UNAUTHENTICATED),
        (401, Some("SESSION_EXPIRED" | "SESSION_REVOKED")) => Err(ApiError::SESSION_EXPIRED),
        (403, Some("TENANT_DISABLED")) => Err(ApiError::TENANT_DISABLED),
        (403, Some("FORBIDDEN")) => Err(ApiError::FORBIDDEN),
        (404, Some("NOT_FOUND")) => Err(ApiError::NOT_FOUND),
        _ => Err(ApiError::AUTH_UNAVAILABLE),
    };
    Ok((response.status, result))
}

#[derive(Deserialize)]
struct AuthResponse {
    status: u16,
    etag: Option<String>,
    result: Value,
}
