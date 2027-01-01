use serde::Deserialize;
use serde_json::json;
use worker::{D1Database, D1PreparedStatement};

use crate::core::{
    calendar::{Anchor, Period, boundary_at},
    http::{ApiError, ApiResult, generated_id as new_id},
    idempotency::Audit,
    logging::RequestEvents,
    storage::{self, CommitFailure, decimal, guard, integer, prepare},
    units::Amount,
};

use super::{
    cleanup,
    model::{CreditPeriod, CreditScope, Delta, LedgerEntry, SYSTEM},
};

pub(crate) struct FirstMonthGrant<'a> {
    pub(crate) order_id: &'a str,
    pub(crate) anchor: &'a Anchor,
    pub(crate) period: &'a Period,
    pub(crate) monthly_credits: Amount,
    pub(crate) paid_at: i64,
    pub(crate) request_id: &'a str,
}

#[derive(Deserialize)]
struct PaidPeriod {
    order_id: String,
    month_offset: u32,
    month_count: u32,
    starts_at: i64,
    ends_at: i64,
    anchor_at: i64,
    billing_time_zone: String,
    monthly_credits: Amount,
    issued: u32,
}

struct Grant<'a> {
    order_id: &'a str,
    month_index: u32,
    last: bool,
    starts_at: i64,
    expires_at: i64,
    amount: Amount,
}

/// Append after marking the order PAID and inserting its service period, before committing the
/// payment batch. The caller owns payment idempotency and concurrency guards for the whole batch.
/// A paid future renewal is picked up by synchronization at its start time.
pub(crate) fn prepare_paid_first_month(
    db: &D1Database,
    scope: &CreditScope<'_>,
    payment: FirstMonthGrant<'_>,
) -> ApiResult<Vec<D1PreparedStatement>> {
    payment.prepare(db, scope, None)
}

