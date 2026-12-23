//! Order reads and refunds for platform administrators.

use std::collections::BTreeMap;

use serde::Deserialize;
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement, Request};

use crate::app::RequestContext;
use crate::core::{
    calendar::Interval,
    http::{ApiError, ApiReply, ApiResult, valid_id},
    idempotency,
    identity::OwnerKind,
    logging::RequestEvents,
    pagination::Page,
    storage::{self, integer, prepare},
    units::Amount,
};
use crate::orders::{Orders, period_revenue};

use super::query::{AdminQuery, optional_month, require_empty_object, valid_search};

const SELECT_ORDERS: &str = "SELECT o.id, o.product, o.owner_kind, o.owner_id, o.actor_user_id,
       o.plan_id, o.plan_version, o.interval, o.currency, o.status,
       CAST(o.amount_minor AS TEXT) AS amount_minor,
       CAST(o.monthly_credits AS TEXT) AS monthly_credits,
       CAST(o.ai_revenue_minor AS TEXT) AS ai_revenue_minor,
       o.billing_time_zone, o.created_at, o.payment_expires_at, o.paid_at, o.refunded_at,
       o.payment_provider, o.provider_payment_id,
       p.subscription_id, p.starts_at, p.ends_at, p.revoked_at
FROM billing_order o
LEFT JOIN billing_order_service_period p ON p.order_id=o.id";

#[derive(Deserialize)]
struct OrderRow {
    id: String,
    product: String,
    owner_kind: OwnerKind,
    owner_id: String,
    actor_user_id: String,
    plan_id: String,
    plan_version: i64,
    interval: Interval,
    currency: String,
    status: String,
    amount_minor: Amount,
    monthly_credits: Amount,
    ai_revenue_minor: Amount,
    billing_time_zone: String,
    created_at: i64,
    payment_expires_at: i64,
    paid_at: Option<i64>,
    refunded_at: Option<i64>,
    payment_provider: Option<String>,
    provider_payment_id: Option<String>,
    subscription_id: Option<String>,
    starts_at: Option<i64>,
    ends_at: Option<i64>,
    revoked_at: Option<i64>,
}

#[derive(Default)]
struct CostSummary {
    cost_micro_cny: i128,
    call_count: i128,
    updated_at: Option<i64>,
}

#[derive(Deserialize)]
struct CostRow {
    order_id: String,
    cost_micro_cny: Amount,
    call_count: Amount,
    updated_at: i64,
}

#[derive(Deserialize)]
struct FeeRow {
    order_id: String,
    fee_minor: Amount,
}

impl OrderRow {
    fn status_at(&self, now: i64) -> String {
        if self.status == "PENDING_PAYMENT" && now >= self.payment_expires_at {
            "EXPIRED".to_owned()
        } else {
            self.status.clone()
        }
    }

    fn refundable(&self, now: i64) -> bool {
        self.status == "PAID"
            && self.revoked_at.is_none()
            && self.starts_at.is_some_and(|start| now < start)
    }

    fn service_period(&self) -> Value {
        self.starts_at
            .zip(self.ends_at)
            .map_or(Value::Null, |(starts_at, ends_at)| {
                json!({
                    "orderId": self.id,
                    "startsAt": starts_at,
                    "endsAt": ends_at,
                    "revokedAt": self.revoked_at,
                })
            })
    }

    fn base_json(&self, now: i64) -> Value {
        json!({
            "id": self.id,
            "product": self.product,
            "ownerKind": self.owner_kind,
            "ownerId": self.owner_id,
            "actorUserId": self.actor_user_id,
            "planId": self.plan_id,
            "planVersion": self.plan_version,
            "interval": self.interval,
            "currency": self.currency,
            "amountMinor": self.amount_minor,
            "monthlyCredits": self.monthly_credits,
            "aiRevenueMinor": self.ai_revenue_minor,
            "billingTimeZone": self.billing_time_zone,
            "status": self.status_at(now),
            "createdAt": self.created_at,
            "paymentExpiresAt": self.payment_expires_at,
            "paidAt": self.paid_at,
            "refundedAt": self.refunded_at,
            "paymentProvider": self.payment_provider,
            "providerPaymentId": self.provider_payment_id,
            "servicePeriod": self.service_period(),
            "refundable": self.refundable(now),
            "subscriptionId": self.subscription_id,
        })
    }
}

