//! Current AI pricing source exposed to platform administrators.

use serde_json::{Value, json};
use worker::Request;

use crate::core::{
    http::{ApiReply, ApiResult},
    pricing,
};

use super::query::AdminQuery;

pub(super) fn handle(request: &Request) -> ApiResult<ApiReply> {
    AdminQuery::parse(request, &[])?;
    let models: Vec<Value> = pricing::MODELS
        .iter()
        .map(|rate| {
            json!({
                "model": rate.model,
                "inputHitMicroCnyPerMillion": rate.hit.to_string(),
                "inputMissMicroCnyPerMillion": rate.miss.to_string(),
                "outputMicroCnyPerMillion": rate.output.to_string(),
                "maxOutputTokens": rate.max_output_tokens,
            })
        })
        .collect();
    let whole = pricing::MARKUP_BPS / 10_000;
    let fraction = (pricing::MARKUP_BPS % 10_000) / 100;
    Ok(ApiReply::ok(json!({
        "pricingVersion": pricing::VERSION,
        "currency": "CNY",
        "priceUnit": "micro_cny_per_million_tokens",
        "targetMarginBps": pricing::TARGET_MARGIN_BPS,
        "markupBps": pricing::MARKUP_BPS,
        "markupMultiplier": format!("{whole}.{fraction:02}"),
        "unitsPerMicroCny": "1000",
        "models": models,
    })))
}
