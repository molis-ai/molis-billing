use std::{future::Future, pin::Pin};

use serde::{Deserialize, Serialize};
use serde_json::json;
use worker::{D1Database, D1PreparedStatement, Env, Request};

use crate::{
    app::RequestContext,
    core::{
        http::{ApiError, ApiReply, ApiResult, generated_id as new_id, valid_id},
        idempotency::{self, Audit, ReceiptKey},
        identity::{Owner, OwnerKind, VerifiedUser},
        logging::{self, RequestEvents},
        storage::{self, CommitFailure, prepare},
        units::Amount,
    },
    credit::{CreditScope, FirstMonthGrant, prepare_paid_first_month},
};

use super::super::{
    model::{Order, Status, Subject, Timeline},
    service::{MAX_ATTEMPTS, Orders, UserWrite},
};
#[cfg(feature = "mock-payment")]
use super::mock;
use super::records::{PaymentEvent, StoredEvent};

const ADMIN_REFUND_OPERATION: &str = "billing.admin.order.refund";

pub(super) type Verification<'a> = Pin<Box<dyn Future<Output = ApiResult<Event>> + 'a>>;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum Kind {
    Payment,
    Refund,
}

impl Kind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Payment => "PAYMENT",
            Self::Refund => "REFUND",
        }
    }

    fn action(self) -> &'static str {
        match self {
            Self::Payment => "paid",
            Self::Refund => "refunded",
        }
    }

    fn operation(self) -> &'static str {
        match self {
            Self::Payment => "billing.order.pay",
            Self::Refund => "billing.order.refund",
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Event {
    pub(super) event_id: String,
    pub(super) kind: Kind,
    pub(super) payment_id: String,
    pub(super) order_id: String,
    pub(super) amount_minor: Amount,
    pub(super) currency: String,
}

/// An adapter supplies trusted confirmations and authenticates external notices.
/// Business eligibility and all D1 changes belong to Orders.
pub(super) trait PaymentProvider {
    fn name(&self) -> &'static str;
    fn identifiers(&self, id: &str, kind: Kind) -> (String, String);
    fn verify<'a>(&self, request: &'a mut Request, env: &'a Env) -> Verification<'a>;
    fn accepts(&self, event: &Event) -> bool;
    fn fee_minor(&self, kind: Kind, amount: Amount) -> ApiResult<Amount>;
}

fn active_adapter(_env: &Env) -> Option<&'static dyn PaymentProvider> {
    #[cfg(feature = "mock-payment")]
    if mock::enabled(_env) {
        return Some(&mock::Adapter);
    }
    None
}

pub(crate) async fn webhook(
    orders: Orders<'_>,
    provider: &str,
    request: Request,
    context: &RequestContext<'_>,
) -> ApiResult<ApiReply> {
    let events = RequestEvents::new(context.env, context.request_id);
    let result = receive_webhook(orders, provider, request, context.env, events).await;
    let (outcome, error) = match &result {
        Ok((_, true)) => ("accepted", None),
        Ok((_, false)) => ("ignored", None),
        Err(error) => ("rejected", Some(error)),
    };
    logging::event(
        "billing.webhook.event",
        events.env,
        events.id,
        [
            (
                "provider",
                json!(match provider {
                    "mock" => "mock",
                    _ => "unknown",
                }),
            ),
            ("outcome", json!(outcome)),
            (
                "error_code",
                json!(error.map_or("none", |error| error.code)),
            ),
        ],
        error.is_some_and(|error| error.status >= 500),
    );
    result.map(|(reply, _)| reply)
}

async fn receive_webhook(
    orders: Orders<'_>,
    provider: &str,
    mut request: Request,
    env: &Env,
    events: RequestEvents<'_>,
) -> ApiResult<(ApiReply, bool)> {
    let adapter = active_adapter(env)
        .filter(|adapter| adapter.name() == provider)
        .ok_or(ApiError::NOT_FOUND)?;
    let event = adapter.verify(&mut request, env).await?;
    if !valid_id(&event.event_id) || !valid_id(&event.order_id) || !valid_id(&event.payment_id) {
        return Err(ApiError::INVALID_REQUEST);
    }
    let result = orders
        .apply_event(
            PaymentInput {
                adapter,
                order_id: &event.order_id,
                kind: event.kind,
                event_id: &event.event_id,
                payment_id: &event.payment_id,
                write: None,
                webhook: Some(&event),
                unscoped_order: false,
            },
            events,
        )
        .await;
    if let Err(error) = &result {
        events.order(event.kind.action(), adapter.name(), Some(error));
    }
    result
}