fn cost_summary_query(db: &D1Database, order_ids: &[String]) -> ApiResult<D1PreparedStatement> {
    let ids: Vec<&str> = order_ids.iter().map(String::as_str).collect();
    let encoded = serde_json::to_string(&ids).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    prepare(
        db,
        "SELECT order_id, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
                CAST(call_count AS TEXT) AS call_count, updated_at
         FROM billing_period_cost_rollup
         WHERE order_id IN (SELECT value FROM json_each(?))",
        &[JsValue::from_str(&encoded)],
    )
}

fn fee_summary_query(db: &D1Database, order_ids: &[String]) -> ApiResult<D1PreparedStatement> {
    let ids: Vec<&str> = order_ids.iter().map(String::as_str).collect();
    let encoded = serde_json::to_string(&ids).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    prepare(
        db,
        "SELECT order_id, CAST(SUM(fee_minor) AS TEXT) AS fee_minor
         FROM billing_payment_event
         WHERE event_kind='PAYMENT' AND order_id IN (SELECT value FROM json_each(?))
         GROUP BY order_id",
        &[JsValue::from_str(&encoded)],
    )
}

fn add_checked(first: i128, second: i128) -> ApiResult<i128> {
    first
        .checked_add(second)
        .ok_or(ApiError::BILLING_UNAVAILABLE)
}