/// Statements for one atomic D1 batch. The caller supplies the PAID order in the same
/// transaction and owns the event receipt. No order creation or read path invokes this.
/// Bindings: prior period, replacement order, paid time, request, subscription,
/// end of service, first refresh, product, owner kind, owner id, zone, quoted credits.
const UPGRADE_BATCH: &[(usize, &str)] = &[
    (
        12,
        r"INSERT INTO billing_write_guard(failure)
      SELECT 1 WHERE NOT EXISTS (
        SELECT 1 FROM billing_credit_period c
        JOIN billing_order_service_period p ON p.order_id=c.order_id
        JOIN billing_order old ON old.id=p.order_id
        JOIN billing_order n ON n.id=?2
        JOIN billing_plan_version low ON low.plan_id=old.plan_id AND low.plan_version=old.plan_version
        JOIN billing_plan_version high ON high.plan_id=n.plan_id AND high.plan_version=n.plan_version
        WHERE c.id=?1 AND c.status='ACTIVE' AND c.starts_at<=?3 AND c.expires_at>?3 AND c.updated_at<=?3
          AND (c.starts_at<?3 OR (c.consumed=0 AND c.reserved=0 AND c.available=c.granted
               AND NOT EXISTS (SELECT 1 FROM billing_credit_hold h WHERE h.credit_period_id=c.id)))
          AND p.revoked_at IS NULL AND p.starts_at<?3 AND p.ends_at>?3
          AND old.status='PAID' AND n.status='PAID' AND n.paid_at=?3
          AND NOT EXISTS (SELECT 1 FROM billing_credit_period other
            WHERE other.order_id=p.order_id AND other.id<>c.id AND other.status='ACTIVE')
          AND NOT EXISTS (SELECT 1 FROM billing_order_service_period WHERE order_id=n.id)
          AND (c.product,c.owner_kind,c.owner_id)=(?8,?9,?10)
          AND (n.product,n.owner_kind,n.owner_id)=(?8,?9,?10)
          AND (p.product,p.owner_kind,p.owner_id)=(?8,?9,?10)
          AND high.tier_rank>low.tier_rank AND ?6>=?7 AND ?7>?3
          AND n.interval=CASE WHEN ?6=?7 THEN 'MONTH' ELSE 'YEAR' END
          AND n.billing_time_zone=?11 AND CAST(n.monthly_credits AS TEXT)=?12
          AND NOT EXISTS (SELECT 1 FROM billing_order_service_period f
            WHERE (f.product,f.owner_kind,f.owner_id)=(?8,?9,?10)
              AND f.revoked_at IS NULL AND f.ends_at>?3 AND f.order_id<>p.order_id)
          AND NOT EXISTS (SELECT 1 FROM billing_credit_hold h
            WHERE h.credit_period_id=c.id AND h.status='OPEN' AND h.expires_at<=?3)
      )",
    ),
    (
        4,
        r"INSERT INTO billing_audit
       (id,calling_service,operation,target_id,product,owner_kind,owner_id,request_id,details_json,created_at)
       SELECT 'upgrade-expire:'||?2,'billing','billing.credit.expire',id,product,owner_kind,owner_id,
              ?4,json_object('reason','UPGRADE','orderId',?2,'amount',CAST(available+reserved AS TEXT),
                 'originalExpiry',expires_at,'originalEnd',(SELECT ends_at FROM billing_order_service_period
                  WHERE order_id=billing_credit_period.order_id)),?3
       FROM billing_credit_period WHERE id=?1",
    ),
    (
        4,
        r"INSERT INTO billing_credit_ledger
       (id,credit_period_id,product,owner_kind,owner_id,kind,delta_available,delta_reserved,delta_expired,
        reference_id,calling_service,request_id,audit_id,occurred_at,created_at)
       SELECT 'upgrade-expire:'||?2,id,product,owner_kind,owner_id,'EXPIRE',-available,-reserved,
              available+reserved,?2,'billing',?4,'upgrade-expire:'||?2,?3,?3
       FROM billing_credit_period WHERE id=?1",
    ),
    (
        3,
        r"UPDATE billing_credit_hold SET expired=expired+reserved,reserved=0,status='EXPIRED',
       updated_at=?3,version=version+1 WHERE credit_period_id=?1 AND status='OPEN'",
    ),
    (
        3,
        r"UPDATE billing_credit_period SET expired=expired+available+reserved,available=0,reserved=0,
       status=CASE WHEN starts_at=?3 THEN 'REVOKED' ELSE 'EXPIRED' END,
       expires_at=CASE WHEN starts_at=?3 THEN expires_at ELSE ?3 END,
       updated_at=?3,version=version+1 WHERE id=?1",
    ),
    (
        3,
        r"UPDATE billing_order_service_period SET ends_at=?3,credits_complete=1,version=version+1
       WHERE order_id=(SELECT order_id FROM billing_credit_period WHERE id=?1)",
    ),
    (
        5,
        r"INSERT INTO billing_subscription
       (id,product,owner_kind,owner_id,plan_id,billing_time_zone,anchor_at)
       SELECT ?5,product,owner_kind,owner_id,plan_id,billing_time_zone,?3 FROM billing_order WHERE id=?2",
    ),
    (
        6,
        r"INSERT INTO billing_order_service_period
       (order_id,subscription_id,product,owner_kind,owner_id,plan_id,month_offset,month_count,
        starts_at,ends_at,credits_complete)
       SELECT id,?5,product,owner_kind,owner_id,plan_id,0,CASE interval WHEN 'YEAR' THEN 12 ELSE 1 END,
              ?3,?6,interval='MONTH' FROM billing_order WHERE id=?2",
    ),
    (
        7,
        r"INSERT INTO billing_credit_period
       (id,order_id,month_index,product,owner_kind,owner_id,starts_at,expires_at,status,granted,
        available,reserved,consumed,expired,granted_at,updated_at)
       SELECT 'upgrade:'||id,id,0,product,owner_kind,owner_id,?3,?7,'ACTIVE',monthly_credits,
              monthly_credits,0,0,0,?3,?3 FROM billing_order WHERE id=?2",
    ),
    (
        4,
        r"INSERT INTO billing_audit
       (id,calling_service,operation,target_id,product,owner_kind,owner_id,request_id,details_json,created_at)
       SELECT 'upgrade-grant:'||id,'billing','billing.credit.grant','upgrade:'||id,product,owner_kind,
              owner_id,?4,json_object('orderId',id,'monthIndex',0,'amount',CAST(monthly_credits AS TEXT)),?3
       FROM billing_order WHERE id=?2",
    ),
    (
        4,
        r"INSERT INTO billing_credit_ledger
       (id,credit_period_id,product,owner_kind,owner_id,kind,delta_granted,delta_available,
        reference_id,calling_service,request_id,audit_id,occurred_at,created_at)
       SELECT 'upgrade-grant:'||id,'upgrade:'||id,product,owner_kind,owner_id,'GRANT',monthly_credits,
              monthly_credits,id,'billing',?4,'upgrade-grant:'||id,?3,?3 FROM billing_order WHERE id=?2",
    ),
];