struct PaymentInput<'a> {
    adapter: &'a dyn PaymentProvider,
    order_id: &'a str,
    kind: Kind,
    event_id: &'a str,
    payment_id: &'a str,
    write: Option<&'a UserWrite<'a>>,
    webhook: Option<&'a Event>,
    unscoped_order: bool,
}

impl PaymentInput<'_> {
    fn read_event(&self, db: &D1Database) -> ApiResult<D1PreparedStatement> {
        prepare(
            db,
            "SELECT request_hash, response_json FROM billing_payment_event
             WHERE provider=? AND external_event_id=?",
            &[self.adapter.name().into(), self.event_id.into()],
        )
    }

    fn read_original(&self, db: &D1Database) -> ApiResult<D1PreparedStatement> {
        prepare(
            db,
            "SELECT response_json FROM billing_payment_event
             WHERE provider=? AND order_id=? AND event_kind=? AND provider_payment_id=?
             ORDER BY received_at, external_event_id LIMIT 1",
            &[
                self.adapter.name().into(),
                self.order_id.into(),
                self.kind.as_str().into(),
                self.payment_id.into(),
            ],
        )
    }
}

impl Orders<'_> {
    /// Platform administrator refunds reuse the whole-order future refund path and event replay.
    pub(crate) async fn admin_refund(
        self,
        order_id: &str,
        actor_user_id: &str,
        key: &str,
        env: &Env,
        events: RequestEvents<'_>,
    ) -> ApiResult<ApiReply> {
        let adapter = active_adapter(env).ok_or(ApiError::BILLING_UNAVAILABLE)?;
        let admin_owner = Owner {
            kind: OwnerKind::User,
            id: actor_user_id.to_owned(),
        };
        let write = UserWrite::for_admin(
            &admin_owner,
            actor_user_id,
            ADMIN_REFUND_OPERATION,
            key,
            order_id,
            &json!({}),
        );
        let (event_id, payment_id) = adapter.identifiers(order_id, Kind::Refund);
        self.apply_event(
            PaymentInput {
                adapter,
                order_id,
                kind: Kind::Refund,
                event_id: &event_id,
                payment_id: &payment_id,
                write: Some(&write),
                webhook: None,
                unscoped_order: true,
            },
            events,
        )
        .await
        .map(|(reply, _)| reply)
    }

    pub(in crate::orders) async fn confirm(
        self,
        user: &VerifiedUser,
        request: &Request,
        env: &Env,
        id: &str,
        events: RequestEvents<'_>,
        refund: bool,
    ) -> ApiResult<ApiReply> {
        let adapter = active_adapter(env).ok_or(if refund {
            ApiError::BILLING_UNAVAILABLE
        } else {
            ApiError::NOT_FOUND
        })?;
        let key = idempotency::header(request)?;
        let kind = if refund { Kind::Refund } else { Kind::Payment };
        let subject = Subject {
            product: &user.product,
            owner: &user.owner,
        };
        let write = UserWrite::new(subject, user, kind.operation(), &key, id, &json!({}));
        let (event_id, payment_id) = adapter.identifiers(id, kind);
        self.apply_event(
            PaymentInput {
                adapter,
                order_id: id,
                kind,
                event_id: &event_id,
                payment_id: &payment_id,
                write: Some(&write),
                webhook: None,
                unscoped_order: false,
            },
            events,
        )
        .await
        .map(|(reply, _)| reply)
    }

    async fn apply_event(
        self,
        input: PaymentInput<'_>,
        events: RequestEvents<'_>,
    ) -> ApiResult<(ApiReply, bool)> {
        let request_id = events.id;
        let unscoped_order = input.unscoped_order;
        let PaymentInput { adapter, write, .. } = input;
        let subject = if unscoped_order {
            None
        } else {
            write.map(|write| Subject {
                product: write.key.product,
                owner: write.key.owner,
            })
        };
        let mut now = self.now;
        for _ in 0..MAX_ATTEMPTS {
            let timeline_read = match (input.kind, subject) {
                (Kind::Payment, Some(subject)) => Timeline::read(self.db, &subject.bind(), now)?,
                (Kind::Payment, None) => Timeline::for_order(self.db, input.order_id, now)?,
                (Kind::Refund, _) => self.db.prepare("SELECT NULL WHERE 0"),
            };
            let [receipt, order, existing, original, timeline] = storage::batch_read(
                self.db,
                [
                    match write {
                        Some(write) => write.key.read(self.db, now)?,
                        None => self.db.prepare("SELECT NULL WHERE 0"),
                    },
                    Order::read(self.db, subject, input.order_id)?,
                    input.read_event(self.db)?,
                    input.read_original(self.db)?,
                    timeline_read,
                ],
            )
            .await?;
            if let Some(write) = write
                && let Some(reply) = write.replay_receipt(storage::first_row(&receipt)?)?
            {
                return Ok((reply, false));
            }
            let existing: Option<StoredEvent> = storage::first_row(&existing)?;
            if let (Some(event), Some(row)) = (input.webhook, &existing) {
                PaymentEvent::new(adapter.name(), event).verify(Some(row))?;
                return ApiReply::stored(200, &row.response_json).map(|reply| (reply, false));
            }
            let mut order: Order = storage::first_row(&order)?.ok_or(ApiError::NOT_FOUND)?;
            let confirmation;
            let event = match input.webhook {
                Some(event) => event,
                None => {
                    if !valid_id(input.event_id) || !valid_id(input.payment_id) {
                        return Err(ApiError::INVALID_REQUEST);
                    }
                    confirmation = Event {
                        order_id: order.id.clone(),
                        kind: input.kind,
                        event_id: input.event_id.to_owned(),
                        payment_id: input.payment_id.to_owned(),
                        amount_minor: order.amount_minor,
                        currency: order.currency.clone(),
                    };
                    &confirmation
                }
            };
            let record = PaymentEvent::new(adapter.name(), event);
            record.verify(existing.as_ref())?;
            let record_exists = existing.is_some();
            if event.amount_minor != order.amount_minor
                || event.currency != order.currency
                || !adapter.accepts(event)
                || order
                    .payment_provider
                    .as_deref()
                    .is_some_and(|name| name != adapter.name())
                || order
                    .provider_payment_id
                    .as_deref()
                    .is_some_and(|id| id != event.payment_id)
            {
                return Err(ApiError::INVALID_REQUEST);
            }

            let owner = order.owner();
            let product = order.product.clone();
            let subject = Subject {
                product: &product,
                owner: &owner,
            };
            let system = receipt_for_provider(adapter.name(), event.kind.operation(), subject);
            let scope = write.map_or(&system, |write| &write.key);
            let audit_id = new_id();
            let mut batch = Vec::new();
            let replay = match existing {
                Some(row) => Some(ApiReply::stored(200, &row.response_json)?),
                None => record.original_result(&original, order.status)?,
            };
            let replayed = replay.is_some();
            let mut granted = None;
            let reply = if let Some(replay) = replay {
                if write.is_some() && event.kind == Kind::Refund {
                    // The receipt and event came from the same snapshot.
                    return Err(ApiError::ORDER_NOT_REFUNDABLE);
                }
                replay
            } else {
                match event.kind {
                    Kind::Payment => {
                        if order.status_at(now) == Status::Expired {
                            if order.status == Status::PendingPayment
                                && !self.expire(&order, events, now).await?
                            {
                                continue;
                            }
                            return Err(ApiError::ORDER_EXPIRED);
                        }
                        let timeline = Timeline::from_rows(storage::rows(&timeline)?, now)?;
                        if let Some(future) = &timeline.future {
                            if future.order_id == order.id {
                                // Our own fulfillment appeared after the order read.
                                continue;
                            }
                            return Err(ApiError::RENEWAL_ALREADY_PURCHASED);
                        }
                        let upgrade = timeline.is_upgrade(&order)?;
                        let first_credit = self.stage_payment(
                            &mut batch,
                            &mut order,
                            &record,
                            timeline.current.as_ref(),
                            upgrade,
                            now,
                        )?;
                        if let Some((anchor, period)) = first_credit.as_ref() {
                            let credit_scope = CreditScope {
                                product: &product,
                                owner: &owner,
                            };
                            let grant = FirstMonthGrant {
                                order_id: &event.order_id,
                                anchor,
                                period,
                                monthly_credits: order.monthly_credits,
                                paid_at: now,
                                request_id,
                            };
                            let statements = if upgrade {
                                grant
                                    .prepare_upgrade(self.db, &credit_scope, events)
                                    .await?
                            } else {
                                prepare_paid_first_month(self.db, &credit_scope, grant)?
                            };
                            if !statements.is_empty() {
                                granted = Some(order.monthly_credits);
                            }
                            batch.extend(statements);
                            #[cfg(feature = "test-fixture")]
                            self.test
                                .stage_failed_grant(self.db, &mut batch, &event.order_id)?;
                        }
                    }
                    Kind::Refund => self.stage_refund(&mut batch, &mut order, now)?,
                }
                ApiReply::ok(order.data(now))
            };

            // The audit must precede any credit ledger row that references it.
            let fee = if replayed {
                Amount::ZERO
            } else {
                adapter.fee_minor(event.kind, event.amount_minor)?
            };
            let period_revenue = order.revenue_basis().period_revenue_minor()?;
            batch.insert(
                0,
                Audit {
                    id: &audit_id,
                    calling_service: scope.calling_service,
                    actor_user_id: (!scope.actor_user_id.is_empty()).then_some(scope.actor_user_id),
                    operation: scope.operation,
                    target_id: &order.id,
                    product: &product,
                    owner: &owner,
                    request_id,
                    details: &json!({"provider": record.provider, "paymentId": event.payment_id,
                        "eventId": event.event_id, "amountMinor": event.amount_minor,
                        "feeMinor": fee, "aiRevenueMinor": order.ai_revenue_minor,
                        "periodRevenueMinor": period_revenue,
                        "currency": event.currency, "replay": replayed}),
                    created_at: now,
                }
                .prepare(self.db)?,
            );
            if !record_exists {
                batch.push(record.insert(self.db, &reply, &audit_id, fee, now)?);
            }
            let committed = match write {
                Some(write) => write.commit(self.db, batch, &audit_id, &reply, now).await,
                None => storage::commit(self.db, batch).await.map(|_| ()),
            };
            match committed {
                Ok(_) => {
                    if !replayed {
                        events.order(input.kind.action(), adapter.name(), None);
                        if let Some(amount) = granted {
                            events.credit("grant", amount, None);
                        }
                    }
                    return Ok((reply, !replayed));
                }
                Err(CommitFailure::GuardRejected) => {
                    now = self.retry_time(now).await?;
                }
                Err(CommitFailure::Database) => {
                    if let Some(reply) = record.recover(self.db, write, now).await? {
                        return Ok((reply, false));
                    }
                    // A callback may have won the event insert while a confirmation
                    // still needs a user receipt. Re-enter through the stored event.
                    if write.is_some() && record.lookup(self.db).await?.is_some() {
                        continue;
                    }
                    return Err(ApiError::BILLING_UNAVAILABLE);
                }
            }
        }
        if let Some(write) = write
            && let Some(reply) = write.replay(self.db, now).await?
        {
            return Ok((reply, false));
        }
        if let Some(event) = input.webhook
            && let Some(reply) = PaymentEvent::new(adapter.name(), event)
                .recover(self.db, None, now)
                .await?
        {
            return Ok((reply, false));
        }
        Err(ApiError::VERSION_CONFLICT)
    }
}

fn receipt_for_provider<'a>(
    provider: &'a str,
    operation: &'a str,
    subject: Subject<'a>,
) -> ReceiptKey<'a> {
    ReceiptKey {
        calling_service: provider,
        actor_user_id: "",
        operation,
        product: subject.product,
        owner: subject.owner,
        key: "",
    }
}
