//! Provider monthly statement maintenance for platform administrators.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::{D1Database, Request};

use crate::app::RequestContext;
use crate::core::{
    http::{ApiError, ApiReply, ApiResult, generated_id as new_id, read_json, valid_id},
    idempotency::{self, Audit, RECEIPT_TTL_MS, ReceiptKey, Success},
    identity::{Owner, OwnerKind},
    storage::{CommitFailure, decimal, integer, prepare},
    units::Amount,
};
use crate::maintenance::month_bounds;

const OPERATION: &str = "billing.admin.statements.save";
const CALLING_SERVICE: &str = "billing-admin";
const MAX_STATEMENTS: usize = 100;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatementInput {
    provider: String,
    actual_cost_minor: Amount,
    currency: String,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveRequest {
    statements: Vec<StatementInput>,
}

fn valid_currency(value: &str) -> bool {
    (1..=8).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

fn valid_note(value: &str) -> bool {
    value.len() <= 200
        && !value
            .chars()
            .any(|character| character.is_control() || character == '\u{fffd}')
}

pub(super) async fn update(
    month: &str,
    request: &mut Request,
    db: &D1Database,
    actor: &str,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    if month_bounds(month).is_none() {
        return Err(ApiError::INVALID_REQUEST);
    }
    let body: SaveRequest = read_json(request).await?.ok_or(ApiError::INVALID_REQUEST)?;
    let key = idempotency::header(request)?;
    if body.statements.is_empty() || body.statements.len() > MAX_STATEMENTS {
        return Err(ApiError::INVALID_REQUEST);
    }
    let mut providers = BTreeSet::new();
    for input in &body.statements {
        if !valid_id(&input.provider)
            || !valid_currency(&input.currency)
            || input.note.as_deref().is_some_and(|note| !valid_note(note))
            || !providers.insert(input.provider.as_str())
        {
            return Err(ApiError::INVALID_REQUEST);
        }
    }
    let now = ctx.now;
    let admin_owner = Owner {
        kind: OwnerKind::User,
        id: actor.to_owned(),
    };
    let receipt_key = ReceiptKey {
        calling_service: CALLING_SERVICE,
        actor_user_id: actor,
        operation: OPERATION,
        product: "WORK",
        owner: &admin_owner,
        key: &key,
    };
    let parameters =
        serde_json::to_value(&body.statements).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let hash = receipt_key.request_hash(month, &parameters);
    let saved: Vec<Value> = body
        .statements
        .iter()
        .map(|input| {
            json!({
                "provider": input.provider,
                "actualCostMinor": input.actual_cost_minor,
                "currency": input.currency,
                "note": input.note,
                "updatedBy": actor,
                "updatedAt": now,
            })
        })
        .collect();
    let response = json!({
        "data": {
            "month": month,
            "savedAt": now,
            "statements": saved,
        }
    });
    for attempt in 0..3 {
        if let Some(receipt) = receipt_key.lookup(db, now, &hash).await? {
            return ApiReply::stored(receipt.response_status, &receipt.response_json);
        }
        let audit_id = new_id();
        let details = json!({
            "month": month,
            "statements": &body.statements,
            "updatedBy": actor,
        });
        let audit = Audit {
            id: &audit_id,
            calling_service: CALLING_SERVICE,
            actor_user_id: Some(actor),
            operation: OPERATION,
            target_id: month,
            product: "WORK",
            owner: &admin_owner,
            request_id: ctx.request_id,
            details: &details,
            created_at: now,
        };
        let mut batch = vec![audit.prepare(db)?];
        for input in &body.statements {
            batch.push(prepare(
                db,
                "INSERT INTO billing_provider_statement
                 (month, provider, currency, actual_cost_minor, note, updated_by, updated_at)
                 VALUES (?, ?, ?, CAST(? AS INTEGER), ?, ?, ?)
                 ON CONFLICT(month, provider) DO UPDATE SET
                   currency=excluded.currency,
                   actual_cost_minor=excluded.actual_cost_minor,
                   note=excluded.note,
                   updated_by=excluded.updated_by,
                   updated_at=excluded.updated_at",
                &[
                    month.into(),
                    input.provider.as_str().into(),
                    input.currency.as_str().into(),
                    decimal(input.actual_cost_minor),
                    input
                        .note
                        .as_deref()
                        .map_or(JsValue::NULL, JsValue::from_str),
                    actor.into(),
                    integer(now)?,
                ],
            )?);
        }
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
            Err(CommitFailure::GuardRejected) => {
                return Err(ApiError::IDEMPOTENCY_CONFLICT);
            }
            Err(CommitFailure::Database) => {
                if let Some(receipt) = receipt_key.lookup(db, now, &hash).await? {
                    return ApiReply::stored(receipt.response_status, &receipt.response_json);
                }
                if attempt == 2 {
                    return Err(ApiError::BILLING_UNAVAILABLE);
                }
            }
        }
    }
    Err(ApiError::BILLING_UNAVAILABLE)
}
