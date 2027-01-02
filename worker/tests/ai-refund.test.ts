import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const credits = '/internal/v1/credits'
const user = { kind: 'USER', id: 'refund-user' } as const
const team = { kind: 'TENANT', id: 'team-refund' } as const
const baseTime = Date.UTC(2027, 0, 1)
const adjustOperation = 'billing.credit.adjust_refund'
const incompleteOperation = 'billing.credit.adjust_refund.incomplete'

type Owner = { kind: 'USER' | 'TENANT'; id: string }

type SendOptions = {
  method?: 'GET' | 'POST'
  at?: number
  commitTime?: number
  body?: unknown
  key?: string
  headers?: Record<string, string>
}

type JsonResult = { status: number; body: any; data: any; error: any }

function scoped(path: string, owner: Owner = user) {
  if (owner.kind !== 'TENANT') return path
  return `${path}${path.includes('?') ? '&' : '?'}ownerKind=TENANT&ownerId=${owner.id}`
}

function usage(
  owner: Owner,
  referenceId: string,
  occurredAt: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    callingService: 'work-ai',
    actorUserId: owner.kind === 'TENANT' ? 'admin-refund' : owner.id,
    product: 'WORK',
    owner,
    referenceId,
    occurredAt,
    ...overrides,
  }
}