fn list_query(
    db: &D1Database,
    query: &AdminQuery,
    page: &Page,
    now: i64,
) -> ApiResult<D1PreparedStatement> {
    let mut clauses: Vec<&str> = Vec::new();
    let mut values: Vec<JsValue> = Vec::new();
    if let Some((start, end)) = optional_month(query)? {
        clauses.push(
            "((o.created_at>=? AND o.created_at<?)
              OR (o.paid_at IS NOT NULL AND o.paid_at>=? AND o.paid_at<?)
              OR (o.refunded_at IS NOT NULL AND o.refunded_at>=? AND o.refunded_at<?)
              OR EXISTS (SELECT 1 FROM billing_order_service_period sp
                   WHERE sp.order_id=o.id AND sp.starts_at<? AND sp.ends_at>?))",
        );
        values.extend([
            integer(start)?,
            integer(end)?,
            integer(start)?,
            integer(end)?,
            integer(start)?,
            integer(end)?,
            integer(end)?,
            integer(start)?,
        ]);
    }
    if let Some(status) = query.get("status") {
        match status {
            "PENDING_PAYMENT" => {
                clauses.push("o.status='PENDING_PAYMENT' AND o.payment_expires_at>?");
                values.push(integer(now)?);
            }
            "EXPIRED" => {
                clauses.push(
                    "(o.status='EXPIRED' OR (o.status='PENDING_PAYMENT' AND o.payment_expires_at<=?))",
                );
                values.push(integer(now)?);
            }
            "PAID" | "REFUNDED" => {
                clauses.push("o.status=?");
                values.push(status.into());
            }
            _ => return Err(ApiError::INVALID_REQUEST),
        }
    }
    if let Some(kind) = query.get("ownerKind") {
        if !matches!(kind, "USER" | "TENANT") {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("o.owner_kind=?");
        values.push(kind.into());
    }
    if let Some(owner_id) = query.get("ownerId") {
        if !valid_id(owner_id) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push("o.owner_id=?");
        values.push(owner_id.into());
    }
    if let Some(q) = query.get("q") {
        if !valid_search(q) {
            return Err(ApiError::INVALID_REQUEST);
        }
        clauses.push(
            "(instr(lower(o.id),lower(?))>0
              OR instr(lower(o.owner_id),lower(?))>0
              OR instr(lower(o.actor_user_id),lower(?))>0
              OR instr(lower(o.plan_id),lower(?))>0
              OR instr(lower(COALESCE(o.provider_payment_id,'')),lower(?))>0)",
        );
        for _ in 0..5 {
            values.push(JsValue::from_str(q));
        }
    }
    if let Some(cursor) = &page.cursor {
        clauses.push("(o.created_at, o.id) < (?, ?)");
        values.extend([integer(cursor.created_at)?, cursor.id.as_str().into()]);
    }
    let filters = clauses
        .iter()
        .map(|clause| format!(" AND {clause}"))
        .collect::<String>();
    values.push((page.limit + 1).into());
    prepare(
        db,
        &format!(
            "{SELECT_ORDERS} WHERE 1=1{filters} ORDER BY o.created_at DESC, o.id DESC LIMIT ?"
        ),
        &values,
    )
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
            "month",
            "status",
            "q",
            "ownerKind",
            "ownerId",
        ],
    )?;
    let page = query.page()?;
    let result = list_query(db, &query, &page, ctx.now)?
        .all()
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let mut rows: Vec<OrderRow> = storage::rows(&result)?;
    let next_cursor = page.paginate_rows(&mut rows, |row| (row.created_at, &row.id));
    let order_ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let (costs, fees): (BTreeMap<String, CostSummary>, BTreeMap<String, Amount>) = if order_ids
        .is_empty()
    {
        (BTreeMap::new(), BTreeMap::new())
    } else {
        let [cost_result, fee_result] = storage::batch_read(
            db,
            [
                cost_summary_query(db, &order_ids)?,
                fee_summary_query(db, &order_ids)?,
            ],
        )
        .await?;
        let mut costs: BTreeMap<String, CostSummary> = BTreeMap::new();
        for row in storage::rows::<CostRow>(&cost_result)? {
            let entry = costs.entry(row.order_id).or_default();
            entry.cost_micro_cny = add_checked(entry.cost_micro_cny, row.cost_micro_cny.wide())?;
            entry.call_count = add_checked(entry.call_count, row.call_count.wide())?;
            entry.updated_at = Some(
                entry
                    .updated_at
                    .map_or(row.updated_at, |value| value.max(row.updated_at)),
            );
        }
        let mut fees = BTreeMap::new();
        for row in storage::rows::<FeeRow>(&fee_result)? {
            fees.insert(row.order_id, row.fee_minor);
        }
        (costs, fees)
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        let mut data = row.base_json(ctx.now);
        let summary = costs.get(&row.id);
        let cost_micro = summary.map_or(0, |item| item.cost_micro_cny);
        let call_count = summary.map_or(Ok(0), |item| {
            i64::try_from(item.call_count).map_err(|_| ApiError::BILLING_UNAVAILABLE)
        })?;
        let Value::Object(map) = &mut data else {
            return Err(ApiError::BILLING_UNAVAILABLE);
        };
        map.insert(
            "paymentFeeMinor".into(),
            json!(fees.get(&row.id).map_or(Amount::ZERO, |fee| *fee)),
        );
        map.insert(
            "costRollup".into(),
            json!({
                "costMicroCny": cost_micro.to_string(),
                "callCount": call_count,
                "updatedAt": summary.and_then(|item| item.updated_at),
            }),
        );
        items.push(data);
    }
    Ok(ApiReply::ok(
        json!({ "items": items, "nextCursor": next_cursor }),
    ))
}

#[derive(Deserialize)]
struct SubscriptionRow {
    id: String,
    product: String,
    owner_kind: OwnerKind,
    owner_id: String,
    plan_id: String,
    billing_time_zone: String,
    anchor_at: i64,
    version: i64,
}

#[derive(Deserialize)]
struct CreditPeriodRow {
    id: String,
    order_id: String,
    month_index: i64,
    starts_at: i64,
    expires_at: i64,
    status: String,
    granted: Amount,
    available: Amount,
    reserved: Amount,
    consumed: Amount,
    expired: Amount,
}

#[derive(Deserialize)]
struct PaymentEventRow {
    provider: String,
    external_event_id: String,
    event_kind: String,
    provider_payment_id: String,
    amount_minor: Amount,
    fee_minor: Amount,
    currency: String,
    occurred_at: i64,
    received_at: i64,
}

#[derive(Deserialize)]
struct PeriodCostRow {
    credit_period_id: String,
    cost_micro_cny: Amount,
    call_count: Amount,
    updated_at: i64,
}