impl FirstMonthGrant<'_> {
    fn upgrade_boundaries(
        &self,
        boundary: impl Fn(&Anchor, u32) -> ApiResult<i64>,
    ) -> ApiResult<(i64, i64)> {
        if self.anchor.at != self.paid_at
            || self.period.starts_at != self.paid_at
            || self.period.month_offset != 0
            || !matches!(self.period.month_count, 1 | 12)
        {
            return Err(ApiError::BILLING_UNAVAILABLE);
        }
        let refresh = boundary(self.anchor, 1)?;
        let end = if self.period.month_count == 1 {
            refresh
        } else {
            boundary(self.anchor, self.period.month_count)?
        };
        if self.period.ends_at != end || refresh <= self.paid_at || end < refresh {
            return Err(ApiError::BILLING_UNAVAILABLE);
        }
        Ok((end, refresh))
    }

    /// Only natural deadlines are synchronized here. Replacement, payment and
    /// the event receipt must still commit together under the old order guard.
    pub(crate) async fn prepare_upgrade(
        self,
        db: &D1Database,
        scope: &CreditScope<'_>,
        events: RequestEvents<'_>,
    ) -> ApiResult<Vec<D1PreparedStatement>> {
        let prior = super::snapshot::balance(db, scope, self.paid_at, events)
            .await?
            .ok_or(ApiError::VERSION_CONFLICT)?;
        self.prepare(db, scope, Some(&prior.id))
    }

    // If the old annual grant was just issued at this exact millisecond and
    // never used, revoke that grant without creating a zero-length period.
    // Its nominal window stays in history but cannot win an active lookup.
    pub(crate) fn prepare(
        self,
        db: &D1Database,
        scope: &CreditScope<'_>,
        replaced_period_id: Option<&str>,
    ) -> ApiResult<Vec<D1PreparedStatement>> {
        if let Some(previous) = replaced_period_id {
            let (end, refresh) = self.upgrade_boundaries(boundary_at)?;
            let subscription = new_id();
            let mut values = vec![
                previous.into(),
                self.order_id.into(),
                integer(self.paid_at)?,
                self.request_id.into(),
                subscription.as_str().into(),
                integer(end)?,
                integer(refresh)?,
            ];
            values.extend(scope.values());
            values.extend([
                self.anchor.time_zone.as_str().into(),
                decimal(self.monthly_credits),
            ]);
            return UPGRADE_BATCH
                .iter()
                .map(|&(count, sql)| {
                    prepare(
                        db,
                        sql,
                        values.get(..count).ok_or(ApiError::BILLING_UNAVAILABLE)?,
                    )
                })
                .collect();
        }
        if self.period.starts_at > self.paid_at {
            return Ok(Vec::new());
        }
        if self.period.starts_at != self.paid_at {
            return Err(ApiError::BILLING_UNAVAILABLE);
        }
        let expires_at = if self.period.month_count == 1 {
            self.period.ends_at
        } else {
            boundary_at(self.anchor, next_month(self.period.month_offset)?)?
        };
        let grant = Grant {
            order_id: self.order_id,
            month_index: 0,
            last: self.period.month_count == 1,
            starts_at: self.paid_at,
            expires_at,
            amount: self.monthly_credits,
        };
        grant.prepare(db, scope, self.paid_at, self.request_id)
    }
}

pub(crate) async fn sync_credit_periods(
    db: &D1Database,
    scope: &CreditScope<'_>,
    now: i64,
    events: RequestEvents<'_>,
) -> ApiResult<()> {
    sync_until(db, scope, now, events, i64::MAX).await
}