function procurement(
  attemptId: string,
  occurredAt: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    attemptId,
    taskId: 'task-1',
    promptId: 'general.chat',
    provider: 'deepseek',
    model: 'molis/deepseek-flash',
    upstreamRequestId: 'upstream-' + attemptId,
    pricingVersion: 'v2026.12',
    terminationReason: 'NORMAL_COMPLETE',
    usageSource: 'OFFICIAL',
    attribution: 'USER',
    estimatedInputTokens: '100000',
    estimatedOutputTokens: '10000',
    inputHitTokens: '80000',
    inputMissTokens: '20000',
    outputTokens: '10000',
    costMicroCny: '123200',
    holdOverrunMicroCny: '0',
    abortRiskMicroCny: '0',
    occurredAt,
    ...overrides,
  }
}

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
        return Response.json({ data: { userId: user.id, permission: 'AUDIT_READ' } })
      assert.equal(path, '/internal/v1/subjects/verify')
      const body = await request.json()
      const tenant = body.owner.kind === 'TENANT'
      return Response.json({
        data: {
          userId: tenant ? 'admin-refund' : user.id,
          product: body.product,
          owner: tenant ? body.owner : user,
          role: tenant ? 'ADMIN' : 'SELF',
          ...(tenant && { tenantStatus: 'ACTIVE' }),
        },
      })
    },
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  const caller = await runtime.getWorker('caller')
  await applySchema(db)
  await db.batch((await sqlFile('seeds/local-test-plans.sql')).map((sql) => db.prepare(sql)))

  let sequence = 0
  const nextKey = (label: string) => `${label}-${++sequence}`

  async function send(path: string, options: SendOptions = {}): Promise<JsonResult> {
    const { method = 'POST', at = baseTime, commitTime, body, key, headers = {} } = options
    const internal = path.startsWith('/internal/v1/')
    const response = await caller.fetch(origin + path, {
      method,
      headers: {
        'X-Molis-Internal-Secret': secret,
        'X-Test-Now': String(at),
        ...(commitTime !== undefined && { 'X-Test-Commit-Now': String(commitTime) }),
        ...(key && { 'Idempotency-Key': key }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(!internal && { Authorization: 'Bearer session' }),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await response.text()
    const json = text ? JSON.parse(text) : null
    return { status: response.status, body: json, data: json?.data, error: json?.error }
  }

  async function call(path: string, status = 200, options: SendOptions = {}) {
    const result = await send(path, options)
    assert.equal(result.status, status, JSON.stringify(result.body))
    return result.data
  }

  async function rows(sql: string, ...values: unknown[]) {
    const statement = values.length ? db.prepare(sql).bind(...values) : db.prepare(sql)
    return (await statement.all()).results
  }

  async function first(sql: string, ...values: unknown[]) {
    const statement = values.length ? db.prepare(sql).bind(...values) : db.prepare(sql)
    return statement.first()
  }

  async function buy(
    owner: Owner,
    planId: string,
    interval: 'MONTH' | 'YEAR',
    at: number,
    label: string,
  ) {
    const order = await call(scoped('/api/v1/orders', owner), 201, {
      at,
      key: nextKey(`${label}-create`),
      body: { planId, interval },
    })
    return call(scoped(`/api/v1/orders/${order.id}/mock-pay`, owner), 200, {
      at,
      key: nextKey(`${label}-pay`),
      body: {},
    })
  }

  async function openAttempt(input: {
    owner?: Owner
    referenceId: string
    attemptId: string
    at: number
    holdAt?: number
    holdAmount: string
    requested: string
    procurementOverrides?: Record<string, unknown>
  }) {
    const owner = input.owner ?? user
    // Refund threshold vectors need an exact billed amount. Choose the first
    // whole micro-CNY reaching it and cap the small remainder at the hold.
    const cost = (BigInt(input.requested) + 1149n) / 1150n
    const requested = cost * 1150n
    const overrun = requested > BigInt(input.holdAmount)
    const holdAt = input.holdAt ?? input.at
    const hold = await call(credits + '/holds', 201, {
      at: holdAt,
      key: nextKey(`hold-${input.attemptId}`),
      body: { ...usage(owner, input.referenceId, holdAt), amount: input.holdAmount },
    })
    return call(credits + `/holds/${hold.hold.id}/settle`, 200, {
      at: input.at,
      key: nextKey(`settle-${input.attemptId}`),
      body: {
        ...usage(owner, input.referenceId, input.at),
        mode: 'CAP_TO_HOLD',
        requestedUnits: requested.toString(),
        procurement: procurement(input.attemptId, input.at, {
          inputHitTokens: (cost * 25n).toString(),
          inputMissTokens: '0',
          outputTokens: '0',
          costMicroCny: cost.toString(),
          ...(overrun ? { attribution: 'HOLD_OVERRUN', holdOverrunMicroCny: '1' } : {}),
          ...input.procurementOverrides,
        }),
      },
    })
  }

  async function adjust(
    owner: Owner,
    attemptId: string,
    reason: string,
    diffUnits: unknown,
    at: number,
    key: string,
    overrides: Record<string, unknown> = {},
  ) {
    const body = {
      ...usage(owner, `reconcile-${attemptId}`, at),
      attemptId,
      reason,
      diffUnits,
      bugConfirmed: false,
      ...overrides,
    }
    return send(credits + '/adjust-refund', { at, key, body })
  }

  async function periodRow(id: string) {
    const row = await first(
      `SELECT CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
              CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed,
              CAST(expired AS TEXT) AS expired, status, version
       FROM billing_credit_period WHERE id=?`,
      id,
    )
    assert.ok(row, `period ${id}`)
    return {
      granted: String(row.granted),
      available: String(row.available),
      reserved: String(row.reserved),
      consumed: String(row.consumed),
      expired: String(row.expired),
      status: String(row.status),
      version: Number(row.version),
    }
  }

  async function periodLedgerCheck() {
    const periods = await rows(
      `SELECT CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
              CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed,
              CAST(expired AS TEXT) AS expired
       FROM billing_credit_period`,
    )
    const [ledger] = await rows(
      `SELECT CAST(COALESCE(SUM(delta_granted), 0) AS TEXT) AS granted,
              CAST(COALESCE(SUM(delta_available), 0) AS TEXT) AS available,
              CAST(COALESCE(SUM(delta_reserved), 0) AS TEXT) AS reserved,
              CAST(COALESCE(SUM(delta_consumed), 0) AS TEXT) AS consumed,
              CAST(COALESCE(SUM(delta_expired), 0) AS TEXT) AS expired
       FROM billing_credit_ledger`,
    )
    const total = { granted: 0n, available: 0n, reserved: 0n, consumed: 0n, expired: 0n }
    for (const period of periods) {
      assert.equal(
        BigInt(period.granted),
        BigInt(period.available) +
          BigInt(period.reserved) +
          BigInt(period.consumed) +
          BigInt(period.expired),
      )
      for (const key of Object.keys(total) as (keyof typeof total)[]) {
        total[key] += BigInt(period[key])
      }
    }
    assert.deepEqual(ledger, {
      granted: String(total.granted),
      available: String(total.available),
      reserved: String(total.reserved),
      consumed: String(total.consumed),
      expired: String(total.expired),
    })
  }

  async function notify(payload: object, at: number) {
    const body = JSON.stringify(payload)
    const response = await runtime.dispatchFetch(origin + '/api/v1/webhooks/mock', {
      method: 'POST',
      headers: {
        'X-Test-Now': String(at),
        'X-Molis-Payment-Signature': createHmac('sha256', signing).update(body).digest('hex'),
      },
      body,
    })
    const json = JSON.parse(await response.text())
    return { status: response.status, body: json, data: json.data, error: json.error }
  }

  return {
    runtime,
    db,
    caller,
    send,
    call,
    rows,
    first,
    buy,
    openAttempt,
    adjust,
    periodRow,
    periodLedgerCheck,
    notify,
    nextKey,
  }
}

type Helpers = Awaited<ReturnType<typeof setup>>

async function addRoundingPlan(helpers: Helpers) {
  await helpers.db
    .prepare(
      `INSERT INTO billing_plan_version
       (plan_id, plan_version, product, owner_kind, name, currency,
        monthly_price_minor, yearly_price_minor, monthly_credits, ai_revenue_minor)
       VALUES ('work-rounding-test', 1, 'WORK', 'USER', 'Rounding', 'CNY',
               1250, 12500, CAST('5000000000' AS INTEGER), CAST('500' AS INTEGER))`,
    )
    .run()
  await helpers.db
    .prepare(
      `INSERT INTO billing_plan (plan_id, product, owner_kind, sale_status, current_version, updated_at)
       VALUES ('work-rounding-test', 'WORK', 'USER', 'ON_SALE', 1, 0)`,
    )
    .run()
}

test('payment records rounded 0.6% fee once, replays without recharge, and freezes annual revenue basis', async (t) => {
  const helpers = await setup(t)
  const { call, db, first, rows, notify } = helpers
  await addRoundingPlan(helpers)

  const monthly = await call('/api/v1/orders', 201, {
    at: baseTime,
    key: 'round-month-create',
    body: { planId: 'work-rounding-test', interval: 'MONTH' },
  })
  assert.deepEqual(
    [monthly.amountMinor, monthly.monthlyCredits, monthly.aiRevenueMinor],
    ['1250', '5000000000', '500'],
  )
  const paidMonthly = await call('/api/v1/orders/' + monthly.id + '/mock-pay', 200, {
    at: baseTime,
    key: 'round-month-pay',
    body: {},
  })
  assert.equal(paidMonthly.status, 'PAID')
  assert.deepEqual(
    await rows(
      `SELECT external_event_id, event_kind, CAST(amount_minor AS TEXT) AS amount_minor,
              CAST(fee_minor AS TEXT) AS fee_minor
       FROM billing_payment_event WHERE order_id=?`,
      monthly.id,
    ),
    [
      {
        external_event_id: `pay.${monthly.id}`,
        event_kind: 'PAYMENT',
        amount_minor: '1250',
        fee_minor: '8',
      },
    ],
  )
  const payAudit = await first(
    `SELECT details_json FROM billing_audit
     WHERE operation='billing.order.pay' AND target_id=? ORDER BY created_at, id LIMIT 1`,
    monthly.id,
  )
  const payDetails = JSON.parse(String(payAudit?.details_json))
  assert.equal(payDetails.feeMinor, '8')
  assert.equal(payDetails.aiRevenueMinor, '500')
  assert.deepEqual(payDetails.periodRevenueMinor, ['1250'])

  const paymentEvent = {
    eventId: `pay.${monthly.id}`,
    kind: 'PAYMENT',
    paymentId: `mock.${monthly.id}`,
    orderId: monthly.id,
    amountMinor: '1250',
    currency: 'CNY',
  }
  const duplicate = await notify(paymentEvent, baseTime + 1_000)
  assert.equal(duplicate.status, 200)
  assert.deepEqual(duplicate.data, paidMonthly)
  assert.equal(
    await first(
      'SELECT count(*) AS n FROM billing_payment_event WHERE order_id=?',
      monthly.id,
    ).then((row) => row?.n),
    1,
  )
  const alternate = await notify({ ...paymentEvent, eventId: 'alternate-notice' }, baseTime + 2_000)
  assert.equal(alternate.status, 200)
  assert.deepEqual(alternate.data, paidMonthly)
  assert.deepEqual(
    await rows(
      `SELECT external_event_id, CAST(fee_minor AS TEXT) AS fee_minor
       FROM billing_payment_event WHERE order_id=? ORDER BY received_at, external_event_id`,
      monthly.id,
    ),
    [
      { external_event_id: `pay.${monthly.id}`, fee_minor: '8' },
      { external_event_id: 'alternate-notice', fee_minor: '0' },
    ],
  )
  assert.equal(
    await first(
      'SELECT CAST(SUM(fee_minor) AS TEXT) AS total FROM billing_payment_event WHERE order_id=?',
      monthly.id,
    ).then((row) => row?.total),
    '8',
  )
  assert.equal(
    await first(
      'SELECT count(*) AS n FROM billing_credit_period WHERE order_id=?',
      monthly.id,
    ).then((row) => row?.n),
    1,
  )

  const annual = await call('/api/v1/orders', 201, {
    at: baseTime + 1_000,
    key: 'round-year-create',
    body: { planId: 'work-rounding-test', interval: 'YEAR' },
  })
  assert.deepEqual(
    [annual.planVersion, annual.amountMinor, annual.aiRevenueMinor],
    [1, '12500', '500'],
  )
  const createAudit = await first(
    `SELECT details_json FROM billing_audit
     WHERE operation='billing.order.create' AND target_id=?`,
    annual.id,
  )
  const createDetails = JSON.parse(String(createAudit?.details_json))
  assert.deepEqual(createDetails.periodRevenueMinor, [...Array(11).fill('1041'), '1049'])
  assert.equal(
    createDetails.periodRevenueMinor.reduce(
      (sum: bigint, value: string) => sum + BigInt(value),
      0n,
    ),
    12500n,
  )

  await db
    .prepare(
      `INSERT INTO billing_plan_version
       (plan_id, plan_version, product, owner_kind, name, currency,
        monthly_price_minor, yearly_price_minor, monthly_credits, ai_revenue_minor)
       VALUES ('work-rounding-test', 2, 'WORK', 'USER', 'Rounding v2', 'CNY',
               2000, 24000, CAST('8000000000' AS INTEGER), CAST('800' AS INTEGER))`,
    )
    .run()
  await db
    .prepare("UPDATE billing_plan SET current_version=2 WHERE plan_id='work-rounding-test'")
    .run()

  const nextQuote = await call('/api/v1/orders', 201, {
    at: baseTime + 1_500,
    key: 'round-next-create',
    body: { planId: 'work-rounding-test', interval: 'MONTH' },
  })
  assert.deepEqual(
    [nextQuote.planVersion, nextQuote.amountMinor, nextQuote.aiRevenueMinor],
    [2, '2000', '800'],
  )

  const paidAnnual = await call('/api/v1/orders/' + annual.id + '/mock-pay', 200, {
    at: baseTime + 2_000,
    key: 'round-year-pay',
    body: {},
  })
  assert.deepEqual(
    [paidAnnual.planVersion, paidAnnual.amountMinor, paidAnnual.aiRevenueMinor],
    [1, '12500', '500'],
  )
  assert.equal(paidAnnual.status, 'PAID')
  assert.equal(paidAnnual.servicePeriod.startsAt, paidMonthly.servicePeriod.endsAt)
  assert.deepEqual(
    await first(
      `SELECT CAST(amount_minor AS TEXT) AS amount_minor, CAST(fee_minor AS TEXT) AS fee_minor
       FROM billing_payment_event WHERE order_id=? AND event_kind='PAYMENT'`,
      annual.id,
    ),
    { amount_minor: '12500', fee_minor: '75' },
  )
  const annualPayAudit = await first(
    `SELECT details_json FROM billing_audit
     WHERE operation='billing.order.pay' AND target_id=?`,
    annual.id,
  )
  const annualPayDetails = JSON.parse(String(annualPayAudit?.details_json))
  assert.equal(annualPayDetails.aiRevenueMinor, '500')
  assert.equal(annualPayDetails.feeMinor, '75')
  assert.deepEqual(annualPayDetails.periodRevenueMinor, [...Array(11).fill('1041'), '1049'])
  assert.deepEqual(
    await first(
      `SELECT CAST(amount_minor AS TEXT) AS amount_minor,
              CAST(ai_revenue_minor AS TEXT) AS ai_revenue_minor, plan_version
       FROM billing_order WHERE id=?`,
      annual.id,
    ),
    { amount_minor: '12500', ai_revenue_minor: '500', plan_version: 1 },
  )
  const blocked = await helpers.send('/api/v1/orders', {
    at: baseTime + 3_000,
    key: 'round-locked-create',
    body: { planId: 'work-rounding-test', interval: 'MONTH' },
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.error.code, 'RENEWAL_ALREADY_PURCHASED')
})

test('A07 whole future refund keeps strict cutoff, subscription end and ORDER_NOT_REFUNDABLE', async (t) => {
  const helpers = await setup(t)
  const { call, first, rows, notify, buy } = helpers
  const start = Date.UTC(2027, 5, 12, 7, 30)
  const now = Date.UTC(2027, 6, 5, 7, 30)

  const firstOrder = await buy(team, 'work-team-starter', 'MONTH', start, 'a07-first')
  const cutoff = firstOrder.servicePeriod.endsAt
  assert.equal(cutoff, Date.UTC(2027, 6, 12, 7, 30))
  assert.equal(
    await first(
      `SELECT CAST(fee_minor AS TEXT) AS fee_minor FROM billing_payment_event
       WHERE order_id=? AND event_kind='PAYMENT'`,
      firstOrder.id,
    ).then((row) => row?.fee_minor),
    '119',
  )

  const yearly = await call(scoped('/api/v1/orders', team), 201, {
    at: now,
    key: 'a07-year-create',
    body: { planId: 'work-team-starter', interval: 'YEAR' },
  })
  const paidYear = await call(scoped(`/api/v1/orders/${yearly.id}/mock-pay`, team), 200, {
    at: now,
    key: 'a07-year-pay',
    body: {},
  })
  assert.equal(paidYear.status, 'PAID')
  assert.equal(paidYear.servicePeriod.startsAt, cutoff)
  assert.equal(paidYear.amountMinor, '199000')
  assert.equal(
    await first(
      `SELECT CAST(fee_minor AS TEXT) AS fee_minor FROM billing_payment_event
       WHERE order_id=? AND event_kind='PAYMENT'`,
      yearly.id,
    ).then((row) => row?.fee_minor),
    '1194',
  )

  await helpers
    .send(scoped(`/api/v1/orders/${firstOrder.id}/refund`, team), {
      at: now,
      key: 'a07-active-month-refund',
      body: {},
    })
    .then((result) => {
      assert.equal(result.status, 409)
      assert.equal(result.error?.code, 'ORDER_NOT_REFUNDABLE')
    })
  const beforeCutoff = await call(scoped(`/api/v1/orders/${yearly.id}`, team), 200, {
    method: 'GET',
    at: cutoff - 1,
  })
  assert.equal(beforeCutoff.refundable, true)
  const atCutoff = await helpers.send(scoped(`/api/v1/orders/${yearly.id}/refund`, team), {
    at: cutoff,
    key: 'a07-at-cutoff-refund',
    body: {},
  })
  assert.equal(atCutoff.status, 409)
  assert.equal(atCutoff.error?.code, 'ORDER_NOT_REFUNDABLE')

  const refunded = await call(scoped(`/api/v1/orders/${yearly.id}/refund`, team), 200, {
    at: cutoff - 1,
    key: 'a07-refund',
    body: {},
  })
  assert.equal(refunded.status, 'REFUNDED')
  assert.equal(refunded.refundedAt, cutoff - 1)
  assert.equal(refunded.amountMinor, '199000')
  assert.equal(refunded.servicePeriod.startsAt, cutoff)
  assert.equal(refunded.servicePeriod.revokedAt, cutoff - 1)
  assert.ok(refunded.servicePeriod.revokedAt < refunded.servicePeriod.startsAt)
  assert.deepEqual(
    await call(scoped(`/api/v1/orders/${yearly.id}/refund`, team), 200, {
      at: cutoff,
      key: 'a07-refund',
      body: {},
    }),
    refunded,
  )
  const refundEvent = {
    eventId: `refund.${yearly.id}`,
    kind: 'REFUND',
    paymentId: `mock.${yearly.id}`,
    orderId: yearly.id,
    amountMinor: '199000',
    currency: 'CNY',
  }
  const refundNotice = await notify(refundEvent, cutoff)
  assert.equal(refundNotice.status, 200)
  assert.deepEqual(refundNotice.data, refunded)
  assert.deepEqual(
    await rows(
      `SELECT event_kind, CAST(fee_minor AS TEXT) AS fee_minor
       FROM billing_payment_event WHERE order_id=? ORDER BY received_at, external_event_id`,
      yearly.id,
    ),
    [
      { event_kind: 'PAYMENT', fee_minor: '1194' },
      { event_kind: 'REFUND', fee_minor: '0' },
    ],
  )
  const subscription = await call(scoped('/api/v1/subscriptions', team), 200, {
    method: 'GET',
    at: cutoff - 1,
  })
  assert.equal(subscription.paidThroughAt, cutoff)
  assert.equal(subscription.futurePeriod, null)
  assert.equal(subscription.currentPeriod?.orderId, firstOrder.id)
  assert.equal(
    (
      await call(scoped(`/api/v1/orders/${firstOrder.id}`, team), 200, {
        method: 'GET',
        at: cutoff - 1,
      })
    ).status,
    'PAID',
  )
  assert.equal(
    await first(
      'SELECT CAST(available AS TEXT) AS available FROM billing_credit_period WHERE order_id=?',
      firstOrder.id,
    ).then((row) => row?.available),
    '150000000000',
  )
  assert.equal(
    await first('SELECT count(*) AS n FROM billing_credit_period WHERE order_id=?', yearly.id).then(
      (row) => row?.n,
    ),
    0,
  )

  const replacement = await call(scoped('/api/v1/orders', team), 201, {
    at: cutoff - 1,
    key: 'a07-replacement-create',
    body: { planId: 'work-team-starter', interval: 'MONTH' },
  })
  const paidReplacement = await call(
    scoped(`/api/v1/orders/${replacement.id}/mock-pay`, team),
    200,
    { at: cutoff - 1, key: 'a07-replacement-pay', body: {} },
  )
  assert.equal(paidReplacement.servicePeriod.startsAt, cutoff)
  const crossing = await helpers.send(scoped(`/api/v1/orders/${replacement.id}/refund`, team), {
    at: cutoff - 1,
    commitTime: cutoff,
    key: 'a07-replacement-refund',
    body: {},
  })
  assert.equal(crossing.status, 409)
  assert.equal(crossing.error?.code, 'ORDER_NOT_REFUNDABLE')

  const activeOwner = { kind: 'TENANT' as const, id: 'team-active-year' }
  const activeYear = await buy(
    activeOwner,
    'work-team-starter',
    'YEAR',
    cutoff + 1_000,
    'a07-active-year',
  )
  assert.equal(activeYear.servicePeriod.startsAt, cutoff + 1_000)
  const activeYearRefund = await helpers.send(
    scoped(`/api/v1/orders/${activeYear.id}/refund`, activeOwner),
    { at: cutoff + 1_001, key: 'a07-active-year-refund', body: {} },
  )
  assert.equal(activeYearRefund.status, 409)
  assert.equal(activeYearRefund.error?.code, 'ORDER_NOT_REFUNDABLE')
})

test('adjust-refund applies conservation on the active period with thresholds and atomic replay', async (t) => {
  const helpers = await setup(t)
  const { first, rows, buy, openAttempt, adjust, periodRow, periodLedgerCheck } = helpers
  const order = await buy(user, 'work-personal-pro', 'MONTH', baseTime, 'adjust-main')
  const originalPeriod = await first(
    `SELECT id, CAST(consumed AS TEXT) AS consumed FROM billing_credit_period WHERE order_id=?`,
    order.id,
  )
  const periodId = String(originalPeriod?.id)

  await openAttempt({
    referenceId: 'abs-job',
    attemptId: 'attempt-absolute',
    at: baseTime + 10_000,
    holdAmount: '1000000000',
    requested: '1000000000',
  })
  const at = baseTime + 20_000
  const absoluteBody = {
    ...usage(user, 'reconcile-attempt-absolute', at),
    attemptId: 'attempt-absolute',
    reason: 'OVERCHARGE',
    diffUnits: '5000000',
    bugConfirmed: false,
  }
  const before = await periodRow(periodId)
  const absoluteResult = await helpers.send(credits + '/adjust-refund', {
    at,
    key: 'adjust-absolute',
    body: absoluteBody,
  })
  assert.equal(absoluteResult.status, 200, JSON.stringify(absoluteResult.body))
  const absolute = absoluteResult.data
  assert.equal(absolute.disposition, 'REFUNDED')
  assert.equal(absolute.attemptId, 'attempt-absolute')
  assert.equal(absolute.reason, 'OVERCHARGE')
  assert.equal(absolute.month, '2027-01')
  assert.equal(absolute.diffUnits, '5000000')
  assert.equal(absolute.diffBps, 50)
  assert.equal(absolute.originalCreditPeriodId, periodId)
  assert.equal(absolute.appliedCreditPeriodId, periodId)
  assert.equal(absolute.appliedTo, 'ORIGINAL_PERIOD')
  assert.equal(absolute.refundedUnits, '5000000')
  assert.equal(typeof absolute.refundLedgerId, 'string')
  const after = await periodRow(periodId)
  assert.equal(BigInt(after.available) - BigInt(before.available), 5_000_000n)
  assert.equal(BigInt(before.consumed) - BigInt(after.consumed), 5_000_000n)
  assert.equal(after.granted, before.granted)
  assert.equal(after.reserved, before.reserved)
  assert.equal(after.expired, before.expired)

  const ledger = await first(
    `SELECT credit_period_id, kind, CAST(delta_granted AS TEXT) AS delta_granted,
            CAST(delta_available AS TEXT) AS delta_available,
            CAST(delta_reserved AS TEXT) AS delta_reserved,
            CAST(delta_consumed AS TEXT) AS delta_consumed,
            CAST(delta_expired AS TEXT) AS delta_expired,
            reference_id, actor_user_id, calling_service, audit_id
     FROM billing_credit_ledger WHERE id=?`,
    absolute.refundLedgerId,
  )
  assert.deepEqual(
    [
      ledger?.credit_period_id,
      ledger?.kind,
      ledger?.delta_granted,
      ledger?.delta_available,
      ledger?.delta_reserved,
      ledger?.delta_consumed,
      ledger?.delta_expired,
      ledger?.reference_id,
      ledger?.actor_user_id,
      ledger?.calling_service,
    ],
    [
      periodId,
      'ADJUST_REFUND',
      '0',
      '5000000',
      '0',
      '-5000000',
      '0',
      'reconcile-attempt-absolute',
      user.id,
      'work-ai',
    ],
  )
  const audit = await first(
    `SELECT operation, calling_service, actor_user_id, target_id, product, owner_kind,
            owner_id, request_id, details_json, created_at
     FROM billing_audit WHERE id=?`,
    ledger?.audit_id,
  )
  assert.equal(audit?.operation, adjustOperation)
  assert.equal(audit?.target_id, 'attempt-absolute')
  assert.equal(audit?.created_at, at)
  const auditDetails = JSON.parse(String(audit?.details_json))
  assert.match(auditDetails.requestHash, /^[0-9a-f]{64}$/)
  assert.deepEqual(auditDetails.result.data, absolute)
  assert.deepEqual(
    await first(
      `SELECT attempt_id, reason, month, product, owner_kind, owner_id,
              CAST(diff_units AS TEXT) AS diff_units, CAST(diff_bps AS TEXT) AS diff_bps,
              disposition, refund_ledger_id
       FROM billing_reconciliation_diff WHERE attempt_id=? AND reason=?`,
      'attempt-absolute',
      'OVERCHARGE',
    ),
    {
      attempt_id: 'attempt-absolute',
      reason: 'OVERCHARGE',
      month: '2027-01',
      product: 'WORK',
      owner_kind: 'USER',
      owner_id: user.id,
      diff_units: '5000000',
      diff_bps: '50',
      disposition: 'REFUNDED',
      refund_ledger_id: absolute.refundLedgerId,
    },
  )
  assert.deepEqual(
    await first(
      `SELECT operation, response_status, response_json
       FROM billing_idempotency_receipt WHERE idempotency_key='adjust-absolute'`,
    ).then((row) => ({
      operation: row?.operation,
      response_status: row?.response_status,
      data: JSON.parse(String(row?.response_json)).data,
    })),
    { operation: adjustOperation, response_status: 200, data: absolute },
  )

  const counts = async () => ({
    ledger: (await first('SELECT count(*) AS n FROM billing_credit_ledger')).n,
    diff: (await first('SELECT count(*) AS n FROM billing_reconciliation_diff')).n,
    audit: (await first('SELECT count(*) AS n FROM billing_audit')).n,
  })
  const beforeReplay = await counts()
  const replay = await helpers.send(credits + '/adjust-refund', {
    at: at + 10_000,
    key: 'adjust-absolute',
    body: absoluteBody,
  })
  assert.equal(replay.status, 200, JSON.stringify(replay.body))
  assert.deepEqual(replay.data, absolute)
  const alternateKeyReplay = await helpers.send(credits + '/adjust-refund', {
    at: at + 11_000,
    key: 'adjust-absolute-alt',
    body: absoluteBody,
  })
  assert.equal(alternateKeyReplay.status, 200, JSON.stringify(alternateKeyReplay.body))
  assert.deepEqual(alternateKeyReplay.data, absolute)
  assert.deepEqual(await counts(), beforeReplay)
  const sameKeyConflict = await adjust(
    user,
    'attempt-absolute',
    'OVERCHARGE',
    '5000001',
    at,
    'adjust-absolute',
  )
  assert.equal(sameKeyConflict.status, 409)
  assert.equal(sameKeyConflict.error?.code, 'IDEMPOTENCY_CONFLICT')
  const sameAttemptConflict = await adjust(
    user,
    'attempt-absolute',
    'OVERCHARGE',
    '5000001',
    at,
    'adjust-absolute-different',
  )
  assert.equal(sameAttemptConflict.status, 409)
  assert.equal(sameAttemptConflict.error?.code, 'IDEMPOTENCY_CONFLICT')
  await helpers.db
    .prepare("DELETE FROM billing_idempotency_receipt WHERE idempotency_key='adjust-absolute'")
    .run()
  const recovered = await helpers.send(credits + '/adjust-refund', {
    at: at + 12_000,
    key: 'adjust-absolute',
    body: absoluteBody,
  })
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body))
  assert.deepEqual(recovered.data, absolute)
  assert.deepEqual(await counts(), beforeReplay)

  const relativeAt = baseTime + 40_000
  await openAttempt({
    referenceId: 'relative-job',
    attemptId: 'attempt-relative',
    at: relativeAt,
    holdAmount: '100000000',
    requested: '100000000',
  })
  const relativeBefore = await periodRow(periodId)
  const auditOnlyResult = await adjust(
    user,
    'attempt-relative',
    'BELOW_THRESHOLD',
    '999999',
    relativeAt + 1_000,
    'adjust-below',
  )
  assert.equal(auditOnlyResult.status, 200, JSON.stringify(auditOnlyResult.body))
  const auditOnly = auditOnlyResult.data
  assert.deepEqual(
    [
      auditOnly.disposition,
      auditOnly.diffBps,
      auditOnly.refundLedgerId,
      auditOnly.appliedTo,
      auditOnly.appliedCreditPeriodId,
      auditOnly.refundedUnits,
    ],
    ['AUDIT_ONLY', 99, null, null, null, '0'],
  )
  assert.deepEqual(await periodRow(periodId), relativeBefore)
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_credit_ledger
       WHERE kind='ADJUST_REFUND' AND reference_id='reconcile-attempt-relative'`,
    ).then((row) => row?.n),
    0,
  )
  assert.deepEqual(
    await first(
      `SELECT disposition, refund_ledger_id, CAST(diff_bps AS TEXT) AS diff_bps
       FROM billing_reconciliation_diff WHERE attempt_id=? AND reason=?`,
      'attempt-relative',
      'BELOW_THRESHOLD',
    ),
    { disposition: 'AUDIT_ONLY', refund_ledger_id: null, diff_bps: '99' },
  )

  const exactResult = await adjust(
    user,
    'attempt-relative',
    'EXACT_ONE_PERCENT',
    '1000000',
    relativeAt + 2_000,
    'adjust-exact',
  )
  assert.equal(exactResult.status, 200, JSON.stringify(exactResult.body))
  const exact = exactResult.data
  assert.deepEqual(
    [exact.disposition, exact.diffBps, exact.refundedUnits, exact.appliedTo],
    ['REFUNDED', 100, '1000000', 'ORIGINAL_PERIOD'],
  )
  const relativeAfter = await periodRow(periodId)
  assert.equal(BigInt(relativeAfter.available) - BigInt(relativeBefore.available), 1_000_000n)
  assert.equal(BigInt(relativeBefore.consumed) - BigInt(relativeAfter.consumed), 1_000_000n)

  const bugAt = baseTime + 60_000
  await openAttempt({
    referenceId: 'bug-job',
    attemptId: 'attempt-bug',
    at: bugAt,
    holdAmount: '1000000000',
    requested: '1000000000',
  })
  const bugBefore = await periodRow(periodId)
  const bug = await adjust(
    user,
    'attempt-bug',
    'CONFIRMED_BUG',
    '1',
    bugAt + 1_000,
    'adjust-bug',
    {
      bugConfirmed: true,
    },
    200,
  ).then((result) => result.data)
  assert.deepEqual(
    [bug.disposition, bug.diffBps, bug.refundedUnits, bug.appliedTo],
    ['REFUNDED', 0, '1', 'ORIGINAL_PERIOD'],
  )
  const bugAfter = await periodRow(periodId)
  assert.equal(BigInt(bugAfter.available) - BigInt(bugBefore.available), 1n)
  assert.equal(BigInt(bugBefore.consumed) - BigInt(bugAfter.consumed), 1n)

  const zeroAt = baseTime + 70_000
  await openAttempt({
    referenceId: 'zero-job',
    attemptId: 'attempt-zero',
    at: zeroAt,
    holdAmount: '1000000',
    requested: '0',
    procurementOverrides: {
      attribution: 'ZERO_COST',
      usageSource: 'OFFICIAL',
      estimatedInputTokens: '0',
      estimatedOutputTokens: '0',
      inputHitTokens: '0',
      inputMissTokens: '0',
      outputTokens: '0',
      costMicroCny: '0',
    },
  })
  const ledgerCount = await first('SELECT count(*) AS n FROM billing_credit_ledger').then(
    (row) => row?.n,
  )
  for (const [label, diffUnits, extra, status, code] of [
    ['zero-billed', '1', { bugConfirmed: true }, 400, 'INVALID_REQUEST'],
    ['zero-diff', '0', { bugConfirmed: true }, 400, 'INVALID_REQUEST'],
    ['numeric-diff', 5_000_000, {}, 400, 'INVALID_REQUEST'],
    ['negative-diff', '-1', {}, 400, 'INVALID_REQUEST'],
    ['unknown-field', '5000000', { extra: 'x' }, 400, 'INVALID_REQUEST'],
    ['wrong-owner', '5000000', {}, 404, 'NOT_FOUND'],
  ] as const) {
    const owner = label === 'wrong-owner' ? { kind: 'USER' as const, id: 'other-user' } : user
    const result = await adjust(
      owner,
      label === 'wrong-owner' ? 'attempt-absolute' : 'attempt-zero',
      label,
      diffUnits,
      zeroAt + 1_000,
      `adjust-${label}`,
      extra,
    )
    assert.equal(result.status, status, label)
    assert.equal(result.error?.code, code, label)
  }
  assert.equal(
    await first('SELECT count(*) AS n FROM billing_credit_ledger').then((row) => row?.n),
    ledgerCount,
  )
  const missingKey = await helpers.send(credits + '/adjust-refund', {
    at: zeroAt + 2_000,
    body: {
      ...usage(user, 'reconcile-missing', zeroAt + 2_000),
      attemptId: 'attempt-relative',
      reason: 'NO_KEY',
      diffUnits: '5000000',
    },
  })
  assert.equal(missingKey.status, 400)
  assert.equal(missingKey.error?.code, 'INVALID_REQUEST')
  const missingAttempt = await adjust(
    user,
    'attempt-absent',
    'MISSING',
    '5000000',
    zeroAt + 3_000,
    'adjust-missing',
  )
  assert.equal(missingAttempt.status, 404)
  assert.equal(missingAttempt.error?.code, 'NOT_FOUND')
  assert.deepEqual(
    await rows(
      `SELECT CAST(SUM(diff_units) AS TEXT) AS total FROM billing_reconciliation_diff
       WHERE attempt_id='attempt-absolute' AND disposition='REFUNDED'`,
    ),
    [{ total: '5000000' }],
  )
  await periodLedgerCheck()
})

test('adjust-refund enforces cumulative refund ceiling and concurrent duplicate prevention', async (t) => {
  const helpers = await setup(t)
  const { first, rows, buy, openAttempt, adjust, periodRow, periodLedgerCheck, send } = helpers
  await buy(user, 'work-personal-pro', 'MONTH', baseTime, 'cap-main')
  const attemptAt = baseTime + 10_000
  await openAttempt({
    referenceId: 'cap-job',
    attemptId: 'attempt-cap',
    at: attemptAt,
    holdAmount: '100000000',
    requested: '100000000',
  })
  const period = await first(
    `SELECT p.id FROM billing_credit_period p
     JOIN billing_ai_procurement a ON a.credit_period_id=p.id WHERE a.attempt_id='attempt-cap'`,
  )
  const periodId = String(period?.id)
  const initial = await periodRow(periodId)

  const firstRefund = await adjust(
    user,
    'attempt-cap',
    'FIRST',
    '60000000',
    attemptAt + 1_000,
    'adjust-cap-first',
  ).then((result) => result.data)
  assert.deepEqual(
    [firstRefund.disposition, firstRefund.refundedUnits, firstRefund.diffBps],
    ['REFUNDED', '60000000', 6000],
  )
  const secondRefund = await adjust(
    user,
    'attempt-cap',
    'SECOND',
    '40000000',
    attemptAt + 2_000,
    'adjust-cap-second',
  ).then((result) => result.data)
  assert.deepEqual(
    [secondRefund.disposition, secondRefund.refundedUnits, secondRefund.diffBps],
    ['REFUNDED', '100000000', 4000],
  )
  const afterFull = await periodRow(periodId)
  assert.equal(BigInt(afterFull.available) - BigInt(initial.available), 100_000_000n)
  assert.equal(BigInt(initial.consumed) - BigInt(afterFull.consumed), 100_000_000n)
  const diffCountBefore = await first('SELECT count(*) AS n FROM billing_reconciliation_diff').then(
    (row) => row?.n,
  )
  const overCap = await adjust(
    user,
    'attempt-cap',
    'THIRD',
    '1',
    attemptAt + 3_000,
    'adjust-cap-third',
    { bugConfirmed: true },
  )
  assert.equal(overCap.error?.code, 'INVALID_REQUEST')
  assert.equal(
    await first('SELECT count(*) AS n FROM billing_reconciliation_diff').then((row) => row?.n),
    diffCountBefore,
  )
  assert.deepEqual(
    await rows(
      `SELECT CAST(SUM(diff_units) AS TEXT) AS total FROM billing_reconciliation_diff
       WHERE attempt_id='attempt-cap' AND disposition='REFUNDED'`,
    ),
    [{ total: '100000000' }],
  )

  const raceAt = baseTime + 30_000
  await openAttempt({
    referenceId: 'race-job',
    attemptId: 'attempt-race',
    at: raceAt,
    holdAmount: '100000000',
    requested: '100000000',
  })
  const racePeriod = await first(
    `SELECT p.id FROM billing_credit_period p
     JOIN billing_ai_procurement a ON a.credit_period_id=p.id WHERE a.attempt_id='attempt-race'`,
  )
  const raceBefore = await periodRow(String(racePeriod?.id))
  const raceBody = {
    ...usage(user, 'reconcile-attempt-race', raceAt + 1_000),
    attemptId: 'attempt-race',
    reason: 'RACE',
    diffUnits: '5000000',
    bugConfirmed: false,
  }
  const [raceA, raceB] = await Promise.all([
    send(credits + '/adjust-refund', { at: raceAt + 1_000, key: 'adjust-race', body: raceBody }),
    send(credits + '/adjust-refund', { at: raceAt + 1_000, key: 'adjust-race', body: raceBody }),
  ])
  assert.equal(raceA.status, 200, JSON.stringify(raceA.body))
  assert.equal(raceB.status, 200, JSON.stringify(raceB.body))
  assert.deepEqual(raceA.data, raceB.data)
  assert.equal(raceA.data.refundedUnits, '5000000')
  const raceAfter = await periodRow(String(racePeriod?.id))
  assert.equal(BigInt(raceAfter.available) - BigInt(raceBefore.available), 5_000_000n)
  assert.equal(BigInt(raceBefore.consumed) - BigInt(raceAfter.consumed), 5_000_000n)
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_reconciliation_diff
       WHERE attempt_id='attempt-race' AND reason='RACE'`,
    ).then((row) => row?.n),
    1,
  )
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_credit_ledger
       WHERE kind='ADJUST_REFUND' AND reference_id='reconcile-attempt-race'`,
    ).then((row) => row?.n),
    1,
  )
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_idempotency_receipt WHERE idempotency_key='adjust-race'`,
    ).then((row) => row?.n),
    1,
  )

  const [capA, capB] = await Promise.all([
    adjust(user, 'attempt-race', 'CAP_A', '60000000', raceAt + 2_000, 'adjust-cap-a'),
    adjust(user, 'attempt-race', 'CAP_B', '60000000', raceAt + 2_000, 'adjust-cap-b'),
  ])
  assert.deepEqual([capA.status, capB.status].sort(), [200, 400])
  const winner = capA.status === 200 ? capA : capB
  const loser = capA.status === 200 ? capB : capA
  assert.equal(winner.data.disposition, 'REFUNDED')
  assert.equal(winner.data.refundedUnits, '65000000')
  assert.equal(loser.error?.code, 'INVALID_REQUEST')
  assert.deepEqual(
    await rows(
      `SELECT CAST(SUM(diff_units) AS TEXT) AS total, count(*) AS n
       FROM billing_reconciliation_diff
       WHERE attempt_id='attempt-race' AND disposition='REFUNDED'`,
    ),
    [{ total: '65000000', n: 2 }],
  )
  const raceFinal = await periodRow(String(racePeriod?.id))
  assert.equal(BigInt(raceFinal.available) - BigInt(raceBefore.available), 65_000_000n)
  assert.equal(BigInt(raceBefore.consumed) - BigInt(raceFinal.consumed), 65_000_000n)
  await periodLedgerCheck()
})