#[derive(Deserialize)]
struct AdjustmentRow {
    id: String,
    attempt_id: String,
    reason: String,
    month: String,
    diff_units: Amount,
    diff_bps: Amount,
    disposition: String,
    refund_ledger_id: Option<String>,
    created_at: i64,
}

fn subscription_json(row: &SubscriptionRow) -> Value {
    json!({
        "id": row.id,
        "product": row.product,
        "ownerKind": row.owner_kind,
        "ownerId": row.owner_id,
        "planId": row.plan_id,
        "billingTimeZone": row.billing_time_zone,
        "anchorAt": row.anchor_at,
        "version": row.version,
    })
}

fn credit_period_json(row: &CreditPeriodRow) -> Value {
    json!({
        "id": row.id,
        "orderId": row.order_id,
        "monthIndex": row.month_index,
        "startsAt": row.starts_at,
        "expiresAt": row.expires_at,
        "status": row.status,
        "granted": row.granted,
        "available": row.available,
        "reserved": row.reserved,
        "consumed": row.consumed,
        "expired": row.expired,
    })
}

fn payment_event_json(row: &PaymentEventRow) -> Value {
    json!({
        "provider": row.provider,
        "externalEventId": row.external_event_id,
        "eventKind": row.event_kind,
        "providerPaymentId": row.provider_payment_id,
        "amountMinor": row.amount_minor,
        "feeMinor": row.fee_minor,
        "currency": row.currency,
        "occurredAt": row.occurred_at,
        "receivedAt": row.received_at,
    })
}

fn period_cost_json(row: &PeriodCostRow) -> Value {
    json!({
        "creditPeriodId": row.credit_period_id,
        "costMicroCny": row.cost_micro_cny,
        "callCount": row.call_count,
        "updatedAt": row.updated_at,
    })
}

fn adjustment_json(row: &AdjustmentRow) -> Value {
    json!({
        "id": row.id,
        "attemptId": row.attempt_id,
        "reason": row.reason,
        "month": row.month,
        "diffUnits": row.diff_units,
        "diffBps": row.diff_bps,
        "disposition": row.disposition,
        "refundLedgerId": row.refund_ledger_id,
        "createdAt": row.created_at,
    })
}

