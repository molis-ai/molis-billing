use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::{ApiResult, valid_id},
    identity::Owner,
    pricing,
    storage::{decimal, integer, prepare},
    units::Amount,
};

use super::types::{CLOCK_TOLERANCE_MS, INVALID, Usage};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum UsageSource {
    Official,
    PartialOfficial,
    FallbackEstimate,
    Zero,
}

impl UsageSource {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::Official => "OFFICIAL",
            Self::PartialOfficial => "PARTIAL_OFFICIAL",
            Self::FallbackEstimate => "FALLBACK_ESTIMATE",
            Self::Zero => "ZERO",
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum Attribution {
    User,
    PlatformFault,
    HoldOverrun,
    ZeroCost,
}

impl Attribution {
    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::User => "USER",
            Self::PlatformFault => "PLATFORM_FAULT",
            Self::HoldOverrun => "HOLD_OVERRUN",
            Self::ZeroCost => "ZERO_COST",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ProcurementRequest {
    pub(super) attempt_id: String,
    pub(super) task_id: Option<String>,
    pub(super) prompt_id: String,
    pub(super) provider: String,
    pub(super) model: String,
    pub(super) upstream_request_id: Option<String>,
    pub(super) pricing_version: String,
    pub(super) usage_source: UsageSource,
    pub(super) attribution: Attribution,
    pub(super) estimated_input_tokens: Amount,
    pub(super) estimated_output_tokens: Amount,
    pub(super) input_hit_tokens: Amount,
    pub(super) input_miss_tokens: Amount,
    pub(super) output_tokens: Amount,
    pub(super) cost_micro_cny: Amount,
    pub(super) hold_overrun_micro_cny: Amount,
    pub(super) abort_risk_micro_cny: Amount,
    pub(super) fault_reason: Option<String>,
    pub(super) occurred_at: Option<i64>,
}

impl ProcurementRequest {
    pub(super) fn validate_input(&self, usage: &Usage, now: i64) -> ApiResult<()> {
        let occurred_at = self.occurred_at.unwrap_or(usage.occurred_at);
        if !valid_id(&self.attempt_id)
            || !valid_id(&self.prompt_id)
            || !valid_id(&self.provider)
            || self
                .task_id
                .as_deref()
                .is_some_and(|value| !valid_id(value))
            || self
                .fault_reason
                .as_deref()
                .is_some_and(|value| !valid_text(value, 128))
            || self
                .upstream_request_id
                .as_deref()
                .is_some_and(|value| !valid_text(value, 256))
            || self.pricing_version != pricing::VERSION
            || !pricing::MODELS.iter().any(|rate| rate.model == self.model)
            || occurred_at < 0
            || occurred_at > now.saturating_add(CLOCK_TOLERANCE_MS)
        {
            return Err(INVALID);
        }
        Ok(())
    }

    pub(super) fn validate_settlement(&self, requested: Amount, reserved: Amount) -> ApiResult<()> {
        match self.attribution {
            Attribution::PlatformFault => {
                if self.usage_source != UsageSource::Zero || requested != Amount::ZERO {
                    return Err(INVALID);
                }
            }
            Attribution::ZeroCost => {
                if requested != Amount::ZERO {
                    return Err(INVALID);
                }
            }
            Attribution::HoldOverrun => {
                if requested <= reserved
                    || self.hold_overrun_micro_cny == Amount::ZERO
                    || self.usage_source == UsageSource::Zero
                {
                    return Err(INVALID);
                }
            }
            Attribution::User => {
                if requested == Amount::ZERO
                    || requested > reserved
                    || self.hold_overrun_micro_cny != Amount::ZERO
                    || self.usage_source == UsageSource::Zero
                {
                    return Err(INVALID);
                }
            }
        }
        if self.usage_source == UsageSource::Zero
            && !matches!(
                self.attribution,
                Attribution::PlatformFault | Attribution::ZeroCost
            )
        {
            return Err(INVALID);
        }
        if self.attribution != Attribution::HoldOverrun
            && self.hold_overrun_micro_cny != Amount::ZERO
        {
            return Err(INVALID);
        }
        Ok(())
    }

    fn occurred_at(&self, usage: &Usage) -> i64 {
        self.occurred_at.unwrap_or(usage.occurred_at)
    }

