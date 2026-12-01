use std::cell::RefCell;

use serde::Deserialize;
use serde_json::{Value, json};
use worker::Env;

use super::contract::{Grant, Grants, Role, SUBSCRIPTION, definition, grant};
use crate::core::{identity::call_auth, logging, storage};

pub(crate) const POLICY_PATH: &str = "/internal/v1/role-policies/subscription-management";
const RETRY_DELAY_MS: i64 = 15_000;
const MAX_VERSION: u64 = 9_007_199_254_740_991;

struct Cache {
    version: u64,
    grants: Grants,
    retry: Option<(u64, i64)>,
}

impl Cache {
    fn defaults() -> Self {
        Self {
            version: 0,
            grants: definition(SUBSCRIPTION)
                .map_or_else(Grants::new, |scope| scope.default_grants()),
            retry: None,
        }
    }
}

thread_local! {
    static CACHE: RefCell<Cache> = RefCell::new(Cache::defaults());
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Published {
    scope_id: String,
    policy_version: u64,
    grants: Grants,
}

impl Published {
    fn verified(data: Value, expected: u64) -> Option<Self> {
        let published: Self = serde_json::from_value(data).ok()?;
        let scope = definition(SUBSCRIPTION)?;
        (published.scope_id == scope.scope_id
            && (expected..=MAX_VERSION).contains(&published.policy_version)
            && scope.valid(&published.grants))
        .then_some(published)
    }
}

pub(crate) fn allows_disabled(capability: &str) -> bool {
    definition(SUBSCRIPTION)
        .and_then(|scope| scope.capability(capability))
        .is_some_and(|item| item.allow_disabled)
}

pub(crate) async fn effective_grant(
    env: &Env,
    request_id: &str,
    announced: Option<u64>,
    role: Role,
    capability: &str,
) -> Grant {
    if let Some(version) = announced.filter(|&version| version <= MAX_VERSION)
        && CACHE.with_borrow(|cache| {
            version > cache.version
                && cache
                    .retry
                    .is_none_or(|(failed, retry_at)| version > failed || storage::now() >= retry_at)
        })
    {
        refresh(env, request_id, version).await;
    }
    cached_grant(role, capability)
}

pub(crate) fn cached_grant(role: Role, capability: &str) -> Grant {
    CACHE.with_borrow(|cache| grant(&cache.grants, role, capability))
}

async fn refresh(env: &Env, request_id: &str, version: u64) {
    let response = call_auth(env, POLICY_PATH, "", Value::Null, request_id).await;
    let published = response
        .ok()
        .and_then(|data| Published::verified(data, version));
    CACHE.with_borrow_mut(|cache| {
        if let Some(policy) = published {
            // Concurrent responses must never replace a newer snapshot.
            if policy.policy_version > cache.version {
                cache.version = policy.policy_version;
                cache.grants = policy.grants;
                if cache
                    .retry
                    .is_some_and(|(failed, _)| failed <= cache.version)
                {
                    cache.retry = None;
                }
            }
        } else if version > cache.version {
            if cache.retry.is_none_or(|(failed, _)| failed <= version) {
                cache.retry = Some((version, storage::now() + RETRY_DELAY_MS));
            }
            logging::event(
                "billing.role_policy.refresh_failed",
                logging::environment(env),
                request_id,
                [
                    ("policy_version", json!(version)),
                    ("cached_policy_version", json!(cache.version)),
                ],
                true,
            );
        }
    });
}