pub(super) async fn detail(
    id: &str,
    request: &Request,
    db: &D1Database,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    AdminQuery::parse(request, &[])?;
    if !valid_id(id) {
        return Err(ApiError::INVALID_REQUEST);
    }
    let row: Option<OrderRow> =
        prepare(db, &format!("{SELECT_ORDERS} WHERE o.id=?"), &[id.into()])?
            .first(None)
            .await
            .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let row = row.ok_or(ApiError::NOT_FOUND)?;
    let subscription_statement = match &row.subscription_id {
        Some(subscription_id) => prepare(
            db,
            "SELECT id, product, owner_kind, owner_id, plan_id, billing_time_zone, anchor_at, version
             FROM billing_subscription WHERE id=?",
            &[subscription_id.as_str().into()],
        )?,
        None => db.prepare("SELECT NULL WHERE 0"),
    };
    let [
        subscription_result,
        periods_result,
        events_result,
        costs_result,
        adjustments_result,
    ] = storage::batch_read(
        db,
        [
            subscription_statement,
            prepare(
                db,
                "SELECT id, order_id, month_index, starts_at, expires_at, status,
                            CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
                            CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed,
                            CAST(expired AS TEXT) AS expired
                     FROM billing_credit_period WHERE order_id=? ORDER BY month_index",
                &[row.id.as_str().into()],
            )?,
            prepare(
                db,
                "SELECT provider, external_event_id, event_kind, provider_payment_id,
                            CAST(amount_minor AS TEXT) AS amount_minor,
                            CAST(fee_minor AS TEXT) AS fee_minor, currency, occurred_at, received_at
                     FROM billing_payment_event WHERE order_id=?
                     ORDER BY received_at, external_event_id",
                &[row.id.as_str().into()],
            )?,
            prepare(
                db,
                "SELECT credit_period_id, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
                            CAST(call_count AS TEXT) AS call_count, updated_at
                     FROM billing_period_cost_rollup WHERE order_id=? ORDER BY credit_period_id",
                &[row.id.as_str().into()],
            )?,
            prepare(
                db,
                "SELECT r.id, r.attempt_id, r.reason, r.month,
                            CAST(r.diff_units AS TEXT) AS diff_units,
                            CAST(r.diff_bps AS TEXT) AS diff_bps,
                            r.disposition, r.refund_ledger_id, r.created_at
                     FROM billing_reconciliation_diff r
                     JOIN billing_ai_procurement p
                       ON p.attempt_id=r.attempt_id AND p.product=r.product
                      AND p.owner_kind=r.owner_kind AND p.owner_id=r.owner_id
                     WHERE p.order_id=? ORDER BY r.created_at, r.id",
                &[row.id.as_str().into()],
            )?,
        ],
    )
    .await?;
    let subscription = storage::first_row::<SubscriptionRow>(&subscription_result)?;
    let periods = storage::rows::<CreditPeriodRow>(&periods_result)?;
    let events = storage::rows::<PaymentEventRow>(&events_result)?;
    let cost_rows = storage::rows::<PeriodCostRow>(&costs_result)?;
    let adjustments = storage::rows::<AdjustmentRow>(&adjustments_result)?;
    let revenue_parts = period_revenue(row.amount_minor, row.interval)?;
    let revenue_json: Vec<Amount> = revenue_parts;
    let mut payment_fee: i128 = 0;
    for event in &events {
        if event.event_kind == "PAYMENT" {
            payment_fee = add_checked(payment_fee, event.fee_minor.wide())?;
        }
    }
    let refund_amount: i128 = if row.status == "REFUNDED" && row.refunded_at.is_some() {
        row.amount_minor.wide()
    } else {
        0
    };
    let mut total_cost: i128 = 0;
    let mut total_calls: i128 = 0;
    let mut latest_updated_at: Option<i64> = None;
    for cost in &cost_rows {
        total_cost = add_checked(total_cost, cost.cost_micro_cny.wide())?;
        total_calls = add_checked(total_calls, cost.call_count.wide())?;
        latest_updated_at =
            Some(latest_updated_at.map_or(cost.updated_at, |value| value.max(cost.updated_at)));
    }
    let total_calls = i64::try_from(total_calls).map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let mut data = row.base_json(ctx.now);
    let Value::Object(map) = &mut data else {
        return Err(ApiError::BILLING_UNAVAILABLE);
    };
    map.insert(
        "subscription".into(),
        subscription.as_ref().map_or(Value::Null, subscription_json),
    );
    map.insert(
        "creditPeriods".into(),
        Value::Array(periods.iter().map(credit_period_json).collect()),
    );
    map.insert(
        "paymentEvents".into(),
        Value::Array(events.iter().map(payment_event_json).collect()),
    );
    map.insert(
        "paymentSummary".into(),
        json!({
            "paymentFeeMinor": payment_fee.to_string(),
            "refundAmountMinor": refund_amount.to_string(),
        }),
    );
    map.insert(
        "revenue".into(),
        json!({
            "amountMinor": row.amount_minor,
            "aiRevenueMinor": row.ai_revenue_minor,
            "interval": row.interval,
            "periodRevenueMinor": revenue_json,
        }),
    );
    map.insert(
        "costRollup".into(),
        json!({
            "costMicroCny": total_cost.to_string(),
            "callCount": total_calls,
            "updatedAt": latest_updated_at,
            "periods": cost_rows.iter().map(period_cost_json).collect::<Vec<_>>(),
        }),
    );
    map.insert(
        "adjustments".into(),
        Value::Array(adjustments.iter().map(adjustment_json).collect()),
    );
    Ok(ApiReply::ok(data))
}

pub(super) async fn refund(
    id: &str,
    request: &mut Request,
    db: &D1Database,
    actor: &str,
    ctx: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    if !valid_id(id) {
        return Err(ApiError::INVALID_REQUEST);
    }
    require_empty_object(request).await?;
    let key = idempotency::header(request)?;
    Orders::new(db, ctx)
        .admin_refund(
            id,
            actor,
            &key,
            ctx.env,
            RequestEvents::new(ctx.env, ctx.request_id),
        )
        .await
}
