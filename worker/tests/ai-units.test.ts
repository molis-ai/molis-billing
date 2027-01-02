import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { fixtureRequest, startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const now = Date.UTC(2027, 0, 1)
const large = '10000000000000001'
const owner = { kind: 'USER', id: 'units-user' }
const usage = {
  callingService: 'work',
  product: 'WORK',
  owner,
  actorUserId: owner.id,
  referenceId: 'job',
  occurredAt: now,
}
const credits = '/internal/v1/credits'
const bodyLimit = 16 * 1024

async function setup(t: TestContext) {
  const secret = randomBytes(32).toString('base64url')
  const signing = randomBytes(32).toString('base64url')
  const runtime = startRawRuntime({
    bindings: {
      MOLIS_ENVIRONMENT: 'test',
      MOLIS_INTERNAL_SECRET: secret,
      MOLIS_MOCK_WEBHOOK_SECRET: signing,
    },
    auth: async (request: Request) => {
      assert.equal(request.headers.get('X-Molis-Internal-Secret'), secret)
      const path = new URL(request.url).pathname
      if (path === '/internal/v1/platform/audit/authorize')
        return Response.json({ data: { userId: owner.id, permission: 'AUDIT_READ' } })
      assert.equal(path, '/internal/v1/subjects/verify')
      const body = await request.json()
      const team = body.owner.kind === 'TENANT'
      return Response.json({
        data: {
          userId: owner.id,
          product: body.product,
          owner: team ? body.owner : owner,
          role: team ? 'ADMIN' : 'SELF',
          ...(team && { tenantStatus: 'ACTIVE' }),
        },
      })
    },
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  const caller = await runtime.getWorker('caller')
  await applySchema(db)
  await db.batch((await sqlFile('seeds/local-test-plans.sql')).map((sql) => db.prepare(sql)))

  async function call(path: string, status = 200, body?: object | string, key = 'read', at = now) {
    const response = await caller.fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'X-Molis-Internal-Secret': secret,
        'X-Test-Now': String(at),
        ...(!path.startsWith(credits) && { Authorization: 'Bearer units-session' }),
        ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': key }),
      },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    })
    const result = JSON.parse(await response.text())
    assert.equal(response.status, status, JSON.stringify(result))
    if (status === 400) assert.equal(result.error.code, 'INVALID_REQUEST')
    return result.data
  }

  async function notify(orderId: string, amountMinor: unknown, status: number) {
    const body = JSON.stringify({
      eventId: 'pay.' + orderId,
      kind: 'PAYMENT',
      paymentId: 'mock.' + orderId,
      orderId,
      amountMinor,
      currency: 'CNY',
    })
    const response = await runtime.dispatchFetch(origin + '/api/v1/webhooks/mock', {
      method: 'POST',
      body,
      headers: {
        'X-Test-Now': String(now),
        'X-Molis-Payment-Signature': createHmac('sha256', signing).update(body).digest('hex'),
      },
    })
    const result = JSON.parse(await response.text())
    assert.equal(response.status, status, JSON.stringify(result))
    if (status === 400) assert.equal(result.error.code, 'INVALID_REQUEST')
    return result.data
  }
  return { db, call, notify }
}

async function assertPersonalPeriod(
  call: Awaited<ReturnType<typeof setup>>['call'],
  planId: string,
  storageLimitBytes: string,
  historyRetentionDays: string,
) {
  const scope = '?product=WORK&ownerKind=USER&ownerId=' + owner.id
  const check = '/api/v1/entitlements/check' + scope
  const expected = {
    syncEnabled: historyRetentionDays !== '0',
    storageLimitBytes,
    historyRetentionDays,
    seatLimit: null,
  }
  const { currentPeriod } = await call('/api/v1/subscriptions' + scope)
  assert.equal(currentPeriod.planId, planId)
  assert.equal(currentPeriod.planVersion, 1)
  assert.deepEqual(currentPeriod.entitlements, expected)
  const access = await call(check, 200, {})
  assert.equal(access.active, true)
  assert.equal(access.planVersion, 1)
  assert.deepEqual(access.entitlements, expected)
  assert.equal((await call(check, 200, {}, 'read', currentPeriod.endsAt)).entitlements, null)
}

