-- Look up a live key across routes in one caller and subject scope.
CREATE INDEX billing_idempotency_route_scope ON billing_idempotency_receipt
  (calling_service, actor_user_id, product, owner_kind, owner_id, idempotency_key, expires_at, operation);

-- Fetch the original payment/refund without sorting all duplicates for an order.
CREATE INDEX billing_payment_event_original ON billing_payment_event
  (provider, order_id, event_kind, provider_payment_id, received_at, external_event_id);

-- Read a bounded expiration batch in index order, including ties.
DROP INDEX billing_order_pending;
CREATE INDEX billing_order_pending ON billing_order (payment_expires_at, id)
  WHERE status = 'PENDING_PAYMENT';
