import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const credits = '/internal/v1/credits'
const owner = { kind: 'USER', id: 'ai-user' }
const baseTime = Date.UTC(2027, 0, 1)
const granted = '50000000000'

type SendOptions = {
  method?: 'GET' | 'POST'
  at?: number
  body?: unknown
  key?: string
  headers?: Record<string, string>
}

type JsonResult = { status: number; body: any; data: any; error: any }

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

  async function send(path: string, options: SendOptions = {}): Promise<JsonResult> {
    const { method = 'POST', at = baseTime, body, key, headers = {} } = options
    const internal = path.startsWith(credits)
    const response = await caller.fetch(origin + path, {
      method,
      headers: {
        'X-Molis-Internal-Secret': secret,
        'X-Test-Now': String(at),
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

  async function buy(at = baseTime) {
    const order = await call('/api/v1/orders', 201, {
      at,
      key: 'buy-order',
      body: { planId: 'work-personal-pro', interval: 'MONTH' },
    })
    await call('/api/v1/orders/' + order.id + '/mock-pay', 200, {
      at,
      key: 'buy-pay',
      body: {},
    })
    return order
  }

  async function rows(sql: string, ...values: unknown[]) {
    const statement = values.length ? db.prepare(sql).bind(...values) : db.prepare(sql)
    return (await statement.all()).results
  }

  async function first(sql: string, ...values: unknown[]) {
    const statement = values.length ? db.prepare(sql).bind(...values) : db.prepare(sql)
    return statement.first()
  }

  return { db, send, call, buy, rows, first }
}

function usage(referenceId: string, occurredAt: number, overrides: Record<string, unknown> = {}) {
  return {
    callingService: 'work-ai',
    actorUserId: owner.id,
    product: 'WORK',
    owner,
    referenceId,
    occurredAt,
    ...overrides,
  }
}

function procurement(attemptId: string, at: number, overrides: Record<string, unknown> = {}) {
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
    occurredAt: at,
    ...overrides,
  }
}

function capBody(
  referenceId: string,
  at: number,
  requestedUnits: string,
  record: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    ...usage(referenceId, at),
    mode: 'CAP_TO_HOLD',
    requestedUnits,
    procurement: record,
    ...overrides,
  }
}

async function periodLedgerCheck(helpers: Awaited<ReturnType<typeof setup>>) {
  const [period] = await helpers.rows(
    `SELECT CAST(granted AS TEXT) AS granted, CAST(available AS TEXT) AS available,
            CAST(reserved AS TEXT) AS reserved, CAST(consumed AS TEXT) AS consumed,
            CAST(expired AS TEXT) AS expired
     FROM billing_credit_period`,
  )
  const [ledger] = await helpers.rows(
    `SELECT CAST(SUM(delta_granted) AS TEXT) AS granted, CAST(SUM(delta_available) AS TEXT) AS available,
            CAST(SUM(delta_reserved) AS TEXT) AS reserved, CAST(SUM(delta_consumed) AS TEXT) AS consumed,
            CAST(SUM(delta_expired) AS TEXT) AS expired
     FROM billing_credit_ledger`,
  )
  assert.deepEqual(ledger, period)
  assert.equal(
    BigInt(period.granted),
    BigInt(period.available) +
      BigInt(period.reserved) +
      BigInt(period.consumed) +
      BigInt(period.expired),
  )
  return period
}

test('hold returns remainingAvailable, abusePolicy, 180s default TTL and 402 available', async (t) => {
  const helpers = await setup(t)
  const { call, send, buy, first } = helpers
  await buy()
  const at = baseTime
  const body = { ...usage('ttl', at), amount: '200000000' }
  const held = await call(credits + '/holds', 201, { at, key: 'hold-ttl', body })
  assert.equal(held.hold.expiresAt, at + 180_000)
  assert.equal(held.hold.renewCount, 0)
  assert.deepEqual(
    [
      held.hold.amount,
      held.hold.reserved,
      held.hold.settled,
      held.hold.released,
      held.hold.expired,
    ],
    ['200000000', '200000000', '0', '0', '0'],
  )
  assert.equal(held.remainingAvailable, '49800000000')
  assert.equal(held.abusePolicy, 'NORMAL')
  assert.deepEqual(await call(credits + '/holds', 201, { at, key: 'hold-ttl', body }), held)

  const short = await call(credits + '/holds', 201, {
    at,
    key: 'hold-short',
    body: { ...usage('short', at), amount: '1', expiresAt: at + 10_000 },
  })
  assert.equal(short.hold.expiresAt, at + 10_000)
  assert.equal(short.remainingAvailable, '49799999999')

  const failed = await send(credits + '/holds', {
    at,
    key: 'hold-too-much',
    body: { ...usage('too-much', at), amount: '60000000000' },
  })
  assert.equal(failed.status, 402)
  assert.equal(failed.error.code, 'INSUFFICIENT_CREDITS')
  assert.equal(failed.data.available, '49799999999')
  assert.deepEqual(
    await first("SELECT count(*) AS n FROM billing_credit_hold WHERE reference_id='too-much'"),
    { n: 0 },
  )

  const future = await call(credits + '/holds', 201, {
    at,
    key: 'hold-future-ok',
    body: { ...usage('future-ok', at + 5_000), amount: '1' },
  })
  assert.equal(future.hold.amount, '1')
  assert.equal(future.remainingAvailable, '49799999998')
  const rejected = await send(credits + '/holds', {
    at,
    key: 'hold-future-bad',
    body: { ...usage('future-bad', at + 5_001), amount: '1' },
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.error.code, 'INVALID_REQUEST')
})

test('renewal uses sequential keys, rolling 180s expiry, 900s cap and strict boundaries', async (t) => {
  const helpers = await setup(t)
  const { call, send, buy, first: firstRow } = helpers
  await buy()
  const t0 = baseTime
  const open = (referenceId: string, at: number, amount = '1') =>
    call(credits + '/holds', 201, {
      at,
      key: 'hold-' + referenceId,
      body: { ...usage(referenceId, at), amount },
    })

  const edge = await open('renew-edge', t0)
  const edgePath = credits + '/holds/' + edge.hold.id + '/renew'
  const edgeRenew = await call(edgePath, 200, {
    at: t0 + 179_999,
    key: 'renew-edge.renew.1',
    body: usage('renew-edge', t0 + 179_999),
  })
  assert.equal(edgeRenew.hold.expiresAt, t0 + 359_999)
  assert.equal(edgeRenew.hold.renewCount, 1)

  const tolerance = await open('renew-tolerance', t0)
  const tolerancePath = credits + '/holds/' + tolerance.hold.id + '/renew'
  await call(tolerancePath, 200, {
    at: t0,
    key: 'renew-tolerance.renew.1',
    body: usage('renew-tolerance', t0 + 5_000),
  })
  const tooFar = await send(tolerancePath, {
    at: t0,
    key: 'renew-tolerance.renew.2',
    body: usage('renew-tolerance', t0 + 5_001),
  })
  assert.equal(tooFar.status, 400)
  assert.equal(tooFar.error.code, 'INVALID_REQUEST')

  const exact = await open('renew-exact', t0)
  const exactPath = credits + '/holds/' + exact.hold.id + '/renew'
  const expired = await send(exactPath, {
    at: t0 + 180_000,
    key: 'renew-exact.renew.1',
    body: usage('renew-exact', t0 + 180_000),
  })
  assert.equal(expired.status, 409)
  assert.equal(expired.error.code, 'VERSION_CONFLICT')

  const created = t0 + 200_000
  const main = await open('renew-job', created, '1000000')
  const path = credits + '/holds/' + main.hold.id + '/renew'
  const firstAt = created + 60_000
  const firstBody = usage('renew-job', firstAt)
  const first = await call(path, 200, {
    at: firstAt,
    key: 'renew-job.renew.1',
    body: firstBody,
  })
  assert.equal(first.hold.expiresAt, created + 240_000)
  assert.equal(first.hold.renewCount, 1)
  assert.deepEqual(first.settledSegments, [])
  assert.deepEqual(
    await call(path, 200, {
      at: firstAt + 10_000,
      key: 'renew-job.renew.1',
      body: firstBody,
    }),
    first,
  )
  for (const key of ['other.renew.2', 'renew-job.renew.02', 'renew-job.renew.'])
    for (const at of [firstAt, firstAt + 1]) {
      const bad = await send(path, { at, key, body: usage('renew-job', at) })
      assert.equal(bad.status, 400)
      assert.equal(bad.error.code, 'INVALID_REQUEST')
    }
  const conflict = await send(path, {
    at: firstAt + 1,
    key: 'renew-job.renew.1',
    body: usage('renew-job', firstAt + 1),
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT')
  const outOfOrder = await send(path, {
    at: firstAt + 1,
    key: 'renew-job.renew.3',
    body: usage('renew-job', firstAt + 1),
  })
  assert.equal(outOfOrder.status, 409)
  assert.equal(outOfOrder.error.code, 'VERSION_CONFLICT')

  for (let sequence = 2; sequence <= 14; sequence++) {
    const at = created + 60_000 * sequence
    const result = await call(path, 200, {
      at,
      key: `renew-job.renew.${sequence}`,
      body: usage('renew-job', at),
    })
    assert.equal(result.hold.renewCount, sequence)
    assert.equal(result.hold.expiresAt, Math.min(at + 180_000, created + 900_000))
  }
  assert.deepEqual(
    await firstRow(
      'SELECT renew_count, expires_at, status FROM billing_credit_hold WHERE id=?',
      main.hold.id,
    ),
    { renew_count: 14, expires_at: created + 900_000, status: 'OPEN' },
  )
  const pastCap = await send(path, {
    at: created + 900_000,
    key: 'renew-job.renew.15',
    body: usage('renew-job', created + 900_000),
  })
  assert.equal(pastCap.status, 409)
  assert.equal(pastCap.error.code, 'VERSION_CONFLICT')
  assert.equal(
    await firstRow('SELECT status FROM billing_credit_hold WHERE id=?', main.hold.id).then(
      (row) => row.status,
    ),
    'EXPIRED',
  )
})

test('CAP_TO_HOLD settles atomically, caps usage, records procurement and replays', async (t) => {
  const helpers = await setup(t)
  const { call, send, buy, db, rows, first } = helpers
  await buy()
  const heldAt = baseTime
  const settleAt = baseTime + 30_000
  const held = await call(credits + '/holds', 201, {
    at: heldAt,
    key: 'hold-cap',
    body: { ...usage('cap-job', heldAt), amount: '200000000' },
  })
  const route = credits + '/holds/' + held.hold.id + '/settle'
  const record = procurement('attempt-1', settleAt)
  const body = capBody('cap-job', settleAt, '141680000', record)
  const settled = await call(route, 200, { at: settleAt, key: 'settle-cap-1', body })
  assert.deepEqual(
    [
      settled.hold.status,
      settled.hold.amount,
      settled.hold.reserved,
      settled.hold.settled,
      settled.hold.released,
      settled.hold.expired,
      settled.hold.expiresAt,
    ],
    ['CLOSED', '200000000', '0', '141680000', '58320000', '0', heldAt + 180_000],
  )
  assert.equal(settled.settledSegments.length, 1)
  assert.deepEqual(
    [settled.settledSegments[0].occurredAt, settled.settledSegments[0].amount],
    [settleAt, '141680000'],
  )
  assert.ok(settled.settledSegments[0].ledgerId)
  assert.deepEqual(
    [
      settled.procurement.attemptId,
      settled.procurement.reservedUnits,
      settled.procurement.billedUnits,
      settled.procurement.releasedUnits,
      settled.procurement.costMicroCny,
      settled.procurement.attribution,
      settled.procurement.usageSource,
    ],
    ['attempt-1', '200000000', '141680000', '58320000', '123200', 'USER', 'OFFICIAL'],
  )
  const period = await periodLedgerCheck(helpers)
  assert.deepEqual(period, {
    granted,
    available: '49858320000',
    reserved: '0',
    consumed: '141680000',
    expired: '0',
  })
  assert.deepEqual(
    await rows(
      'SELECT status, CAST(reserved AS TEXT) AS reserved, CAST(settled AS TEXT) AS settled, CAST(released AS TEXT) AS released FROM billing_credit_hold WHERE id=?',
      held.hold.id,
    ),
    [{ status: 'CLOSED', reserved: '0', settled: '141680000', released: '58320000' }],
  )
  assert.deepEqual(
    await rows(
      `SELECT kind, CAST(delta_available AS TEXT) AS delta_available,
              CAST(delta_reserved AS TEXT) AS delta_reserved,
              CAST(delta_consumed AS TEXT) AS delta_consumed
       FROM billing_credit_ledger WHERE hold_id=? ORDER BY kind`,
      held.hold.id,
    ),
    [
      {
        kind: 'HOLD',
        delta_available: '-200000000',
        delta_reserved: '200000000',
        delta_consumed: '0',
      },
      {
        kind: 'RELEASE',
        delta_available: '58320000',
        delta_reserved: '-58320000',
        delta_consumed: '0',
      },
      {
        kind: 'SETTLE',
        delta_available: '0',
        delta_reserved: '-141680000',
        delta_consumed: '141680000',
      },
    ],
  )
  const procurementRow = await first(
    `SELECT attempt_id, hold_id, credit_period_id, order_id, actor_user_id, prompt_id, provider, model,
            pricing_version, usage_source, attribution,
            CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
            CAST(estimated_output_tokens AS TEXT) AS estimated_output_tokens,
            CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
            CAST(input_miss_tokens AS TEXT) AS input_miss_tokens,
            CAST(output_tokens AS TEXT) AS output_tokens,
            CAST(reserved_units AS TEXT) AS reserved_units,
            CAST(billed_units AS TEXT) AS billed_units,
            CAST(released_units AS TEXT) AS released_units,
            CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
            CAST(hold_overrun_micro_cny AS TEXT) AS hold_overrun_micro_cny,
            CAST(abort_risk_micro_cny AS TEXT) AS abort_risk_micro_cny
     FROM billing_ai_procurement WHERE attempt_id='attempt-1'`,
  )
  assert.deepEqual(
    [
      procurementRow.attempt_id,
      procurementRow.hold_id,
      procurementRow.actor_user_id,
      procurementRow.prompt_id,
      procurementRow.provider,
      procurementRow.model,
      procurementRow.pricing_version,
      procurementRow.usage_source,
      procurementRow.attribution,
      procurementRow.estimated_input_tokens,
      procurementRow.estimated_output_tokens,
      procurementRow.input_hit_tokens,
      procurementRow.input_miss_tokens,
      procurementRow.output_tokens,
      procurementRow.reserved_units,
      procurementRow.billed_units,
      procurementRow.released_units,
      procurementRow.cost_micro_cny,
      procurementRow.hold_overrun_micro_cny,
      procurementRow.abort_risk_micro_cny,
    ],
    [
      'attempt-1',
      held.hold.id,
      owner.id,
      'general.chat',
      'deepseek',
      'molis/deepseek-flash',
      'v2026.12',
      'OFFICIAL',
      'USER',
      '100000',
      '10000',
      '80000',
      '20000',
      '10000',
      '200000000',
      '141680000',
      '58320000',
      '123200',
      '0',
      '0',
    ],
  )
  assert.equal(procurementRow.credit_period_id, held.hold.creditPeriodId)
  assert.equal(
    procurementRow.order_id,
    (await first('SELECT order_id FROM billing_credit_period')).order_id,
  )
  const auditRow = await first(
    `SELECT operation, details_json, created_at FROM billing_audit
     WHERE target_id=? AND operation='billing.credit.settle'`,
    held.hold.id,
  )
  const details = JSON.parse(auditRow.details_json)
  assert.equal(auditRow.created_at, settleAt)
  assert.match(details.requestHash, /^[0-9a-f]{64}$/)
  assert.equal(details.result.data.hold.settled, '141680000')
  assert.equal(details.result.data.procurement.billedUnits, '141680000')
  const receiptRow = await first(
    "SELECT operation, response_status, response_json FROM billing_idempotency_receipt WHERE idempotency_key='settle-cap-1'",
  )
  assert.equal(receiptRow.operation, 'billing.credit.settle')
  assert.equal(receiptRow.response_status, 200)
  assert.deepEqual(JSON.parse(receiptRow.response_json).data, settled)

  const counts = async () => ({
    ledger: (await first('SELECT count(*) AS n FROM billing_credit_ledger')).n,
    procurement: (await first('SELECT count(*) AS n FROM billing_ai_procurement')).n,
    audit: (await first('SELECT count(*) AS n FROM billing_audit')).n,
  })
  const before = await counts()
  assert.deepEqual(
    await call(route, 200, { at: settleAt + 1_000, key: 'settle-cap-1', body }),
    settled,
  )
  assert.deepEqual(await call(route, 200, { at: settleAt, key: 'settle-cap-dup', body }), settled)
  assert.deepEqual(await counts(), before)
  for (const [key, requestedUnits] of [
    ['settle-cap-1', '141680001'],
    ['settle-cap-attempt-conflict', '141680001'],
  ]) {
    const conflict = await send(route, {
      at: settleAt,
      key,
      body: capBody('cap-job', settleAt, requestedUnits, procurement('attempt-1', settleAt)),
    })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT')
  }
  assert.equal((await first('SELECT count(*) AS n FROM billing_ai_procurement')).n, 1)
})

test('CAP_TO_HOLD caps overruns, supports zero fee and platform faults without extra debit', async (t) => {
  const helpers = await setup(t)
  const { call, buy, rows } = helpers
  await buy()
  const at = baseTime + 10_000

  const overrunHold = await call(credits + '/holds', 201, {
    at,
    key: 'hold-overrun',
    body: { ...usage('overrun-job', at), amount: '100000000' },
  })
  const overrun = await call(credits + '/holds/' + overrunHold.hold.id + '/settle', 200, {
    at,
    key: 'settle-overrun',
    body: capBody(
      'overrun-job',
      at,
      '345000000',
      procurement('attempt-overrun', at, {
        attribution: 'HOLD_OVERRUN',
        inputMissTokens: '108400',
        costMicroCny: '300000',
        holdOverrunMicroCny: '213044',
      }),
    ),
  })
  assert.deepEqual(
    [overrun.hold.status, overrun.hold.settled, overrun.hold.released],
    ['CLOSED', '100000000', '0'],
  )
  assert.deepEqual(
    [
      overrun.procurement.reservedUnits,
      overrun.procurement.billedUnits,
      overrun.procurement.releasedUnits,
      overrun.procurement.attribution,
      overrun.procurement.holdOverrunMicroCny,
    ],
    ['100000000', '100000000', '0', 'HOLD_OVERRUN', '213044'],
  )
  assert.deepEqual(
    await rows(
      'SELECT kind FROM billing_credit_ledger WHERE hold_id=? ORDER BY kind',
      overrunHold.hold.id,
    ),
    [{ kind: 'HOLD' }, { kind: 'SETTLE' }],
  )

  const zeroHold = await call(credits + '/holds', 201, {
    at,
    key: 'hold-zero',
    body: { ...usage('zero-job', at), amount: '50000000' },
  })
  const zero = await call(credits + '/holds/' + zeroHold.hold.id + '/settle', 200, {
    at,
    key: 'settle-zero',
    body: capBody(
      'zero-job',
      at,
      '0',
      procurement('attempt-zero', at, {
        attribution: 'ZERO_COST',
        usageSource: 'OFFICIAL',
        estimatedInputTokens: '0',
        estimatedOutputTokens: '0',
        inputHitTokens: '0',
        inputMissTokens: '0',
        outputTokens: '0',
        costMicroCny: '0',
      }),
    ),
  })
  assert.deepEqual(
    [zero.hold.status, zero.hold.settled, zero.hold.released],
    ['CLOSED', '0', '50000000'],
  )
  assert.deepEqual(zero.settledSegments, [])
  assert.deepEqual(
    [
      zero.procurement.billedUnits,
      zero.procurement.releasedUnits,
      zero.procurement.attribution,
      zero.procurement.costMicroCny,
    ],
    ['0', '50000000', 'ZERO_COST', '0'],
  )
  assert.deepEqual(
    await rows(
      'SELECT kind FROM billing_credit_ledger WHERE hold_id=? ORDER BY kind',
      zeroHold.hold.id,
    ),
    [{ kind: 'HOLD' }, { kind: 'RELEASE' }],
  )

  const faultHold = await call(credits + '/holds', 201, {
    at,
    key: 'hold-fault',
    body: { ...usage('fault-job', at), amount: '70000000' },
  })
  const fault = await call(credits + '/holds/' + faultHold.hold.id + '/settle', 200, {
    at,
    key: 'settle-fault',
    body: capBody(
      'fault-job',
      at,
      '0',
      procurement('attempt-fault', at, {
        attribution: 'PLATFORM_FAULT',
        usageSource: 'ZERO',
        estimatedInputTokens: '0',
        estimatedOutputTokens: '0',
        inputHitTokens: '0',
        inputMissTokens: '0',
        outputTokens: '0',
        costMicroCny: '5000',
        abortRiskMicroCny: '999999',
        faultReason: 'UPSTREAM_TIMEOUT',
        upstreamRequestId: null,
      }),
    ),
  })
  assert.deepEqual(
    [fault.hold.status, fault.hold.settled, fault.hold.released],
    ['CLOSED', '0', '70000000'],
  )
  assert.deepEqual(
    [
      fault.procurement.attribution,
      fault.procurement.usageSource,
      fault.procurement.billedUnits,
      fault.procurement.releasedUnits,
      fault.procurement.costMicroCny,
      fault.procurement.faultReason,
    ],
    ['PLATFORM_FAULT', 'ZERO', '0', '70000000', '5000', 'UPSTREAM_TIMEOUT'],
  )
  assert.deepEqual(await rows('SELECT id FROM billing_abuse_state'), [])
  const period = await periodLedgerCheck(helpers)
  assert.deepEqual(period, {
    granted,
    available: '49900000000',
    reserved: '0',
    consumed: '100000000',
    expired: '0',
  })
})

test('concurrent renew/settle, response-loss recovery and expired late results', async (t) => {
  const helpers = await setup(t)
  const { call, send, buy, rows, first, db } = helpers
  await buy()
  const t0 = baseTime
  const raceHold = await call(credits + '/holds', 201, {
    at: t0,
    key: 'hold-race',
    body: { ...usage('race-job', t0), amount: '300000000' },
  })
  const expiredHold = await call(credits + '/holds', 201, {
    at: t0,
    key: 'hold-expired',
    body: { ...usage('expire-job', t0), amount: '400000000' },
  })
  const raceAt = t0 + 60_000
  const raceBody = capBody('race-job', raceAt, '141680000', procurement('attempt-race', raceAt))
  const [renewResult, settleResult] = await Promise.all([
    send(credits + '/holds/' + raceHold.hold.id + '/renew', {
      at: raceAt,
      key: 'race-job.renew.1',
      body: usage('race-job', raceAt),
    }),
    send(credits + '/holds/' + raceHold.hold.id + '/settle', {
      at: raceAt,
      key: 'settle-race',
      body: raceBody,
    }),
  ])
  assert.equal(settleResult.status, 200, JSON.stringify(settleResult.body))
  assert.ok([200, 409].includes(renewResult.status))
  if (renewResult.status === 409) assert.equal(renewResult.error.code, 'VERSION_CONFLICT')
  else {
    assert.equal(renewResult.data.hold.renewCount, 1)
    assert.ok(renewResult.data.hold.expiresAt > t0 + 180_000)
  }
  assert.equal(settleResult.data.hold.status, 'CLOSED')
  const raceRow = await first(
    `SELECT status, CAST(amount AS TEXT) AS amount, CAST(reserved AS TEXT) AS reserved,
            CAST(settled AS TEXT) AS settled, CAST(released AS TEXT) AS released, renew_count
     FROM billing_credit_hold WHERE id=?`,
    raceHold.hold.id,
  )
  assert.equal(raceRow.status, 'CLOSED')
  assert.equal(raceRow.reserved, '0')
  assert.equal(BigInt(raceRow.settled) + BigInt(raceRow.released), BigInt(raceRow.amount))
  assert.ok([0, 1].includes(raceRow.renew_count))
  assert.equal(
    (
      await first(
        "SELECT count(*) AS n FROM billing_ai_procurement WHERE attempt_id='attempt-race'",
      )
    ).n,
    1,
  )

  const beforeLoss = await rows('SELECT count(*) AS n FROM billing_credit_ledger')
  await db
    .prepare("DELETE FROM billing_idempotency_receipt WHERE idempotency_key='settle-race'")
    .run()
  assert.deepEqual(
    await call(credits + '/holds/' + raceHold.hold.id + '/settle', 200, {
      at: raceAt + 1_000,
      key: 'settle-race',
      body: raceBody,
    }),
    settleResult.data,
  )
  assert.deepEqual(await rows('SELECT count(*) AS n FROM billing_credit_ledger'), beforeLoss)
  assert.equal(
    (
      await first(
        "SELECT count(*) AS n FROM billing_ai_procurement WHERE attempt_id='attempt-race'",
      )
    ).n,
    1,
  )

  const expireAt = t0 + 200_000
  const lateExpired = await call(credits + '/holds/' + expiredHold.hold.id + '/settle', 200, {
    at: expireAt,
    key: 'settle-late-expired',
    body: capBody(
      'expire-job',
      expireAt,
      '141680000',
      procurement('attempt-late-expired', expireAt),
    ),
  })
  assert.equal(lateExpired.reconciled, true)
  assert.equal(lateExpired.reconciliationReason, 'HOLD_EXPIRED')
  assert.equal(lateExpired.hold.status, 'EXPIRED')
  assert.deepEqual(
    [lateExpired.hold.reserved, lateExpired.hold.settled, lateExpired.hold.released],
    ['0', '0', '400000000'],
  )
  assert.deepEqual(lateExpired.settledSegments, [])
  assert.equal(lateExpired.procurement, null)
  assert.equal(
    (
      await first(
        "SELECT count(*) AS n FROM billing_ai_procurement WHERE attempt_id='attempt-late-expired'",
      )
    ).n,
    0,
  )
  const expiredAudit = await first(
    `SELECT operation, details_json FROM billing_audit
     WHERE target_id=? AND operation='billing.credit.settle.reconciled'`,
    expiredHold.hold.id,
  )
  const expiredDetails = JSON.parse(expiredAudit.details_json)
  assert.equal(expiredDetails.reconciliation.procurement.terminationReason, 'NORMAL_COMPLETE')
  assert.equal(expiredDetails.reconciliation.reason, 'HOLD_EXPIRED')
  assert.equal(expiredDetails.reconciliation.requestedUnits, '141680000')
  const ledgerAfterExpire = await rows('SELECT count(*) AS n FROM billing_credit_ledger')
  assert.deepEqual(
    await call(credits + '/holds/' + expiredHold.hold.id + '/settle', 200, {
      at: expireAt + 1_000,
      key: 'settle-late-expired',
      body: capBody(
        'expire-job',
        expireAt,
        '141680000',
        procurement('attempt-late-expired', expireAt),
      ),
    }),
    lateExpired,
  )
  assert.deepEqual(await rows('SELECT count(*) AS n FROM billing_credit_ledger'), ledgerAfterExpire)
  const secondLate = await call(credits + '/holds/' + expiredHold.hold.id + '/settle', 200, {
    at: expireAt + 2_000,
    key: 'settle-late-expired-2',
    body: capBody(
      'expire-job',
      expireAt,
      '141680000',
      procurement('attempt-late-expired-2', expireAt),
    ),
  })
  assert.equal(secondLate.reconciled, true)
  assert.equal(secondLate.reconciliationReason, 'HOLD_EXPIRED')
  assert.equal(
    (
      await first(
        "SELECT count(*) AS n FROM billing_ai_procurement WHERE attempt_id LIKE 'attempt-late-expired%'",
      )
    ).n,
    0,
  )

  const lateClosed = await call(credits + '/holds/' + raceHold.hold.id + '/settle', 200, {
    at: raceAt + 2_000,
    key: 'settle-late-closed',
    body: capBody(
      'race-job',
      raceAt + 2_000,
      '50000000',
      procurement('attempt-late-closed', raceAt + 2_000),
    ),
  })
  assert.equal(lateClosed.reconciled, true)
  assert.equal(lateClosed.reconciliationReason, 'HOLD_CLOSED')
  assert.equal(lateClosed.hold.status, 'CLOSED')
  assert.deepEqual(
    [lateClosed.hold.settled, lateClosed.hold.released],
    [settleResult.data.hold.settled, settleResult.data.hold.released],
  )
  assert.equal(lateClosed.procurement, null)
  assert.equal(
    (
      await first(
        "SELECT count(*) AS n FROM billing_ai_procurement WHERE attempt_id='attempt-late-closed'",
      )
    ).n,
    0,
  )
  const period = await periodLedgerCheck(helpers)
  assert.deepEqual(period, {
    granted,
    available: '49858320000',
    reserved: '0',
    consumed: '141680000',
    expired: '0',
  })
})

async function settleAbortSeries(
  helpers: Awaited<ReturnType<typeof setup>>,
  start: number,
  events: Array<{ kind: 'abort' | 'normal' | 'fault'; risk?: string }>,
) {
  const { call, rows, first } = helpers
  for (const [index, event] of events.entries()) {
    const at = start + index * 1_000
    const referenceId = `series-${start}-${index}`
    const hold = await call(credits + '/holds', 201, {
      at,
      key: `hold-${referenceId}`,
      body: { ...usage(referenceId, at), amount: '100000000' },
    })
    const record =
      event.kind === 'fault'
        ? procurement(`attempt-${referenceId}`, at, {
            terminationReason: 'PLATFORM_FAULT',
            attribution: 'PLATFORM_FAULT',
            usageSource: 'ZERO',
            estimatedInputTokens: '0',
            estimatedOutputTokens: '0',
            inputHitTokens: '0',
            inputMissTokens: '0',
            outputTokens: '0',
            costMicroCny: '5000',
            abortRiskMicroCny: event.risk ?? '0',
            faultReason: 'UPSTREAM_TIMEOUT',
          })
        : procurement(`attempt-${referenceId}`, at, {
            terminationReason: event.kind === 'abort' ? 'USER_ABORT' : 'NORMAL_COMPLETE',
            usageSource: event.kind === 'abort' ? 'PARTIAL_OFFICIAL' : 'OFFICIAL',
            usageEvidence: event.kind === 'abort' ? 'VVVM' : 'VVVV',
            abortRiskMicroCny: event.kind === 'abort' ? (event.risk ?? '100') : '0',
            inputHitTokens: '10',
            inputMissTokens: '10',
            outputTokens: event.kind === 'abort' ? '0' : '10',
            estimatedInputTokens: '20',
            estimatedOutputTokens: '10',
            costMicroCny: event.kind === 'abort' ? '21' : '101',
          })
    await call(credits + '/holds/' + hold.hold.id + '/settle', 200, {
      at,
      key: `settle-${referenceId}`,
      body: capBody(
        referenceId,
        at,
        event.kind === 'fault' ? '0' : event.kind === 'abort' ? '24150' : '116150',
        record,
      ),
    })
  }
  const [state] = await rows(
    `SELECT day_key, consecutive_aborts,
            CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny,
            status, policy, triggered_at, trigger_reason
     FROM billing_abuse_state ORDER BY id`,
  )
  return state
}

test('only explicit user aborts with incomplete receipts restrict the next hold', async (t) => {
  const { buy, call, first } = await setup(t)
  await buy()
  let at = baseTime
  async function hold() {
    at += 1000
    return call(credits + '/holds', 201, {
      at,
      key: 'hold-' + at,
      body: { ...usage('risk-' + at, at), amount: '100000000' },
    })
  }
  async function settle(terminationReason: string | undefined, usageSource: string, risk: string) {
    const held = await hold()
    const pending =
      usageSource === 'FALLBACK_ESTIMATE' ||
      !terminationReason ||
      terminationReason === 'UNKNOWN' ||
      terminationReason === 'PLATFORM_FAULT'
    const attribution = pending ? 'ZERO_COST' : 'USER'
    const charge = pending ? '0' : '230000'
    const record = procurement('risk-' + at, at, {
      terminationReason,
      usageSource,
      attribution,
      usageEvidence: usageSource === 'PARTIAL_OFFICIAL' ? 'VVVM' : undefined,
      inputHitTokens: '0',
      inputMissTokens: '100',
      outputTokens: '0',
      costMicroCny: '200',
      abortRiskMicroCny: risk,
    })
    const options = { at, key: 'settle-' + at, body: capBody('risk-' + at, at, charge, record) }
    const path = credits + '/holds/' + held.hold.id + '/settle'
    const result = await call(path, 200, options)
    assert.deepEqual(await call(path, 200, options), result)
    assert.equal(result.procurement.terminationReason, terminationReason ?? 'UNKNOWN')
    assert.equal(result.procurement.abortRiskMicroCny, risk)
    assert.equal(result.procurement.usageSource, usageSource)
    assert.equal(result.procurement.attribution, attribution)
    assert.equal(result.hold.settled, charge)
    assert.deepEqual(
      await first(
        'SELECT termination_reason,usage_source,attribution,abort_risk_micro_cny FROM billing_ai_procurement WHERE attempt_id=?',
        record.attemptId,
      ),
      {
        termination_reason: terminationReason ?? 'UNKNOWN',
        usage_source: usageSource,
        attribution,
        abort_risk_micro_cny: Number(risk),
      },
    )
  }
  const state = () =>
    first(
      'SELECT COALESCE(MAX(consecutive_aborts),0) AS n, COALESCE(MAX(daily_risk_micro_cny),0) AS risk FROM billing_abuse_state',
    )
  for (const reason of [
    'NORMAL_COMPLETE',
    'UPSTREAM_ERROR',
    'PLATFORM_FAULT',
    'UNKNOWN',
    undefined,
  ]) {
    for (const source of ['PARTIAL_OFFICIAL', 'FALLBACK_ESTIMATE', 'PARTIAL_OFFICIAL'])
      await settle(reason, source, '1000000')
    assert.deepEqual(await state(), { n: 0, risk: 0 })
    assert.equal((await hold()).abusePolicy, 'NORMAL')
  }
  await settle('USER_ABORT', 'PARTIAL_OFFICIAL', '0')
  assert.deepEqual(await state(), { n: 1, risk: 0 })
  await settle('NORMAL_COMPLETE', 'FALLBACK_ESTIMATE', '1000000')
  assert.deepEqual(await state(), { n: 0, risk: 0 })
  await settle('USER_ABORT', 'OFFICIAL', '1000000')
  assert.deepEqual(await state(), { n: 0, risk: 0 })
  for (const source of ['PARTIAL_OFFICIAL', 'FALLBACK_ESTIMATE', 'PARTIAL_OFFICIAL'])
    await settle('USER_ABORT', source, '0')
  assert.deepEqual(await state(), { n: 3, risk: 0 })
  assert.equal((await hold()).abusePolicy, 'FORCE_NON_STREAM_AND_CAP_INPUT')
})

test('abuse state limits after three consecutive aborts, resets on completion and ignores platform faults', async (t) => {
  const helpers = await setup(t)
  const { call, first, buy } = helpers
  await buy()
  const day = Date.UTC(2027, 0, 5, 4)
  const state1 = await settleAbortSeries(helpers, day, [{ kind: 'abort' }])
  assert.deepEqual(state1, {
    day_key: '2027-01-05',
    consecutive_aborts: 1,
    daily_risk_micro_cny: '100',
    status: 'NORMAL',
    policy: 'NORMAL',
    triggered_at: null,
    trigger_reason: null,
  })
  const state2 = await settleAbortSeries(helpers, day + 100_000, [{ kind: 'abort' }])
  assert.equal(state2.consecutive_aborts, 2)
  assert.equal(state2.daily_risk_micro_cny, '200')
  assert.equal(state2.status, 'NORMAL')
  const state3 = await settleAbortSeries(helpers, day + 200_000, [{ kind: 'normal' }])
  assert.equal(state3.consecutive_aborts, 0)
  assert.equal(state3.daily_risk_micro_cny, '200')
  assert.equal(state3.status, 'NORMAL')
  const state4 = await settleAbortSeries(helpers, day + 300_000, [
    { kind: 'abort' },
    { kind: 'abort', risk: '0' },
    { kind: 'fault', risk: '999999' },
  ])
  assert.equal(state4.consecutive_aborts, 2)
  assert.equal(state4.daily_risk_micro_cny, '300')
  assert.equal(state4.status, 'NORMAL')
  const triggeredAt = day + 400_000
  const state5 = await settleAbortSeries(helpers, triggeredAt, [{ kind: 'abort' }])
  assert.deepEqual(state5, {
    day_key: '2027-01-05',
    consecutive_aborts: 3,
    daily_risk_micro_cny: '400',
    status: 'LIMITED',
    policy: 'FORCE_NON_STREAM_AND_CAP_INPUT',
    triggered_at: triggeredAt,
    trigger_reason: 'CONSECUTIVE_ABORTS',
  })
  const held = await call(credits + '/holds', 201, {
    at: triggeredAt + 1_000,
    key: 'hold-policy-check',
    body: { ...usage('policy-check', triggeredAt + 1_000), amount: '1' },
  })
  assert.equal(held.abusePolicy, 'FORCE_NON_STREAM_AND_CAP_INPUT')
  await call(credits + '/holds/' + held.hold.id + '/release', 200, {
    at: triggeredAt + 1_000,
    key: 'release-policy-check',
    body: usage('policy-check', triggeredAt + 1_000),
  })
  assert.equal((await first('SELECT count(*) AS n FROM billing_abuse_state')).n, 1)
})

test('abuse state resets daily risk on a new Shanghai day and limits at 1000000 micro_cny', async (t) => {
  const helpers = await setup(t)
  const { first, buy } = helpers
  await buy()
  const day1 = Date.UTC(2027, 0, 5, 4)
  await settleAbortSeries(helpers, day1, [{ kind: 'abort', risk: '600000' }, { kind: 'normal' }])
  let [state] = await helpers.rows(
    `SELECT day_key, consecutive_aborts,
            CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny, status
     FROM billing_abuse_state`,
  )
  assert.deepEqual(state, {
    day_key: '2027-01-05',
    consecutive_aborts: 0,
    daily_risk_micro_cny: '600000',
    status: 'NORMAL',
  })
  const day2 = Date.UTC(2027, 0, 6, 4)
  await settleAbortSeries(helpers, day2, [{ kind: 'abort', risk: '600000' }, { kind: 'normal' }])
  ;[state] = await helpers.rows(
    `SELECT day_key, consecutive_aborts,
            CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny, status
     FROM billing_abuse_state`,
  )
  assert.deepEqual(state, {
    day_key: '2027-01-06',
    consecutive_aborts: 0,
    daily_risk_micro_cny: '600000',
    status: 'NORMAL',
  })
  await settleAbortSeries(helpers, day2 + 100_000, [
    { kind: 'abort', risk: '399999' },
    { kind: 'normal' },
  ])
  ;[state] = await helpers.rows(
    `SELECT day_key, consecutive_aborts,
            CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny, status
     FROM billing_abuse_state`,
  )
  assert.deepEqual(state, {
    day_key: '2027-01-06',
    consecutive_aborts: 0,
    daily_risk_micro_cny: '999999',
    status: 'NORMAL',
  })
  const triggerAt = day2 + 200_000
  const finalState = await settleAbortSeries(helpers, triggerAt, [{ kind: 'abort', risk: '1' }])
  assert.deepEqual(finalState, {
    day_key: '2027-01-06',
    consecutive_aborts: 1,
    daily_risk_micro_cny: '1000000',
    status: 'LIMITED',
    policy: 'FORCE_NON_STREAM_AND_CAP_INPUT',
    triggered_at: triggerAt,
    trigger_reason: 'DAILY_RISK',
  })
  assert.equal((await first('SELECT count(*) AS n FROM billing_abuse_state')).n, 1)
})

test('CAP_TO_HOLD rejects malformed and inconsistent requests without writing', async (t) => {
  const helpers = await setup(t)
  const { call, send, buy, rows, first } = helpers
  await buy()
  const at = baseTime
  const held = await call(credits + '/holds', 201, {
    at,
    key: 'validate-hold',
    body: { ...usage('validate-job', at), amount: '100000000' },
  })
  const route = credits + '/holds/' + held.hold.id + '/settle'
  const validRecord = procurement('attempt-invalid', at, {
    inputHitTokens: '0',
    inputMissTokens: '20000',
    outputTokens: '0',
    costMicroCny: '40000',
  })
  const invalid: Array<[string, unknown]> = [
    [
      'invalid termination',
      capBody('validate-job', at, '10', { ...validRecord, terminationReason: 'TIMEOUT' }),
    ],
    [
      'mode and segments',
      {
        ...capBody('validate-job', at, '46000000', validRecord),
        segments: [{ occurredAt: at, amount: '1' }],
      },
    ],
    [
      'segments and requestedUnits',
      {
        ...usage('validate-job', at),
        segments: [{ occurredAt: at, amount: '1' }],
        requestedUnits: '1',
        procurement: validRecord,
      },
    ],
    ['unknown mode', capBody('validate-job', at, '46000000', validRecord, { mode: 'CAP' })],
    [
      'extra procurement field',
      capBody('validate-job', at, '46000000', { ...validRecord, note: 'x' }),
    ],
    [
      'numeric requestedUnits',
      capBody('validate-job', at, 50000000 as unknown as string, validRecord),
    ],
    [
      'numeric cost',
      capBody('validate-job', at, '46000000', { ...validRecord, costMicroCny: 123200 }),
    ],
    ['leading zero requestedUnits', capBody('validate-job', at, '050000000', validRecord)],
    ['negative requestedUnits', capBody('validate-job', at, '-1', validRecord)],
    ['zero user usage', capBody('validate-job', at, '0', validRecord)],
    [
      'nonzero zero-cost',
      capBody('validate-job', at, '100', { ...validRecord, attribution: 'ZERO_COST' }),
    ],
    [
      'fault with official source',
      capBody('validate-job', at, '0', { ...validRecord, attribution: 'PLATFORM_FAULT' }),
    ],
    [
      'fault with nonzero units',
      capBody('validate-job', at, '100', {
        ...validRecord,
        attribution: 'PLATFORM_FAULT',
        usageSource: 'ZERO',
      }),
    ],
    [
      'overrun at reserved',
      capBody('validate-job', at, '100000000', {
        ...validRecord,
        attribution: 'HOLD_OVERRUN',
        holdOverrunMicroCny: '1',
      }),
    ],
    [
      'overrun without cost',
      capBody('validate-job', at, '150000000', { ...validRecord, attribution: 'HOLD_OVERRUN' }),
    ],
    [
      'user overrun cost',
      capBody('validate-job', at, '46000000', { ...validRecord, holdOverrunMicroCny: '1' }),
    ],
    [
      'user zero source',
      capBody('validate-job', at, '46000000', { ...validRecord, usageSource: 'ZERO' }),
    ],
    [
      'unknown model',
      capBody('validate-job', at, '46000000', { ...validRecord, model: 'molis/unknown' }),
    ],
    [
      'unknown pricing version',
      capBody('validate-job', at, '46000000', { ...validRecord, pricingVersion: 'v2025.01' }),
    ],
    [
      'bad attempt id',
      capBody('validate-job', at, '46000000', { ...validRecord, attemptId: 'bad id' }),
    ],
    [
      'future procurement occurrence',
      capBody('validate-job', at, '46000000', { ...validRecord, occurredAt: at + 5_001 }),
    ],
    [
      'negative procurement occurrence',
      capBody('validate-job', at, '46000000', { ...validRecord, occurredAt: -1 }),
    ],
    [
      'future usage occurrence',
      capBody('validate-job', at, '46000000', validRecord, { occurredAt: at + 5_001 }),
    ],
    [
      'missing procurement',
      { ...usage('validate-job', at), mode: 'CAP_TO_HOLD', requestedUnits: '46000000' },
    ],
  ]
  const baseline = {
    holds: await first('SELECT count(*) AS n, min(version) AS version FROM billing_credit_hold'),
    procurement: (await first('SELECT count(*) AS n FROM billing_ai_procurement')).n,
    ledger: (await first('SELECT count(*) AS n FROM billing_credit_ledger')).n,
    audit: (await first('SELECT count(*) AS n FROM billing_audit')).n,
    receipt: (await first('SELECT count(*) AS n FROM billing_idempotency_receipt')).n,
  }
  for (const [index, body] of invalid.entries()) {
    const result = await send(route, { at, key: `invalid-${index}`, body })
    assert.equal(result.status, 400, `${index}: ${JSON.stringify(result.body)}`)
    assert.equal(result.error.code, 'INVALID_REQUEST')
  }
  assert.deepEqual(
    await first('SELECT count(*) AS n, min(version) AS version FROM billing_credit_hold'),
    baseline.holds,
  )
  assert.equal(
    (await first('SELECT count(*) AS n FROM billing_ai_procurement')).n,
    baseline.procurement,
  )
  assert.equal((await first('SELECT count(*) AS n FROM billing_credit_ledger')).n, baseline.ledger)
  assert.equal((await first('SELECT count(*) AS n FROM billing_audit')).n, baseline.audit)
  assert.equal(
    (await first('SELECT count(*) AS n FROM billing_idempotency_receipt')).n,
    baseline.receipt,
  )
  assert.deepEqual(
    await rows('SELECT status, CAST(reserved AS TEXT) AS reserved FROM billing_credit_hold'),
    [{ status: 'OPEN', reserved: '100000000' }],
  )
  const missing = await send(credits + '/holds/absent/settle', {
    at,
    key: 'missing-hold',
    body: capBody('validate-job', at, '46000000', procurement('attempt-missing', at)),
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.error.code, 'NOT_FOUND')
  const accepted = await call(route, 200, {
    at,
    key: 'validate-tolerance-ok',
    body: capBody('validate-job', at, '46000000', validRecord, { occurredAt: at + 5_000 }),
  })
  assert.equal(accepted.hold.status, 'CLOSED')
  assert.equal(accepted.hold.settled, '46000000')
})

test('ledger includes complete task totals even with one event per page and keeps procurement private', async (t) => {
  const { buy, call } = await setup(t)
  await buy()
  const path = '/api/v1/credits/ledger?ownerKind=USER&ownerId=ai-user&limit=1'
  for (const [i, taskId] of ['other', 'same', 'same'].entries()) {
    const at = baseTime + 100 * (i + 1)
    const id = 'job-' + i
    const { hold } = await call(credits + '/holds', 201, {
      at,
      key: 'hold-' + id,
      body: { ...usage(id, at), amount: '200000000' },
    })
    const pending = await call(path, 200, { at, method: 'GET' })
    assert.equal(pending.items[0].usage.reserved, '200000000')
    await call(credits + '/holds/' + hold.id + '/settle', 200, {
      at: at + 1,
      key: 'close-' + id,
      body: capBody(id, at + 1, '141680000', procurement('attempt-' + i, at + 1, { taskId })),
    })
  }
  const page = await call(path, 200, { method: 'GET', at: baseTime + 500 })
  assert.ok(page.nextCursor)
  assert.equal(page.items.length, 1)
  const callUsage = page.items[0].usage
  assert.equal(callUsage.purpose, 'general.chat')
  assert.equal(callUsage.input, '100000')
  assert.equal(callUsage.output, '10000')
  assert.equal(callUsage.taskId, 'same')
  assert.deepEqual(callUsage.totals, {
    amount: '400000000',
    settled: '283360000',
    released: '116640000',
    expired: '0',
    reserved: '0',
    count: 2,
    startedAt: baseTime + 200,
  })
  assert.doesNotMatch(JSON.stringify(page), /costMicro|upstream|pricingVersion|faultReason/i)
})

test('ledger preserves the parent task while the title call is pending and after release', async (t) => {
  const { buy, call } = await setup(t)
  await buy()
  const path = '/api/v1/credits/ledger?ownerKind=USER&ownerId=ai-user'
  const open = async (id: string, at: number, task: object, status = 201) =>
    call(credits + '/holds', status, {
      at,
      key: 'hold-' + id,
      body: { ...usage(id, at), callingService: 'molis-work', amount: '200000000', task },
    })
  const task = { taskId: 'read-1', taskType: 'DOCUMENT', callType: 'TITLE' }
  const title = await open('title', baseTime, task)
  const detail = '整理读书会活动方案'
  const main = await open('primary', baseTime + 1, {
    ...task,
    callType: 'DOCUMENT',
    taskDetail: detail,
  })
  const data = await call(path + '&limit=1', 200, { method: 'GET', at: baseTime + 2 })
  assert.equal(data.items[0].usage.totals.reserved, '400000000')
  await call(credits + '/holds/' + main.hold.id + '/settle', 200, {
    at: baseTime + 3,
    key: 'settle-document',
    body: {
      ...capBody(
        'primary',
        baseTime + 3,
        '141680000',
        procurement('a-doc', baseTime + 3, { taskId: task.taskId }),
      ),
      callingService: 'molis-work',
    },
  })
  await call(credits + '/holds/' + title.hold.id + '/release', 200, {
    at: baseTime + 4,
    key: 'release-title',
    body: { ...usage('title', baseTime + 4), callingService: 'molis-work' },
  })
  const { items } = await call(path + '&limit=1', 200, { method: 'GET', at: baseTime + 5 })
  const info = items[0].usage
  assert.equal(info.taskType, 'DOCUMENT')
  assert.equal(info.callType, 'TITLE')
  assert.equal(info.taskDetail, detail)
  assert.equal(info.taskId, task.taskId)
  assert.equal(info.totals.count, 2)
  assert.equal(info.totals.settled, '141680000')
  assert.equal(info.totals.released, '258320000')
  assert.equal(info.totals.reserved, '0')
  await open('conflict', baseTime + 5, { ...task, taskType: 'CHAT', taskDetail: '不同的标题' })
  const mixed = await call(path + '&limit=1', 200, { method: 'GET', at: baseTime + 6 })
  assert.equal(mixed.items[0].usage.taskType, 'OTHER')
  assert.equal(mixed.items[0].usage.taskDetail, null)
  await open('bad-kind', baseTime + 6, { ...task, taskType: 'unknown' }, 400)
  await open('bad-title', baseTime + 7, { ...task, taskDetail: '长'.repeat(81) }, 400)
  await open('bad-data', baseTime + 8, { ...task, prompt: 'not a title' }, 400)
})

test('provider input, platform procurement and pending usage settle once without cross-attribution', async (t) => {
  const { buy, call, first } = await setup(t)
  await buy()
  const at = baseTime + 10_000
  const cases = [
    ['UPSTREAM_ERROR', 'OFFICIAL', 'USER', '100', '200', '230000', 'CONFIRMED'],
    ['UPSTREAM_ERROR', 'PARTIAL_OFFICIAL', 'USER', '100', '200', '230000', 'PARTIAL'],
    ['PLATFORM_FAULT', 'ZERO', 'PLATFORM_FAULT', '100', '200', '0', 'PENDING'],
    ['UPSTREAM_ERROR', 'ZERO', 'ZERO_COST', '0', '0', '0', 'PENDING'],
    ['UPSTREAM_ERROR', 'OFFICIAL', 'ZERO_COST', '0', '0', '0', 'CONFIRMED'],
  ]
  for (const [i, values] of cases.entries()) {
    const [terminationReason, usageSource, attribution, miss, cost, requested, status] = values
    const ref = 'provider-' + i
    const held = await call(credits + '/holds', 201, {
      at,
      key: 'hold-' + ref,
      body: { ...usage(ref, at), amount: '5000000' },
    })
    const path = credits + '/holds/' + held.hold.id + '/settle'
    const record = procurement('attempt-' + ref, at, {
      terminationReason,
      usageSource,
      attribution,
      inputHitTokens: '0',
      inputMissTokens: miss,
      usageEvidence: usageSource === 'PARTIAL_OFFICIAL' ? 'VVVM' : undefined,
      outputTokens: '0',
      costMicroCny: cost,
    })
    const options = { at, key: 'settle-' + ref, body: capBody(ref, at, requested, record) }
    const result = await call(path, 200, options)
    assert.deepEqual(await call(path, 200, options), result)
    assert.equal(result.procurement.meteringStatus, status)
    assert.equal(result.hold.settled, requested)
    assert.equal(result.hold.released, String(5000000n - BigInt(requested)))
    assert.deepEqual(
      await first(
        'SELECT count(*) AS n, sum(cost_micro_cny) AS cost, sum(billed_units) AS billed FROM billing_ai_procurement WHERE hold_id=?',
        held.hold.id,
      ),
      { n: 1, cost: Number(cost), billed: Number(requested) },
    )
  }
  assert.equal((await first('SELECT count(*) AS n FROM billing_abuse_state')).n, 0)
})

test('unverified token estimates and fabricated tokenizer metadata cannot authorize a charge', async (t) => {
  const { buy, call, send, first } = await setup(t)
  await buy()
  const at = baseTime + 1000
  const ref = 'pending-check'
  const held = await call(credits + '/holds', 201, {
    at,
    key: 'hold-' + ref,
    body: { ...usage(ref, at), amount: '200000000' },
  })
  const path = credits + '/holds/' + held.hold.id + '/settle'
  for (const [i, fields] of [
    { usageSource: 'FALLBACK_ESTIMATE' },
    { meteringStatus: 'PENDING' },
    { terminationReason: 'UNKNOWN' },
    { usageEvidence: 'MMMM' },
    { usageEvidence: 'VVVX' },
    { inputHitTokens: '1', inputMissTokens: '0', outputTokens: '0', costMicroCny: '1' },
    {
      usageEvidence: 'VVVV',
      inputHitTokens: '0',
      inputMissTokens: '0',
      outputTokens: '0',
      costMicroCny: '0',
    },
    { usageSource: 'PARTIAL_OFFICIAL', usageEvidence: 'MMMV', outputTokens: '0' },
    { usageSource: 'PARTIAL_OFFICIAL', usageEvidence: 'VMMM', outputTokens: '0' },
    { usageSource: 'PARTIAL_OFFICIAL', usageEvidence: 'VVVM' },
    { usageSource: 'PARTIAL_OFFICIAL' },
    { usageEvidence: 'VVVV', costMicroCny: '122000' },
    { tokenizer: { version: 'fake', sha256: 'invalid' } },
    { usageSource: 'ZERO', attribution: 'ZERO_COST' },
    { terminationReason: 'PLATFORM_FAULT' },
  ].entries()) {
    const result = await send(path, {
      at,
      key: 'invalid-' + i,
      body: capBody(ref, at, '141680000', procurement('invalid-' + i, at, fields)),
    })
    assert.equal(result.status, 400)
  }
  assert.equal((await first('SELECT count(*) AS n FROM billing_ai_procurement')).n, 0)
  assert.equal(
    (await first('SELECT status FROM billing_credit_hold WHERE id=?', held.hold.id)).status,
    'OPEN',
  )
})

for (const status of ['REVOKED', 'EXPIRED']) {
  test('manual release and timeout never restore an invalid period ' + status, async (t) => {
    const { db, call, buy, first } = await setup(t)
    await buy()
    const at = baseTime + 12000
    const holds = []
    for (const ref of ['manual', 'timeout']) {
      const body = usage(ref, at)
      const { hold } = await call(credits + '/holds', 201, {
        at,
        key: 'hold-' + ref,
        body: { ...body, amount: '100' },
      })
      holds.push({ ref, hold, body })
    }
    await db
      .prepare(
        'UPDATE billing_credit_period SET status=?,expired=expired+available,available=0,version=version+1',
      )
      .bind(status)
      .run()
    for (const { ref, hold, body } of holds) {
      const path = credits + '/holds/' + hold.id + '/release'
      const opts = {
        at: ref === 'manual' ? at + 1 : hold.expiresAt + 1,
        key: 'release-' + ref,
        body,
      }
      const result = await call(path, 200, opts)
      assert.deepEqual(await call(path, 200, opts), result)
      assert.deepEqual(
        [result.hold.expired, result.hold.released, result.hold.reserved],
        ['100', '0', '0'],
      )
      assert.deepEqual(
        await first(
          "SELECT count(*) AS n,sum(delta_available) AS a,sum(delta_expired) AS e FROM billing_credit_ledger WHERE kind='RELEASE' AND hold_id=?",
          hold.id,
        ),
        { n: 1, a: 0, e: 100 },
      )
    }
    assert.deepEqual(
      await first('SELECT status,available,reserved,expired FROM billing_credit_period'),
      { status, available: 0, reserved: 0, expired: Number(granted) },
    )
  })
}

test('only verified model-specific evidence can settle received output and replay it once', async (t) => {
  const { buy, call, send, first } = await setup(t)
  await buy()
  const at = baseTime + 1000
  const ref = 'v4-fallback'
  const held = await call(credits + '/holds', 201, {
    at,
    key: 'hold-' + ref,
    body: { ...usage(ref, at), amount: '200000' },
  })
  const path = credits + '/holds/' + held.hold.id + '/settle'
  const evidence = {
    meteringStatus: 'ESTIMATED',
    usageSource: 'FALLBACK_ESTIMATE',
    usageEvidence: 'MMMT',
    modelVersion: 'DeepSeek-V4.1-Flash-1214',
    tokenizerVersion: '1589ebaad349c28fa53ee02584ff0b48c1728522',
    tokenizerSha256: 'c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b',
    inputHitTokens: '0',
    inputMissTokens: '0',
    outputTokens: '2',
    costMicroCny: '16',
    terminationReason: 'UPSTREAM_ERROR',
  }
  for (const [i, change] of [
    { tokenizerVersion: null },
    { tokenizerSha256: '0'.repeat(64) },
    { modelVersion: 'DeepSeek-V4-Pro-0813' },
    { usageEvidence: 'MMTM' },
    { usageEvidence: 'MMMM' },
    { usageEvidence: 'VVVT' },
    { meteringStatus: 'CONFIRMED' },
    { outputTokens: '10000' },
    { usageSource: 'OFFICIAL' },
  ].entries()) {
    const bad = procurement('bad-v4-' + i, at, { ...evidence, ...change })
    assert.equal(
      (
        await send(path, {
          at,
          key: 'bad-v4-' + i,
          body: capBody(ref, at, '18400', bad),
        })
      ).status,
      400,
    )
  }
  const options = { at, key: ref, body: capBody(ref, at, '18400', procurement(ref, at, evidence)) }
  const settled = await call(path, 200, options)
  assert.deepEqual(await call(path, 200, options), settled)
  assert.equal(settled.hold.settled, '18400')
  assert.equal(settled.hold.released, '181600')
  const row = await first('SELECT * FROM billing_ai_procurement WHERE attempt_id=?', ref)
  assert.equal(row.model_version, evidence.modelVersion)
  assert.equal(row.tokenizer_version, evidence.tokenizerVersion)
  assert.equal(row.tokenizer_sha256, evidence.tokenizerSha256)
  assert.equal(row.usage_evidence, 'MMMT')
  assert.equal(row.metering_status, 'ESTIMATED')
  assert.equal((await first('SELECT count(*) AS n FROM billing_ai_procurement')).n, 1)
})