    pub(super) fn reconciliation_summary(&self, usage: &Usage) -> Value {
        json!({
            "attemptId": self.attempt_id.as_str(),
            "taskId": self.task_id.as_deref(),
            "promptId": self.prompt_id.as_str(),
            "provider": self.provider.as_str(),
            "model": self.model.as_str(),
            "upstreamRequestId": self.upstream_request_id.as_deref(),
            "pricingVersion": self.pricing_version.as_str(),
            "usageSource": self.usage_source.as_str(),
            "attribution": self.attribution.as_str(),
            "estimatedInputTokens": self.estimated_input_tokens,
            "estimatedOutputTokens": self.estimated_output_tokens,
            "inputHitTokens": self.input_hit_tokens,
            "inputMissTokens": self.input_miss_tokens,
            "outputTokens": self.output_tokens,
            "costMicroCny": self.cost_micro_cny,
            "holdOverrunMicroCny": self.hold_overrun_micro_cny,
            "abortRiskMicroCny": self.abort_risk_micro_cny,
            "faultReason": self.fault_reason.as_deref(),
            "occurredAt": self.occurred_at(usage),
        })
    }
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| (0x20..=0x7e).contains(&byte) || byte >= 0x80)
}

pub(super) struct Record<'a> {
    pub(super) input: &'a ProcurementRequest,
    pub(super) hold_id: &'a str,
    pub(super) credit_period_id: &'a str,
    pub(super) order_id: &'a str,
    pub(super) product: &'a str,
    pub(super) owner: &'a Owner,
    pub(super) actor_user_id: &'a str,
    pub(super) reserved: Amount,
    pub(super) billed: Amount,
    pub(super) released: Amount,
    pub(super) occurred_at: i64,
    pub(super) created_at: i64,
}

impl Record<'_> {
    pub(super) fn prepare(&self, db: &D1Database) -> ApiResult<D1PreparedStatement> {
        prepare(
            db,
            "INSERT INTO billing_ai_procurement
             (attempt_id, hold_id, credit_period_id, order_id, product, owner_kind, owner_id,
              actor_user_id, task_id, prompt_id, provider, model, upstream_request_id,
              pricing_version, usage_source, attribution, estimated_input_tokens,
              estimated_output_tokens, input_hit_tokens, input_miss_tokens, output_tokens,
              reserved_units, billed_units, released_units, cost_micro_cny,
              hold_overrun_micro_cny, abort_risk_micro_cny, fault_reason, occurred_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                     CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER),
                     CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER),
                     CAST(? AS INTEGER), CAST(? AS INTEGER), CAST(? AS INTEGER),
                     CAST(? AS INTEGER), CAST(? AS INTEGER), ?, ?, ?)",
            &[
                self.input.attempt_id.as_str().into(),
                self.hold_id.into(),
                self.credit_period_id.into(),
                self.order_id.into(),
                self.product.into(),
                self.owner.kind.as_str().into(),
                self.owner.id.as_str().into(),
                self.actor_user_id.into(),
                optional_text(self.input.task_id.as_deref()),
                self.input.prompt_id.as_str().into(),
                self.input.provider.as_str().into(),
                self.input.model.as_str().into(),
                optional_text(self.input.upstream_request_id.as_deref()),
                self.input.pricing_version.as_str().into(),
                self.input.usage_source.as_str().into(),
                self.input.attribution.as_str().into(),
                decimal(self.input.estimated_input_tokens),
                decimal(self.input.estimated_output_tokens),
                decimal(self.input.input_hit_tokens),
                decimal(self.input.input_miss_tokens),
                decimal(self.input.output_tokens),
                decimal(self.reserved),
                decimal(self.billed),
                decimal(self.released),
                decimal(self.input.cost_micro_cny),
                decimal(self.input.hold_overrun_micro_cny),
                decimal(self.input.abort_risk_micro_cny),
                optional_text(self.input.fault_reason.as_deref()),
                integer(self.occurred_at)?,
                integer(self.created_at)?,
            ],
        )
    }

    pub(super) fn response(&self) -> Value {
        json!({
            "attemptId": self.input.attempt_id.as_str(),
            "holdId": self.hold_id,
            "creditPeriodId": self.credit_period_id,
            "orderId": self.order_id,
            "product": self.product,
            "ownerKind": self.owner.kind.as_str(),
            "ownerId": self.owner.id.as_str(),
            "actorUserId": self.actor_user_id,
            "taskId": self.input.task_id.as_deref(),
            "promptId": self.input.prompt_id.as_str(),
            "provider": self.input.provider.as_str(),
            "model": self.input.model.as_str(),
            "upstreamRequestId": self.input.upstream_request_id.as_deref(),
            "pricingVersion": self.input.pricing_version.as_str(),
            "usageSource": self.input.usage_source.as_str(),
            "attribution": self.input.attribution.as_str(),
            "estimatedInputTokens": self.input.estimated_input_tokens,
            "estimatedOutputTokens": self.input.estimated_output_tokens,
            "inputHitTokens": self.input.input_hit_tokens,
            "inputMissTokens": self.input.input_miss_tokens,
            "outputTokens": self.input.output_tokens,
            "reservedUnits": self.reserved,
            "billedUnits": self.billed,
            "releasedUnits": self.released,
            "costMicroCny": self.input.cost_micro_cny,
            "holdOverrunMicroCny": self.input.hold_overrun_micro_cny,
            "abortRiskMicroCny": self.input.abort_risk_micro_cny,
            "faultReason": self.input.fault_reason.as_deref(),
            "occurredAt": self.occurred_at,
        })
    }
}

fn optional_text(value: Option<&str>) -> JsValue {
    value.map_or(JsValue::NULL, JsValue::from_str)
}