test('adjust-refund tops up the current period after expiry and reports retryable incomplete without one', async (t) => {
  const helpers = await setup(t)
  const { call, first, buy, openAttempt, adjust, periodRow, periodLedgerCheck, send } = helpers
  const firstOrder = await buy(user, 'work-personal-pro', 'MONTH', baseTime, 'late-main')
  const original = await first(
    `SELECT id, expires_at FROM billing_credit_period WHERE order_id=?`,
    firstOrder.id,
  )
  const originalId = String(original?.id)
  const endsAt = Number(original?.expires_at)
  await openAttempt({
    referenceId: 'late-job',
    attemptId: 'attempt-late',
    at: baseTime + 10_000,
    holdAmount: '100000000',
    requested: '100000000',
  })
  await openAttempt({
    referenceId: 'late-audit-job',
    attemptId: 'attempt-late-audit',
    at: baseTime + 20_000,
    holdAmount: '100000000',
    requested: '100000000',
  })
  const expiredAt = endsAt + 60_000
  const auditOnly = await adjust(
    user,
    'attempt-late-audit',
    'LATE_AUDIT',
    '999999',
    expiredAt,
    'adjust-late-audit',
  ).then((result) => result.data)
  assert.equal(auditOnly.disposition, 'AUDIT_ONLY')
  assert.equal(auditOnly.appliedTo, null)
  assert.equal((await periodRow(originalId)).status, 'EXPIRED')

  const body = {
    ...usage(user, 'reconcile-attempt-late', expiredAt + 1_000),
    attemptId: 'attempt-late',
    reason: 'LATE_REFUND',
    diffUnits: '5000000',
    bugConfirmed: false,
  }
  const incomplete = await send(credits + '/adjust-refund', {
    at: expiredAt + 1_000,
    key: 'adjust-late-retry',
    body,
  })
  assert.equal(incomplete.status, 409)
  assert.equal(incomplete.error?.code, 'ADJUST_REFUND_INCOMPLETE')
  assert.deepEqual(incomplete.data, {
    attemptId: 'attempt-late',
    reason: 'LATE_REFUND',
    month: '2027-01',
    diffUnits: '5000000',
    diffBps: 500,
    disposition: 'REFUNDED',
    originalCreditPeriodId: originalId,
    incomplete: 'NO_ACTIVE_CREDIT_PERIOD',
    retryable: true,
  })
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_reconciliation_diff
       WHERE attempt_id='attempt-late' AND reason='LATE_REFUND'`,
    ).then((row) => row?.n),
    0,
  )
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_credit_ledger
       WHERE kind='ADJUST_REFUND' AND reference_id='reconcile-attempt-late'`,
    ).then((row) => row?.n),
    0,
  )
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_idempotency_receipt WHERE idempotency_key='adjust-late-retry'`,
    ).then((row) => row?.n),
    0,
  )
  const incompleteAudit = await first(
    `SELECT operation, details_json FROM billing_audit
     WHERE operation=? AND target_id='attempt-late'`,
    incompleteOperation,
  )
  assert.equal(incompleteAudit?.operation, incompleteOperation)
  const incompleteDetails = JSON.parse(String(incompleteAudit?.details_json))
  assert.equal(incompleteDetails.incomplete, 'NO_ACTIVE_CREDIT_PERIOD')
  assert.equal(incompleteDetails.diffUnits, '5000000')
  assert.match(incompleteDetails.requestHash, /^[0-9a-f]{64}$/)

  const newAt = endsAt + 120_000
  const renewal = await buy(user, 'work-personal-pro', 'MONTH', newAt, 'late-renew')
  const current = await first(`SELECT id FROM billing_credit_period WHERE order_id=?`, renewal.id)
  const currentId = String(current?.id)
  const currentBefore = await periodRow(currentId)
  const retried = await call(credits + '/adjust-refund', 200, {
    at: newAt + 1_000,
    key: 'adjust-late-retry',
    body,
  })
  assert.equal(retried.disposition, 'REFUNDED')
  assert.equal(retried.attemptId, 'attempt-late')
  assert.equal(retried.originalCreditPeriodId, originalId)
  assert.equal(retried.appliedCreditPeriodId, currentId)
  assert.equal(retried.appliedTo, 'CURRENT_PERIOD')
  assert.equal(retried.refundedUnits, '5000000')
  assert.equal(retried.diffBps, 500)
  const currentAfter = await periodRow(currentId)
  assert.equal(BigInt(currentAfter.granted) - BigInt(currentBefore.granted), 5_000_000n)
  assert.equal(BigInt(currentAfter.available) - BigInt(currentBefore.available), 5_000_000n)
  assert.equal(currentAfter.consumed, currentBefore.consumed)
  assert.equal(currentAfter.reserved, currentBefore.reserved)
  assert.deepEqual(
    await first(
      `SELECT credit_period_id, kind, CAST(delta_granted AS TEXT) AS delta_granted,
              CAST(delta_available AS TEXT) AS delta_available,
              CAST(delta_consumed AS TEXT) AS delta_consumed
       FROM billing_credit_ledger WHERE id=?`,
      retried.refundLedgerId,
    ),
    {
      credit_period_id: currentId,
      kind: 'ADJUST_REFUND',
      delta_granted: '5000000',
      delta_available: '5000000',
      delta_consumed: '0',
    },
  )
  assert.deepEqual(
    await first(
      `SELECT CAST(diff_units AS TEXT) AS diff_units, CAST(diff_bps AS TEXT) AS diff_bps,
              disposition, refund_ledger_id, month
       FROM billing_reconciliation_diff WHERE attempt_id='attempt-late' AND reason='LATE_REFUND'`,
    ),
    {
      diff_units: '5000000',
      diff_bps: '500',
      disposition: 'REFUNDED',
      refund_ledger_id: retried.refundLedgerId,
      month: '2027-01',
    },
  )
  const completedAudit = await first(
    `SELECT count(*) AS n FROM billing_audit WHERE operation=? AND target_id='attempt-late'`,
    adjustOperation,
  )
  assert.equal(completedAudit?.n, 1)
  assert.equal(
    await first(
      `SELECT count(*) AS n FROM billing_audit WHERE operation=? AND target_id='attempt-late'`,
      incompleteOperation,
    ).then((row) => row?.n),
    1,
  )
  await periodLedgerCheck()
})