test('catalog face values, purchase snapshot and twelve full grants survive annual allocation', async (t) => {
  const { call, db } = await setup(t)
  const quotes = [
    ...(await call('/api/v1/catalog/plans')).items,
    ...(await call('/api/v1/catalog/plans?ownerKind=TENANT&ownerId=team')).items,
  ]
  assert.equal(quotes.length, 4)
  for (const [id, price, units, ai, bytes, days] of [
    ['work-personal-sync', '1900', '5000000000', '500', '5368709120', '30'],
    ['work-personal-pro', '6900', '50000000000', '5000', '21474836480', '90'],
    ['work-team-starter', '19900', '150000000000', '15000', '53687091200', '180'],
    ['work-team-growth', '49900', '400000000000', '40000', '214748364800', '365'],
  ]) {
    const plan = quotes.find((p) => p.planId === id)
    assert.deepEqual(
      [plan.monthlyPriceMinor, plan.yearlyPriceMinor, plan.monthlyCredits, plan.aiRevenueMinor],
      [price, price + '0', units, ai],
    )
    assert.equal(BigInt(units), BigInt(ai) * 10_000_000n)
    assert.equal(plan.planVersion, 1)
    assert.equal(plan.entitlements.syncEnabled, true)
    assert.equal(plan.entitlements.storageLimitBytes, bytes)
    assert.equal(plan.entitlements.historyRetentionDays, days)
    if (id.startsWith('work-team')) assert.equal(typeof plan.entitlements.seatLimit, 'string')
    else assert.equal(plan.entitlements.seatLimit, null)
  }
  const order = await call(
    '/api/v1/orders',
    201,
    { planId: 'work-personal-sync', interval: 'YEAR' },
    'annual',
  )
  assert.deepEqual(
    [order.amountMinor, order.monthlyCredits, order.aiRevenueMinor],
    ['19000', '5000000000', '500'],
  )
  await call('/api/v1/orders/' + order.id + '/mock-pay', 200, {}, 'pay')
  await assertPersonalPeriod(call, 'work-personal-sync', '5368709120', '30')
  const events = (await call('/internal/v1/audit-events')).items
  const details = events.find((e) => e.operation === 'billing.order.create').details
  assert.deepEqual(details.periodRevenueMinor, [...Array(11).fill('1583'), '1587'])
  assert.equal(
    details.periodRevenueMinor.reduce((sum: bigint, x: string) => sum + BigInt(x), 0n),
    19000n,
  )
  assert.equal(details.aiRevenueMinor, '500')
  const balance = await call(
    '/api/v1/credits/balance',
    200,
    undefined,
    'read',
    Date.UTC(2027, 11, 15),
  )
  assert.equal(balance.available, '5000000000')
  assert.deepEqual(
    await db
      .prepare(
        'SELECT count(*) AS n, CAST(sum(granted) AS TEXT) AS total FROM billing_credit_period',
      )
      .first(),
    { n: 12, total: '60000000000' },
  )
})

async function addPrecisionPlan(db: Awaited<ReturnType<typeof setup>>['db'], amount: string) {
  await db
    .prepare(
      `INSERT INTO billing_plan_version(plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,ai_revenue_minor)
    VALUES ('precision',1,'WORK','USER','Precision','CNY',CAST(?1 AS INTEGER),CAST(?1 AS INTEGER),CAST(?1 AS INTEGER),CAST(?1 AS INTEGER))`,
    )
    .bind(amount)
    .run()
  await db
    .prepare(
      "INSERT INTO billing_plan(plan_id,product,owner_kind,sale_status,current_version,updated_at) VALUES ('precision','WORK','USER','ON_SALE',1,0)",
    )
    .run()
}

test('archived direct usage excludes expired reservations exactly at the SQLite ceiling', async (t) => {
  const { db, call } = await setup(t)
  const max = '9223372036854775807'
  await addPrecisionPlan(db, max)
  const order = await call('/api/v1/orders', 201, { planId: 'precision', interval: 'MONTH' }, 'buy')
  const paid = await call('/api/v1/orders/' + order.id + '/mock-pay', 200, {}, 'pay')
  await assertPersonalPeriod(call, 'precision', '0', '0')
  const end = paid.servicePeriod.endsAt
  const held = await call(
    credits + '/holds',
    201,
    { ...usage, amount: large, expiresAt: end + 1 },
    'reserve',
  )
  assert.equal(held.hold.reserved, large)
  const balance = await call('/api/v1/credits/balance', 200, undefined, 'read', end)
  assert.equal(balance.currentCreditPeriod, null)
  assert.equal(balance.available, '0')
  const free = BigInt(max) - BigInt(large)
  const debit = { ...usage, referenceId: 'direct', amount: String(free) }
  await call(credits + '/consume', 402, { ...debit, amount: String(free + 1n) }, 'excess', end)
  const result = await call(credits + '/consume', 200, debit, 'direct', end)
  assert.equal(result.settledSegments[0].amount, String(free))
  assert.deepEqual(
    await db
      .prepare(
        'SELECT CAST(consumed AS TEXT) AS consumed, CAST(expired AS TEXT) AS expired FROM billing_credit_period',
      )
      .first(),
    { consumed: String(free), expired: large },
  )
})

