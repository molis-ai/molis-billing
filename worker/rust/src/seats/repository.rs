//! D1 queries for assigned seats and subscription capacity.

use serde::{Deserialize, Serialize};
use wasm_bindgen::JsValue;
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    http::ApiResult,
    storage::{guard, integer, prepare},
    units::Amount,
};

const ACTIVE: &str = "FROM billing_team_seat WHERE product=? AND tenant_id=? AND status='ACTIVE'";
const HAS_SEAT: &str = "EXISTS (SELECT 1 FROM billing_team_seat
    WHERE product=? AND tenant_id=? AND user_id=? AND membership_id=? AND status='ACTIVE')";

const CAPACITY: &str = "FROM billing_order_service_period p
    JOIN billing_order o ON o.id=p.order_id AND o.status='PAID'
    JOIN (
        SELECT plan_id, plan_version, seat_limit AS seat_limit_integer,
               CAST(seat_limit AS TEXT) AS seat_limit
        FROM billing_plan_version
    ) v ON (v.plan_id,v.plan_version)=(o.plan_id,o.plan_version)
    WHERE p.product=?1 AND p.owner_kind='TENANT' AND p.owner_id=?2 AND p.revoked_at IS NULL
    ";

#[derive(Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
pub(super) struct Seat {
    pub(super) seat_id: String,
    pub(super) user_id: String,
    #[serde(skip_serializing)]
    pub(super) membership_id: Option<String>,
    pub(super) assigned_by: String,
    pub(super) assigned_at: i64,
    pub(super) version: i64,
}

#[derive(Deserialize)]
pub(super) struct Capacity {
    pub(super) seat_limit: Option<Amount>,
}

pub(super) struct Team<'a> {
    pub(super) product: &'a str,
    pub(super) tenant_id: &'a str,
}

impl Team<'_> {
    pub(super) fn values(&self) -> [JsValue; 2] {
        [self.product.into(), self.tenant_id.into()]
    }

    pub(super) fn list(&self, db: &D1Database) -> ApiResult<D1PreparedStatement> {
        prepare(
            db,
            &format!(
                "SELECT id AS seat_id,user_id,assigned_by,assigned_at,version,membership_id {ACTIVE}
                 ORDER BY assigned_at DESC,id DESC"
            ),
            &self.values(),
        )
    }

    pub(super) fn capacity(&self, db: &D1Database, now: i64) -> ApiResult<D1PreparedStatement> {
        let [product, tenant] = self.values();
        prepare(
            db,
            &format!("SELECT v.seat_limit {CAPACITY} AND p.starts_at<=?3 AND p.ends_at>?3 LIMIT 1"),
            &[product, tenant, integer(now)?],
        )
    }

    pub(super) fn find_active(
        &self,
        db: &D1Database,
        target: &str,
    ) -> ApiResult<D1PreparedStatement> {
        let [product, tenant] = self.values();
        prepare(
            db,
            &format!(
                "SELECT id AS seat_id,user_id,assigned_by,assigned_at,version {ACTIVE} AND user_id=?"
            ),
            &[product, tenant, target.into()],
        )
    }

    pub(super) fn assignment_guard(
        &self,
        db: &D1Database,
        target: &str,
        now: i64,
        clock: &str,
    ) -> ApiResult<D1PreparedStatement> {
        let [product, tenant] = self.values();
        guard(
            db,
            &format!(
                "(WITH clock(now) AS (SELECT MAX(?3,{clock}))
             SELECT v.seat_limit_integer {CAPACITY}
             AND p.starts_at <= (SELECT now FROM clock) AND p.ends_at > (SELECT now FROM clock) LIMIT 1) >
             (SELECT COUNT(*) FROM billing_team_seat
              WHERE product=?1 AND tenant_id=?2 AND status='ACTIVE')
             AND NOT EXISTS (SELECT 1 FROM billing_team_seat
              WHERE product=?1 AND tenant_id=?2 AND user_id=?4 AND status='ACTIVE')"
            ),
            &[product, tenant, integer(now)?, target.into()],
        )
    }

    pub(super) fn insert(&self, db: &D1Database, seat: &Seat) -> ApiResult<D1PreparedStatement> {
        prepare(
            db,
            "INSERT INTO billing_team_seat(id,product,tenant_id,user_id,membership_id,status,assigned_by,assigned_at)
             VALUES (?,?,?,?,?,'ACTIVE',?,?)",
            &[seat.seat_id.as_str().into(), self.product.into(), self.tenant_id.into(),
              seat.user_id.as_str().into(), seat.membership_id.as_deref().into(), seat.assigned_by.as_str().into(), integer(seat.assigned_at)?],
        )
    }
}

pub(crate) fn seat_probe(
    db: &D1Database,
    product: &str,
    tenant: &str,
    actor: &str,
    membership_id: &str,
) -> ApiResult<D1PreparedStatement> {
    prepare(
        db,
        &format!("SELECT 1 AS present WHERE {HAS_SEAT}"),
        &[
            product.into(),
            tenant.into(),
            actor.into(),
            membership_id.into(),
        ],
    )
}

pub(crate) fn seat_guard(
    db: &D1Database,
    product: &str,
    tenant: &str,
    actor: &str,
    membership_id: &str,
) -> ApiResult<D1PreparedStatement> {
    guard(
        db,
        HAS_SEAT,
        &[
            product.into(),
            tenant.into(),
            actor.into(),
            membership_id.into(),
        ],
    )
}