pub(super) async fn sync_until(
    db: &D1Database,
    scope: &CreditScope<'_>,
    now: i64,
    events: RequestEvents<'_>,
    deadline: i64,
) -> ApiResult<()> {
    // Apply hold deadlines that fell before the month ended before archiving its buckets.
    cleanup::release_due_holds(db, scope, now, events, deadline).await?;
    if storage::now() >= deadline {
        return Ok(());
    }
    archive_due(db, scope, now, events, deadline).await?;
    if storage::now() >= deadline {
        return Ok(());
    }

    let mut values = scope.values().to_vec();
    values.push(integer(now)?);
    let paid: Vec<PaidPeriod> = prepare(
        db,
        "SELECT p.order_id, p.month_offset, p.month_count, p.starts_at, p.ends_at,
                s.anchor_at, s.billing_time_zone, CAST(o.monthly_credits AS TEXT) AS monthly_credits,
                COALESCE((SELECT SUM(1 << c.month_index) FROM billing_credit_period c
                          WHERE c.order_id=p.order_id), 0) AS issued
         FROM billing_order_service_period p
         JOIN billing_order o ON o.id=p.order_id
         JOIN billing_subscription s ON s.id=p.subscription_id
         WHERE p.product=? AND p.owner_kind=? AND p.owner_id=?
           AND p.revoked_at IS NULL AND p.credits_complete=0 AND o.status='PAID' AND p.starts_at<=?
           AND NOT EXISTS (SELECT 1 FROM billing_credit_period c WHERE c.order_id=p.order_id AND c.starts_at<=?4 AND c.expires_at>?4)
         ORDER BY p.starts_at, p.order_id",
        &values,
    )?
    .all()
    .await
    .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
    .results()
    .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    let mut archive_late_grants = false;
    for row in paid {
        let anchor = Anchor {
            at: row.anchor_at,
            time_zone: row.billing_time_zone,
        };
        for index in 0..row.month_count {
            if storage::now() >= deadline {
                return Ok(());
            }
            if row.issued & (1 << index) != 0 {
                continue;
            }
            let offset = row
                .month_offset
                .checked_add(index)
                .ok_or(ApiError::BILLING_UNAVAILABLE)?;
            let starts_at = if index == 0 {
                row.starts_at
            } else {
                boundary_at(&anchor, offset)?
            };
            if starts_at > now {
                break;
            }
            let expires_at = if index + 1 == row.month_count {
                row.ends_at
            } else {
                boundary_at(&anchor, next_month(offset)?)?
            };
            Grant {
                order_id: &row.order_id,
                month_index: index,
                last: index + 1 == row.month_count,
                starts_at,
                expires_at,
                amount: row.monthly_credits,
            }
            .commit(db, scope, now, events)
            .await
            .inspect_err(|error| events.credit("grant", row.monthly_credits, Some(error)))?;
            archive_late_grants |= expires_at <= now;
        }
    }
    if archive_late_grants {
        archive_due(db, scope, now, events, deadline).await?;
    }
    Ok(())
}

fn next_month(offset: u32) -> ApiResult<u32> {
    offset.checked_add(1).ok_or(ApiError::BILLING_UNAVAILABLE)
}