test('raw Worker, D1, signed deltas, audit, payment and receipt replay retain every digit', async (t) => {
  const { call, db, notify } = await setup(t)
  await addPrecisionPlan(db, large)
  const plan = (await call('/api/v1/catalog/plans')).items.find((p) => p.planId === 'precision')
  assert.deepEqual(
    [plan.monthlyPriceMinor, plan.yearlyPriceMinor, plan.monthlyCredits, plan.aiRevenueMinor],
    Array(4).fill(large),
  )
  const order = await call('/api/v1/orders', 201, { planId: 'precision', interval: 'MONTH' }, 'buy')
  assert.deepEqual(
    [order.amountMinor, order.monthlyCredits, order.aiRevenueMinor],
    Array(3).fill(large),
  )
  for (const invalid of [1, '-1', '1e3', '9223372036854775808'])
    await notify(order.id, invalid, 400)
  const paid = await notify(order.id, large, 200)
  assert.equal(paid.amountMinor, large)
  assert.deepEqual(await notify(order.id, large, 200), paid)
  assert.deepEqual(await call('/api/v1/orders/' + order.id), paid)
  const period = (await call('/api/v1/subscriptions')).currentPeriod
  assert.deepEqual([period.monthlyCredits, period.aiRevenueMinor], [large, large])
  assert.equal((await call('/api/v1/credits/balance')).available, large)
  const request = { ...usage, amount: large, expiresAt: now + 60000 }
  const held = await call(credits + '/holds', 201, request, 'reserve')
  assert.equal(held.hold.amount, large)
  assert.equal(held.hold.reserved, large)
  assert.deepEqual(await call(credits + '/holds', 201, request, 'reserve'), held)
  await call(credits + '/holds', 409, { ...request, amount: '10000000000000000' }, 'reserve')
  const route = credits + '/holds/' + held.hold.id + '/settle'
  const settlement = { ...usage, segments: [{ occurredAt: now, amount: large }] }
  const result = await call(route, 200, settlement, 'settle')
  assert.deepEqual(
    [result.hold.reserved, result.hold.settled, result.hold.released, result.hold.expired],
    ['0', large, '0', '0'],
  )
  assert.equal(result.settledSegments[0].amount, large)
  assert.deepEqual(await call(route, 200, settlement, 'settle'), result)
  const balance = await call('/api/v1/credits/balance')
  assert.deepEqual(
    [balance.granted, balance.available, balance.reserved, balance.consumed],
    [large, '0', '0', large],
  )
  const ledger = (await call('/api/v1/credits/ledger')).items
  assert.equal(ledger.length, 3)
  assert.equal(ledger.find((l) => l.kind === 'HOLD').deltaAvailable, '-' + large)
  assert.equal(ledger.find((l) => l.kind === 'SETTLE').deltaReserved, '-' + large)
  assert.equal(
    ledger.reduce((sum: bigint, l) => sum + BigInt(l.deltaConsumed), 0n),
    BigInt(large),
  )
  assert.deepEqual(
    await db
      .prepare(
        `SELECT CAST(sum(delta_consumed) AS TEXT) AS total,
    CAST(min(delta_available) AS TEXT) AS debit,typeof(min(delta_available)) AS storage FROM billing_credit_ledger`,
      )
      .first(),
    { total: large, debit: '-' + large, storage: 'integer' },
  )
  assert.equal(
    await db
      .prepare('SELECT CAST(amount_minor AS TEXT) AS paid FROM billing_payment_event')
      .first('paid'),
    large,
  )
  const audit = (await call('/internal/v1/audit-events')).items
  assert.equal(audit.find((e) => e.operation === 'billing.credit.grant').details.amount, large)
  assert.equal(
    audit.find((e) => e.operation === 'billing.credit.settle').details.result.data.hold.settled,
    large,
  )
  const receipt = await db
    .prepare("SELECT response_json FROM billing_idempotency_receipt WHERE idempotency_key='settle'")
    .first('response_json')
  assert.equal(JSON.parse(String(receipt)).data.settledSegments[0].amount, large)
})

