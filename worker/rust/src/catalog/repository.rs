use serde::{Deserialize, Deserializer, Serialize, de};
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    calendar::Interval,
    http::{ApiError, ApiResult},
    identity::OwnerKind,
    storage::{db_result, prepare, rows},
    units::Amount,
};

// Catalog and subscription reads project the same immutable version columns.
pub(crate) const ENTITLEMENTS: &str = "json_object(
    'syncEnabled', json(CASE v.sync_enabled WHEN 1 THEN 'true' ELSE 'false' END),
    'storageLimitBytes', CAST(v.storage_limit_bytes AS TEXT),
    'historyRetentionDays', CAST(v.history_retention_days AS TEXT), 'seatLimit', CAST(v.seat_limit AS TEXT)
) AS entitlements";

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entitlements {
    sync_enabled: bool,
    storage_limit_bytes: Amount,
    history_retention_days: Amount,
    seat_limit: Option<Amount>,
}

pub(crate) fn decode_entitlements<'de, D>(deserializer: D) -> Result<Entitlements, D::Error>
where
    D: Deserializer<'de>,
{
    let encoded = String::deserialize(deserializer)?;
    serde_json::from_str(&encoded).map_err(de::Error::custom)
}

fn quotes() -> String {
    format!(
        "SELECT p.plan_id, p.current_version AS plan_version, v.tier_rank,
    p.product, p.owner_kind, v.name, v.currency, CAST(v.monthly_price_minor AS TEXT) AS monthly_price_minor,
    CAST(v.yearly_price_minor AS TEXT) AS yearly_price_minor,
    CAST(v.monthly_credits AS TEXT) AS monthly_credits,
    CAST(v.ai_revenue_minor AS TEXT) AS ai_revenue_minor, p.sale_status, {ENTITLEMENTS}
    FROM billing_plan p JOIN billing_plan_version v
      ON v.plan_id = p.plan_id AND v.plan_version = p.current_version
    WHERE p.product = ? AND p.owner_kind = ?"
    )
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(crate) struct Quote {
    pub(crate) plan_id: String,
    pub(crate) plan_version: i64,
    pub(crate) tier_rank: i32,
    pub(crate) product: String,
    pub(crate) owner_kind: OwnerKind,
    pub(crate) name: String,
    pub(crate) currency: String,
    pub(crate) monthly_price_minor: Amount,
    pub(crate) yearly_price_minor: Amount,
    pub(crate) monthly_credits: Amount,
    pub(crate) ai_revenue_minor: Amount,
    #[serde(deserialize_with = "decode_entitlements")]
    entitlements: Entitlements,
    #[serde(skip_serializing)]
    sale_status: String,
}

impl Quote {
    pub(crate) fn amount_minor(&self, interval: Interval) -> Amount {
        match interval {
            Interval::Month => self.monthly_price_minor,
            Interval::Year => self.yearly_price_minor,
        }
    }
}

pub(crate) async fn list_plans(
    db: &D1Database,
    product: &str,
    owner_kind: OwnerKind,
) -> ApiResult<Vec<Quote>> {
    let plans = prepare(
        db,
        &format!(
            "{} AND p.sale_status = 'ON_SALE' ORDER BY p.plan_id",
            quotes()
        ),
        &[product.into(), owner_kind.as_str().into()],
    )?;
    rows(&db_result(plans.all().await)?)
}

pub(crate) async fn find_quote(
    db: &D1Database,
    product: &str,
    owner_kind: OwnerKind,
    plan_id: &str,
) -> ApiResult<Quote> {
    let quote = read_quote(db, product, owner_kind, plan_id)?
        .first(None)
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    require_quote(quote)
}

pub(crate) fn read_quote(
    db: &D1Database,
    product: &str,
    owner_kind: OwnerKind,
    plan_id: &str,
) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        &format!("{} AND p.plan_id = ?", quotes()),
        &[product.into(), owner_kind.as_str().into(), plan_id.into()],
    )
}

pub(crate) fn require_quote(quote: Option<Quote>) -> ApiResult<Quote> {
    let quote = quote.ok_or(ApiError::NOT_FOUND)?;
    match quote.sale_status.as_str() {
        "ON_SALE" => Ok(quote),
        "DISCONTINUED" => Err(ApiError::PLAN_DISCONTINUED),
        _ => Err(ApiError::BILLING_UNAVAILABLE),
    }
}