impl Grant<'_> {
    fn prepare(
        &self,
        db: &D1Database,
        scope: &CreditScope<'_>,
        now: i64,
        request_id: &str,
    ) -> ApiResult<Vec<D1PreparedStatement>> {
        let id = new_id();
        let audit_id = new_id();
        let detail = json!({"orderId": self.order_id, "monthIndex": self.month_index, "amount": self.amount});
        let audit = Audit {
            id: &audit_id,
            calling_service: SYSTEM,
            actor_user_id: None,
            operation: "billing.credit.grant",
            target_id: &id,
            product: scope.product,
            owner: scope.owner,
            request_id,
            details: &detail,
            created_at: now,
        };
        let mut paid = scope.values().to_vec();
        paid.extend([
            self.order_id.into(),
            self.month_index.into(),
            integer(self.starts_at)?,
            integer(self.expires_at)?,
            decimal(self.amount),
            self.order_id.into(),
            self.month_index.into(),
        ]);
        let mut row = vec![
            id.as_str().into(),
            self.order_id.into(),
            self.month_index.into(),
        ];
        row.extend(scope.values());
        row.extend([
            integer(self.starts_at)?,
            integer(self.expires_at)?,
            decimal(self.amount),
            decimal(self.amount),
            integer(now)?,
            integer(now)?,
        ]);
        let mut batch = vec![
            guard(db,
                  "EXISTS (SELECT 1 FROM billing_order_service_period p JOIN billing_order o ON o.id=p.order_id
                   WHERE p.product=? AND p.owner_kind=? AND p.owner_id=? AND p.order_id=?
                     AND p.revoked_at IS NULL AND o.status='PAID' AND ?<p.month_count
                     AND p.starts_at<=? AND p.ends_at>=? AND o.monthly_credits=CAST(? AS INTEGER))
                   AND NOT EXISTS (SELECT 1 FROM billing_credit_period WHERE order_id=? AND month_index=?)",
                  &paid)?,
            prepare(db,
                 "INSERT INTO billing_credit_period
                  (id, order_id, month_index, product, owner_kind, owner_id, starts_at, expires_at,
                   status, granted, available, reserved, consumed, expired, granted_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', CAST(? AS INTEGER), CAST(? AS INTEGER), 0, 0, 0, ?, ?)",
                 &row)?,
            audit.prepare(db)?,
            LedgerEntry {
                id: &new_id(), period_id: &id, hold_id: None, kind: "GRANT",
                delta: Delta { granted: self.amount.wide(), available: self.amount.wide(), ..Delta::default() },
                reference: Some(self.order_id), actor: None, occurred_at: self.starts_at,
            }.prepare(db, &audit)?,
        ];
        if self.last {
            batch.push(prepare(
                db,
                "UPDATE billing_order_service_period SET credits_complete=1 WHERE order_id=?",
                &[self.order_id.into()],
            )?);
        }
        Ok(batch)
    }

    async fn commit(
        &self,
        db: &D1Database,
        scope: &CreditScope<'_>,
        now: i64,
        events: RequestEvents<'_>,
    ) -> ApiResult<()> {
        match storage::commit(db, self.prepare(db, scope, now, events.id)?).await {
            Ok(_) => {
                events.credit("grant", self.amount, None);
                Ok(())
            }
            Err(CommitFailure::GuardRejected) => {
                let completed = prepare(
                    db,
                    "SELECT 1 AS ok FROM billing_order_service_period p
                     JOIN billing_order o ON o.id=p.order_id
                     WHERE p.order_id=? AND (p.revoked_at IS NOT NULL OR o.status!='PAID'
                       OR EXISTS (SELECT 1 FROM billing_credit_period c
                                  WHERE c.order_id=p.order_id AND c.month_index=?))",
                    &[self.order_id.into(), self.month_index.into()],
                )?
                .first::<i32>(Some("ok"))
                .await
                .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
                if completed == Some(1) {
                    Ok(())
                } else {
                    Err(ApiError::VERSION_CONFLICT)
                }
            }
            Err(error) => Err(error.into_api_error()),
        }
    }
}

pub(super) async fn period_at(
    db: &D1Database,
    scope: &CreditScope<'_>,
    at: i64,
) -> ApiResult<Option<CreditPeriod>> {
    read_period(db, scope, at)?
        .first(None)
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)
}

pub(super) fn read_period(
    db: &D1Database,
    scope: &CreditScope<'_>,
    at: i64,
) -> ApiResult<D1PreparedStatement> {
    let mut values = scope.values().to_vec();
    values.extend([integer(at)?, integer(at)?]);
    prepare(db, include_str!("sql/period_at.sql"), &values)
}

async fn archive_due(
    db: &D1Database,
    scope: &CreditScope<'_>,
    now: i64,
    events: RequestEvents<'_>,
    deadline: i64,
) -> ApiResult<()> {
    let mut values = scope.values().to_vec();
    values.push(integer(now)?);
    let rows: Vec<CreditPeriod> = prepare(db, include_str!("sql/archive_due.sql"), &values)?
        .all()
        .await
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?
        .results()
        .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
    for mut row in rows {
        for attempt in 0..4 {
            if storage::now() >= deadline {
                return Ok(());
            }
            let amount = row.available.apply(row.reserved.wide())?;
            let batch = archive_batch(db, scope, &row, now, events.id)
                .inspect_err(|error| events.credit("expire", amount, Some(error)))?;
            match storage::commit(db, batch).await {
                Ok(_) => {
                    events.credit("expire", amount, None);
                    break;
                }
                Err(CommitFailure::GuardRejected) => {
                    cleanup::release_due_holds(db, scope, now, events, deadline).await?;
                    let updated: Option<CreditPeriod> = prepare(
                        db,
                        "SELECT id, starts_at, expires_at, CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
                         CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed, CAST(expired AS TEXT) AS expired, version, status
                         FROM billing_credit_period WHERE id=? AND status='ACTIVE'",
                        &[row.id.as_str().into()],
                    )?
                    .first(None)
                    .await
                    .map_err(|_| ApiError::BILLING_UNAVAILABLE)?;
                    let Some(updated) = updated else { break };
                    if attempt == 3 {
                        events.credit("expire", amount, Some(&ApiError::VERSION_CONFLICT));
                        return Err(ApiError::VERSION_CONFLICT);
                    }
                    row = updated;
                }
                Err(error) => {
                    let error = error.into_api_error();
                    events.credit("expire", amount, Some(&error));
                    return Err(error);
                }
            }
        }
    }
    Ok(())
}