test('raw Worker accepts a 16384-byte hold and rejects the same JSON at 16385 bytes', async (t) => {
  const { call, db } = await setup(t)
  const order = await call(
    '/api/v1/orders',
    201,
    { planId: 'work-personal-sync', interval: 'MONTH' },
    'buy',
  )
  await call('/api/v1/orders/' + order.id + '/mock-pay', 200, {}, 'pay')

  const path = credits + '/holds'
  const json = JSON.stringify({ ...usage, amount: '5', expiresAt: now + 60000 })
  const exact = json + ' '.repeat(bodyLimit - Buffer.byteLength(json))
  const over = exact + ' '
  assert.equal(Buffer.byteLength(exact), bodyLimit)
  assert.equal(Buffer.byteLength(over), bodyLimit + 1)
  assert.deepEqual(JSON.parse(over), JSON.parse(exact))
  assert.equal(JSON.parse(over).amount, '5')

  // Reject first so the successful control cannot be an idempotent replay.
  await call(path, 400, over, 'size-limit')
  assert.equal(await db.prepare('SELECT count(*) AS n FROM billing_credit_hold').first('n'), 0)
  const { hold } = await call(path, 201, exact, 'size-limit')
  assert.equal(hold.amount, '5')
  assert.equal(hold.reserved, '5')
  t.diagnostic('amount="5" / 16385 bytes -> 400 INVALID_REQUEST, 0 holds / 16384 bytes -> 201')
})

test('numeric credit fixture converts the amount and preserves all 16 KiB of trailing spaces', async (t) => {
  const { call } = await setup(t)
  const path = credits + '/holds'
  const input = { ...usage, amount: 5, expiresAt: now + 60000 }
  const padding = ' '.repeat(bodyLimit)
  const body = JSON.stringify(input) + padding
  const adapted = fixtureRequest(path, { body }, undefined).body
  const valid = JSON.stringify({ ...input, amount: '5' })
  assert.equal(adapted, valid + padding)
  assert.equal(JSON.parse(adapted).amount, '5')
  assert.equal(Buffer.byteLength(adapted), Buffer.byteLength(body) + 2)
  assert.ok(Buffer.byteLength(adapted) > bodyLimit)

  await call(path, 400, adapted, 'padded')
  // With no purchased credits, the unpadded control reaches the balance check.
  await call(path, 402, valid, 'padded')
  t.diagnostic(
    `fixture ${Buffer.byteLength(body)} -> ${Buffer.byteLength(adapted)} bytes, amount="5", padding=${padding.length}, padded 400 INVALID_REQUEST, unpadded 402`,
  )
})

test('raw Worker rejects JSON numbers, noncanonical amounts, zero debits and overflow before writing', async (t) => {
  const { call, db } = await setup(t)
  for (const amount of [
    undefined,
    null,
    false,
    1,
    1.5,
    '',
    '0',
    '-0',
    '-1',
    '+1',
    '01',
    ' 1',
    '1 ',
    '1.0',
    '1e3',
    '9223372036854775808',
    '-9223372036854775809',
  ]) {
    await call(credits + '/consume', 400, { ...usage, amount }, 'invalid')
    await call(credits + '/holds', 400, { ...usage, amount, expiresAt: now + 1000 }, 'invalid')
    await call(
      credits + '/holds/missing/settle',
      400,
      { ...usage, segments: [{ occurredAt: now, amount }] },
      'invalid',
    )
  }
  await call(credits + '/consume', 402, { ...usage, amount: '9223372036854775807' }, 'max')
  assert.equal(await db.prepare('SELECT count(*) AS n FROM billing_credit_ledger').first('n'), 0)
  assert.equal(
    await db.prepare('SELECT count(*) AS n FROM billing_idempotency_receipt').first('n'),
    0,
  )
})

test('v2026.12 shared vectors use one ceiling on combined cost and exact integer markup', () => {
  const pricing = JSON.parse(
    readFileSync(new URL('./fixtures/ai-pricing.json', import.meta.url), 'utf8'),
  )
  assert.deepEqual(
    [pricing.version, pricing.targetMarginBps, pricing.markupBps],
    ['v2026.12', 1000, 11500],
  )
  assert.equal(pricing.models.length, 2)
  const expected = [
    ['molis/deepseek-flash', 16384, ['40000', '2000000', '8000000'], '123200', '141680000'],
    ['molis/deepseek-v4-pro', 32768, ['300000', '9000000', '27000000'], '474000', '545100000'],
  ]
  for (const [index, rate] of pricing.models.entries()) {
    const sample = rate.cases.find((c) => c.tokens.join(',') === '80000,20000,10000')
    assert.deepEqual(
      [
        rate.model,
        rate.maxOutputTokens,
        rate.microCnyPerMillion,
        sample.costMicroCny,
        sample.requestedUnits,
      ],
      expected[index],
    )
    for (const row of rate.cases) {
      const total = row.tokens.reduce(
        (sum: bigint, n: string, i: number) => sum + BigInt(n) * BigInt(rate.microCnyPerMillion[i]),
        0n,
      )
      const cost = (total + 999999n) / 1000000n
      assert.equal(row.costMicroCny, String(cost))
      assert.equal(row.requestedUnits, String(cost * 1150n))
    }
  }
})
