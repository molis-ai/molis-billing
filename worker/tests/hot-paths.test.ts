import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { startLocalRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, seedPlans } from './d1-fixture.ts'

test('steady-state requests use one D1 snapshot and one batch per mutation', async (t) => {
  const secret = randomBytes(32).toString('base64url')
  const signing = randomBytes(32).toString('base64url')
  const events = new EventEmitter()
  const entries: Record<string, unknown>[] = []
  const runtime = startLocalRuntime({
    handleStructuredLogs({ message }: { message: string }) {
      if (!message.startsWith('{') || !message.includes('"molis-billing"')) return
      entries.push(JSON.parse(message))
      events.emit('event')
    },
    meter: true,
    bindings: {
      MOLIS_ENVIRONMENT: 'test',
      MOLIS_INTERNAL_SECRET: secret,
      MOLIS_MOCK_WEBHOOK_SECRET: signing,
    },
    auth: () =>
      Response.json({
        data: {
          userId: 'private-fixture-user',
          owner: { kind: 'USER', id: 'private-fixture-user' },
          product: 'WORK',
          role: 'SELF',
        },
      }),
  })
  t.after(() => runtime.dispose())
  const caller = await runtime.getWorker('caller')
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  await seedPlans(db)
  const now = Date.UTC(2028, 0, 1)
  let key = 0
  const usedIds = new Map<string, string>()
  async function call(label: string, path: string, method: string, body?: object, reuse?: string) {
    const writes = method === 'GET' || label === 'entitlement' || reuse ? 0 : 1
    const headers: Record<string, string> = {
      'X-Molis-Internal-Secret': secret,
      'X-Test-Now': String(now),
      'Idempotency-Key': reuse ?? 'meter-' + ++key,
    }
    if (!path.startsWith('/internal')) headers.Authorization = 'Bearer private-fixture-token'
    if (body) headers['Content-Type'] = 'application/json'
    const response = await caller.fetch('https://billing.internal' + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
    })
    const result = await response.json()
    assert.ok(response.ok, JSON.stringify(result))
    const counts = JSON.parse(response.headers.get('X-Test-D1-Counts')!)
    console.log('D1_SAMPLE', label, JSON.stringify(counts))
    assert.deepEqual(counts, { reads: 1, writes })
    const id = response.headers.get('X-Request-Id')
    assert.ok(id)
    usedIds.set(label, id)
    if (writes) {
      assert.ok(
        await db.prepare('SELECT id FROM billing_audit WHERE request_id=?').bind(id).first(),
      )
      if (path.startsWith('/internal') || label === 'pay')
        assert.ok(
          await db
            .prepare('SELECT id FROM billing_credit_ledger WHERE request_id=?')
            .bind(id)
            .first(),
        )
    }
    return result.data
  }
  const orders = '/api/v1/orders'
  const order = () =>
    call('create', orders, 'POST', { planId: 'work-personal-test', interval: 'MONTH' })
  const paid = await order()
  await call('pay', orders + '/' + paid.id + '/mock-pay', 'POST')
  await call('pay-replay', orders + '/' + paid.id + '/mock-pay', 'POST', undefined, 'meter-2')
  const renewal = await order()
  await call('pay-renewal', orders + '/' + renewal.id + '/mock-pay', 'POST')
  await call('refund', orders + '/' + renewal.id + '/refund', 'POST')
  const callbackOrder = await order()
  const payload = JSON.stringify({
    eventId: 'pay.' + callbackOrder.id,
    kind: 'PAYMENT',
    paymentId: 'mock.' + callbackOrder.id,
    orderId: callbackOrder.id,
    amountMinor: callbackOrder.amountMinor,
    currency: callbackOrder.currency,
  })
  const notify = () =>
    runtime.dispatchFetch('https://billing.internal/api/v1/webhooks/mock', {
      method: 'POST',
      headers: {
        'X-Test-Now': String(now),
        'X-Molis-Payment-Signature': createHmac('sha256', signing).update(payload).digest('hex'),
      },
      body: payload,
    })
  const callback = await notify()
  assert.equal(callback.status, 200, await callback.text())
  const callbackCounts = JSON.parse(callback.headers.get('X-Test-D1-Counts')!)
  console.log('D1_SAMPLE webhook', JSON.stringify(callbackCounts))
  assert.deepEqual(callbackCounts, { reads: 1, writes: 1 })
  assert.equal(
    await db
      .prepare('SELECT credits_complete FROM billing_order_service_period WHERE order_id=?')
      .bind(paid.id)
      .first('credits_complete'),
    1,
  )
  const repeated = await notify()
  assert.equal(repeated.status, 200)
  await repeated.body?.cancel()
  usedIds.set('callback', callback.headers.get('X-Request-Id')!)
  usedIds.set('callback-replay', repeated.headers.get('X-Request-Id')!)
  await call('catalog', '/api/v1/catalog/plans', 'GET')
  await call('subscription', '/api/v1/subscriptions', 'GET')
  await call('orders', '/api/v1/orders', 'GET')
  await call('order', '/api/v1/orders/' + paid.id, 'GET')
  await call('ledger', '/api/v1/credits/ledger', 'GET')
  await call('entitlement', '/api/v1/entitlements/check', 'POST')
  await call('balance', '/api/v1/credits/balance', 'GET')
  const credits = '/internal/v1/credits'
  const usage = {
    actorUserId: 'private-fixture-user',
    callingService: 'local',
    product: 'WORK',
    owner: { kind: 'USER', id: 'private-fixture-user' },
    referenceId: 'task',
    occurredAt: now,
  }
  const { hold } = await call('hold', credits + '/holds', 'POST', {
    ...usage,
    amount: 10,
    expiresAt: now + 1000,
  })
  await call('consume', credits + '/consume', 'POST', { ...usage, amount: 1 })
  await call('settle', credits + '/holds/' + hold.id + '/settle', 'POST', {
    ...usage,
    segments: [{ occurredAt: now, amount: 2 }],
  })
  await call('release', credits + '/holds/' + hold.id + '/release', 'POST', usage)

  const signal = AbortSignal.timeout(5000)
  while (
    !entries.some(
      (entry) =>
        entry.event === 'billing.http.request' && entry.request_id === usedIds.get('release'),
    )
  )
    await once(events, 'event', { signal })
  const business = (label: string) =>
    entries.filter(
      (entry) =>
        entry.request_id === usedIds.get(label) &&
        ['billing.order.event', 'billing.credit.event'].includes(String(entry.event)),
    )
  assert.deepEqual(
    business('pay').map(({ action }) => action),
    ['paid', 'grant'],
  )
  assert.deepEqual(business('pay-replay'), [])
  assert.deepEqual(business('callback-replay'), [])
  assert.equal(
    entries.find(
      (entry) =>
        entry.request_id === usedIds.get('callback') && entry.event === 'billing.webhook.event',
    )?.outcome,
    'accepted',
  )
  assert.equal(
    entries.find(
      (entry) =>
        entry.request_id === usedIds.get('callback-replay') &&
        entry.event === 'billing.webhook.event',
    )?.outcome,
    'ignored',
  )
  const entitlement = entries.find(
    (entry) =>
      entry.request_id === usedIds.get('entitlement') &&
      entry.event === 'billing.entitlement.checked',
  )
  assert.equal(entitlement?.allowed, true)
  assert.equal(entitlement?.reason, 'ok')
  assert.ok(
    entries.some(
      (entry) =>
        entry.event === 'billing.upstream.request' &&
        entry.request_id === usedIds.get('entitlement') &&
        entry.error_code === 'none',
    ),
  )
  for (const entry of entries) {
    assert.equal(entry.schema, 1)
    assert.equal(entry.env, 'test')
    assert.equal(entry.service, 'molis-billing')
    for (const field of ['user_id', 'tenant_id', 'order_id', 'token', 'stack'])
      assert.equal(Object.hasOwn(entry, field), false, field)
    const line = JSON.stringify(entry)
    for (const privateValue of [
      secret,
      signing,
      'private-fixture-user',
      'private-fixture-token',
      paid.id,
    ])
      assert.equal(line.includes(privateValue), false)
  }
})