fn archive_batch(
    db: &D1Database,
    scope: &CreditScope<'_>,
    row: &CreditPeriod,
    now: i64,
    request_id: &str,
) -> ApiResult<Vec<D1PreparedStatement>> {
    let audit_id = new_id();
    let expired = row.available.apply(row.reserved.wide())?;
    let detail = json!({"amount": expired});
    let audit = Audit {
        id: &audit_id,
        calling_service: SYSTEM,
        actor_user_id: None,
        operation: "billing.credit.expire",
        target_id: &row.id,
        product: scope.product,
        owner: scope.owner,
        request_id,
        details: &detail,
        created_at: now,
    };
    let condition = "id=? AND version=? AND status='ACTIVE' AND expires_at<=?";
    let version = [row.id.as_str().into(), integer(row.version)?, integer(now)?];
    Ok(vec![
        guard(
            db,
            &format!(
                "EXISTS (
            SELECT 1 FROM billing_credit_period WHERE {condition}
              AND NOT EXISTS (SELECT 1 FROM billing_credit_hold h
                WHERE h.credit_period_id=billing_credit_period.id AND h.status='OPEN'
                  AND h.expires_at<billing_credit_period.expires_at)
        )"
            ),
            &version,
        )?,
        prepare(
            db,
            include_str!("sql/archive_holds.sql"),
            &[integer(now)?, row.id.as_str().into()],
        )?,
        prepare(
            db,
            &format!(
                "UPDATE billing_credit_period
              SET expired=CAST(? AS INTEGER), available=0, reserved=0,
                  status='EXPIRED', updated_at=?, version=version+1 WHERE {condition}"
            ),
            &[
                decimal(row.expired.apply(expired.wide())?),
                integer(now)?,
                version[0].clone(),
                version[1].clone(),
                version[2].clone(),
            ],
        )?,
        audit.prepare(db)?,
        LedgerEntry {
            id: &new_id(),
            period_id: &row.id,
            hold_id: None,
            kind: "EXPIRE",
            delta: Delta {
                available: -row.available.wide(),
                reserved: -row.reserved.wide(),
                expired: expired.wide(),
                ..Delta::default()
            },
            reference: None,
            actor: None,
            occurred_at: row.expires_at,
        }
        .prepare(db, &audit)?,
    ])
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    #[test]
    fn upgrade_resets_the_anchor_and_rejects_a_renewal_schedule() {
        let anchor = Anchor {
            at: 500,
            time_zone: "UTC".into(),
        };
        for months in [1, 12] {
            let period = Period {
                starts_at: anchor.at,
                ends_at: anchor.at + i64::from(months) * 100,
                month_offset: 0,
                month_count: months,
            };
            let grant = |period| FirstMonthGrant {
                order_id: "higher",
                anchor: &anchor,
                period,
                monthly_credits: Amount::checked(500).unwrap(),
                paid_at: anchor.at,
                request_id: "request",
            };
            let boundary = |anchor: &Anchor, month: u32| Ok(anchor.at + i64::from(month) * 100);
            assert_eq!(
                grant(&period).upgrade_boundaries(boundary).unwrap(),
                (period.ends_at, 600)
            );
            let renewal = Period {
                month_offset: 1,
                ..period
            };
            let delayed = Period {
                starts_at: period.starts_at + 1,
                ..period
            };
            assert!(grant(&renewal).upgrade_boundaries(boundary).is_err());
            assert!(grant(&delayed).upgrade_boundaries(boundary).is_err());
        }
    }

    #[test]
    fn upgrade_batch_binds_every_numbered_parameter() {
        for &(count, sql) in UPGRADE_BATCH {
            let highest = sql
                .split('?')
                .skip(1)
                .map(|suffix| {
                    suffix
                        .chars()
                        .take_while(char::is_ascii_digit)
                        .collect::<String>()
                })
                .map(|digits| digits.parse::<usize>().unwrap())
                .max();
            assert_eq!(highest, Some(count));
            assert!(count <= 12);
        }
    }
}
