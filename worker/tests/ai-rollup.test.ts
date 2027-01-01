import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const credits = '/internal/v1/credits'
const owner = { kind: 'USER', id: 'rollup-user' } as const
const baseTime = Date.UTC(2027, 0, 1)

type SendOptions = {
  method?: 'GET' | 'POST'
  at?: number
  body?: unknown
  key?: string
  headers?: Record<string, string>
}

type JsonResult = { status: number; body: any; data: any; error: any }

function usage(referenceId: string, occurredAt: number) {
  return {
    callingService: 'work-ai',
    actorUserId: owner.id,
    product: 'WORK',
    owner,
    referenceId,
    occurredAt,
  }
}

function procurement(
  attemptId: string,
  occurredAt: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    attemptId,
    taskId: 'task-rollup',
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

function sqlText(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

async function setup(t: TestContext) {
  const secret = randomBytes(32).toString('base64url')
  const runtime = startRawRuntime({
    bindings: {
      MOLIS_ENVIRONMENT: 'test',
      MOLIS_INTERNAL_SECRET: secret,
    },
    auth: async (request: Request) => {
      assert.equal(request.headers.get('X-Molis-Internal-Secret'), secret)
      const path = new URL(request.url).pathname
      if (path === '/internal/v1/platform/audit/authorize')
        return Response.json({ data: { userId: owner.id, permission: 'AUDIT_READ' } })
      assert.equal(path, '/internal/v1/subjects/verify')
      const body = await request.json()
      const tenant = body.owner.kind === 'TENANT'
      return Response.json({
        data: {
          userId: tenant ? 'admin-rollup' : owner.id,
          product: body.product,
          owner: tenant ? body.owner : owner,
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
    const { method = 'POST', at = baseTime, body, key, headers = {} } = options
    const internal = path.startsWith('/internal/v1/')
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

  async function rows(sql: string, ...values: unknown[]) {
    const statement = values.length ? db.prepare(sql).bind(...values) : db.prepare(sql)
    return (await statement.all()).results
  }

  async function first(sql: string, ...values: unknown[]) {
    const statement = values.length ? db.prepare(sql).bind(...values) : db.prepare(sql)
    return statement.first()
  }

  async function buy(at = baseTime, label = 'rollup') {
    const order = await call('/api/v1/orders', 201, {
      at,
      key: nextKey(`${label}-create`),
      body: { planId: 'work-personal-pro', interval: 'MONTH' },
    })
    await call(`/api/v1/orders/${order.id}/mock-pay`, 200, {
      at,
      key: nextKey(`${label}-pay`),
      body: {},
    })
    return order
  }

  async function settleCap(input: {
    referenceId: string
    attemptId: string
    at: number
    holdAmount: string
    requested: string
    procurementOverrides?: Record<string, unknown>
  }) {
    const hold = await call(credits + '/holds', 201, {
      at: input.at,
      key: nextKey(`hold-${input.attemptId}`),
      body: { ...usage(input.referenceId, input.at), amount: input.holdAmount },
    })
    return call(credits + `/holds/${hold.hold.id}/settle`, 200, {
      at: input.at,
      key: nextKey(`settle-${input.attemptId}`),
      body: {
        ...usage(input.referenceId, input.at),
        mode: 'CAP_TO_HOLD',
        requestedUnits: input.requested,
        procurement: procurement(input.attemptId, input.at, input.procurementOverrides),
      },
    })
  }

  async function cleanup(at: number) {
    const response = await caller.fetch(origin + '/fixture/credits/cleanup', {
      method: 'POST',
      headers: {
        'X-Molis-Internal-Secret': secret,
        'X-Test-Now': String(at),
      },
    })
    const text = await response.text()
    assert.equal(response.status, 200, text)
  }

  async function insertProcurementRows(
    base: { holdId: string; creditPeriodId: string; orderId: string },
    count: number,
    at: number,
    startIndex = 0,
  ) {
    const statements: string[] = []
    const chunkSize = 50
    for (let chunk = 0; chunk < count; chunk += chunkSize) {
      const rows: string[] = []
      const end = Math.min(count, chunk + chunkSize)
      for (let index = chunk; index < end; index++) {
        const x = startIndex + index
        rows.push(
          `(${sqlText('bulk-' + x)}, ${sqlText(base.holdId)}, ${sqlText(base.creditPeriodId)}, ` +
            `${sqlText(base.orderId)}, 'WORK', 'USER', ${sqlText(owner.id)}, ${sqlText(owner.id)}, ` +
            `NULL, 'general.chat', 'deepseek', 'molis/deepseek-flash', ${sqlText('up-' + x)}, ` +
            `'v2026.12', 'OFFICIAL', 'USER', CAST('100' AS INTEGER), CAST('10' AS INTEGER), ` +
            `CAST('50' AS INTEGER), CAST('20' AS INTEGER), CAST('30' AS INTEGER), ` +
            `CAST('2000' AS INTEGER), CAST('1000' AS INTEGER), CAST('1000' AS INTEGER), ` +
            `CAST('1000' AS INTEGER), CAST('0' AS INTEGER), CAST('0' AS INTEGER), NULL, ` +
            `${at}, ${at})`,
        )
      }
      statements.push(
        `INSERT INTO billing_ai_procurement
         (attempt_id, hold_id, credit_period_id, order_id, product, owner_kind, owner_id,
          actor_user_id, task_id, prompt_id, provider, model, upstream_request_id, pricing_version,
          usage_source, attribution, estimated_input_tokens, estimated_output_tokens,
          input_hit_tokens, input_miss_tokens, output_tokens, reserved_units, billed_units,
          released_units, cost_micro_cny, hold_overrun_micro_cny, abort_risk_micro_cny,
          fault_reason, occurred_at, created_at)
         VALUES ${rows.join(', ')}`,
      )
    }
    for (let offset = 0; offset < statements.length; offset += 50) {
      await db.batch(statements.slice(offset, offset + 50).map((sql) => db.prepare(sql)))
    }
  }

  return {
    db,
    caller,
    secret,
    send,
    call,
    rows,
    first,
    buy,
    settleCap,
    cleanup,
    insertProcurementRows,
  }
}

type Helpers = Awaited<ReturnType<typeof setup>>

async function seedBase(helpers: Helpers) {
  await helpers.buy(baseTime, 'base')
  const settled = await helpers.settleCap({
    referenceId: 'seed-job',
    attemptId: 'seed-attempt',
    at: baseTime + 10_000,
    holdAmount: '200000000',
    requested: '141680000',
  })
  return settled.procurement as {
    holdId: string
    creditPeriodId: string
    orderId: string
  }
}

test('rollup aggregates by Shanghai month, provider/model and credit period with atomic cursor progress', async (t) => {
  const helpers = await setup(t)
  const { db, rows, first, cleanup, settleCap } = helpers
  const base = await seedBase(helpers)

  const main = await settleCap({
    referenceId: 'jan-job',
    attemptId: 'attempt-jan',
    at: baseTime + 20_000,
    holdAmount: '200000000',
    requested: '141680000',
  })
  assert.equal(main.procurement.creditPeriodId, base.creditPeriodId)
  assert.equal(main.procurement.billedUnits, '141680000')
  assert.equal(main.procurement.releasedUnits, '58320000')

  // 2027-01-31T16:00:00Z is 2027-02-01 00:00 Asia/Shanghai.
  const februaryAt = Date.UTC(2027, 0, 31, 16, 0, 0)
  await settleCap({
    referenceId: 'feb-job',
    attemptId: 'attempt-feb',
    at: februaryAt,
    holdAmount: '10',
    requested: '0',
    procurementOverrides: {
      provider: 'deepseek',
      model: 'molis/deepseek-flash',
      terminationReason: 'PLATFORM_FAULT',
      usageSource: 'ZERO',
      attribution: 'PLATFORM_FAULT',
      estimatedInputTokens: '0',
      estimatedOutputTokens: '0',
      inputHitTokens: '0',
      inputMissTokens: '0',
      outputTokens: '0',
      costMicroCny: '5000',
      faultReason: 'PLATFORM_FAULT',
    },
  })

  // One second before Shanghai February remains January.
  const januaryEndAt = Date.UTC(2027, 0, 31, 15, 59, 59)
  await settleCap({
    referenceId: 'overrun-job',
    attemptId: 'attempt-overrun',
    at: januaryEndAt,
    holdAmount: '1000',
    requested: '1150000',
    procurementOverrides: {
      provider: 'openai',
      model: 'molis/deepseek-v4-pro',
      usageSource: 'OFFICIAL',
      attribution: 'HOLD_OVERRUN',
      inputHitTokens: '3333',
      inputMissTokens: '0',
      outputTokens: '0',
      costMicroCny: '1000',
      holdOverrunMicroCny: '1000',
      abortRiskMicroCny: '300',
    },
  })

  await cleanup(baseTime + 4 * 86_400_000)
  assert.deepEqual(
    await rows(
      'SELECT month, pending_calls, partial_calls FROM billing_ai_monthly_rollup ORDER BY month, provider',
    ),
    [
      { month: '2027-01', pending_calls: 0, partial_calls: 0 },
      { month: '2027-01', pending_calls: 0, partial_calls: 0 },
      { month: '2027-02', pending_calls: 1, partial_calls: 0 },
    ],
  )
  assert.deepEqual(
    await rows(
      `SELECT month, provider, model, call_count,
              CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
              CAST(estimated_output_tokens AS TEXT) AS estimated_output_tokens,
              CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
              CAST(input_miss_tokens AS TEXT) AS input_miss_tokens,
              CAST(output_tokens AS TEXT) AS output_tokens,
              CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
              CAST(billed_units AS TEXT) AS billed_units,
              CAST(platform_fault_micro_cny AS TEXT) AS platform_fault_micro_cny,
              CAST(hold_overrun_micro_cny AS TEXT) AS hold_overrun_micro_cny,
              CAST(abort_risk_micro_cny AS TEXT) AS abort_risk_micro_cny,
              updated_at
       FROM billing_ai_monthly_rollup ORDER BY month, provider, model`,
    ),
    [
      {
        month: '2027-01',
        provider: 'deepseek',
        model: 'molis/deepseek-flash',
        call_count: 2,
        estimated_input_tokens: '200000',
        estimated_output_tokens: '20000',
        input_hit_tokens: '160000',
        input_miss_tokens: '40000',
        output_tokens: '20000',
        cost_micro_cny: '246400',
        billed_units: '283360000',
        platform_fault_micro_cny: '0',
        hold_overrun_micro_cny: '0',
        abort_risk_micro_cny: '0',
        updated_at: baseTime + 4 * 86_400_000,
      },
      {
        month: '2027-01',
        provider: 'openai',
        model: 'molis/deepseek-v4-pro',
        call_count: 1,
        estimated_input_tokens: '100000',
        estimated_output_tokens: '10000',
        input_hit_tokens: '3333',
        input_miss_tokens: '0',
        output_tokens: '0',
        cost_micro_cny: '1000',
        billed_units: '1000',
        platform_fault_micro_cny: '0',
        hold_overrun_micro_cny: '1000',
        abort_risk_micro_cny: '300',
        updated_at: baseTime + 4 * 86_400_000,
      },
      {
        month: '2027-02',
        provider: 'deepseek',
        model: 'molis/deepseek-flash',
        call_count: 1,
        estimated_input_tokens: '0',
        estimated_output_tokens: '0',
        input_hit_tokens: '0',
        input_miss_tokens: '0',
        output_tokens: '0',
        cost_micro_cny: '5000',
        billed_units: '0',
        platform_fault_micro_cny: '5000',
        hold_overrun_micro_cny: '0',
        abort_risk_micro_cny: '0',
        updated_at: baseTime + 4 * 86_400_000,
      },
    ],
  )
  assert.deepEqual(
    await rows(
      `SELECT credit_period_id, order_id, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
              CAST(call_count AS TEXT) AS call_count, updated_at
       FROM billing_period_cost_rollup`,
    ),
    [
      {
        credit_period_id: base.creditPeriodId,
        order_id: base.orderId,
        cost_micro_cny: String(123200 + 123200 + 5000 + 1000),
        call_count: '4',
        updated_at: baseTime + 4 * 86_400_000,
      },
    ],
  )
  const cursor = await first(
    'SELECT last_seq, updated_at FROM billing_rollup_cursor WHERE job_name=?',
    'ai_procurement_rollup',
  )
  const maxSeq = await first('SELECT MAX(seq) AS max_seq FROM billing_ai_procurement')
  assert.deepEqual(cursor, {
    last_seq: Number(maxSeq?.max_seq),
    updated_at: baseTime + 4 * 86_400_000,
  })

  // Re-running with no new rows is idempotent and does not rewrite timestamps.
  await cleanup(baseTime + 5 * 86_400_000)
  const rerun = await first(
    `SELECT CAST(cost_micro_cny AS TEXT) AS cost_micro_cny, CAST(call_count AS TEXT) AS call_count,
            updated_at FROM billing_ai_monthly_rollup
     WHERE month='2027-01' AND provider='deepseek' AND model='molis/deepseek-flash'`,
  )
  assert.deepEqual(rerun, {
    cost_micro_cny: '246400',
    call_count: '2',
    updated_at: baseTime + 4 * 86_400_000,
  })

  // A late-committed row with a gap above the cursor still reaches its old month.
  const nextSeq = Number(maxSeq?.max_seq) + 10
  await db
    .prepare(
      `INSERT INTO billing_ai_procurement
       (seq, attempt_id, hold_id, credit_period_id, order_id, product, owner_kind, owner_id,
        actor_user_id, task_id, prompt_id, provider, model, upstream_request_id, pricing_version,
        usage_source, attribution, estimated_input_tokens, estimated_output_tokens,
        input_hit_tokens, input_miss_tokens, output_tokens, reserved_units, billed_units,
        released_units, cost_micro_cny, hold_overrun_micro_cny, abort_risk_micro_cny,
        fault_reason, occurred_at, created_at)
       VALUES (?, 'late-attempt', ?, ?, ?, 'WORK', 'USER', ?, ?, NULL, 'general.chat',
               'deepseek', 'molis/deepseek-flash', 'late-up', 'v2026.12', 'OFFICIAL', 'USER',
               CAST('1' AS INTEGER), CAST('1' AS INTEGER), CAST('1' AS INTEGER),
               CAST('1' AS INTEGER), CAST('1' AS INTEGER), CAST('10' AS INTEGER),
               CAST('5' AS INTEGER), CAST('5' AS INTEGER), CAST('5' AS INTEGER),
               CAST('0' AS INTEGER), CAST('0' AS INTEGER), NULL, ?, ?)`,
    )
    .bind(
      nextSeq,
      base.holdId,
      base.creditPeriodId,
      base.orderId,
      owner.id,
      owner.id,
      Date.UTC(2026, 11, 31, 15, 30),
      baseTime + 5 * 86_400_000,
    )
    .run()
  await cleanup(baseTime + 6 * 86_400_000)
  assert.deepEqual(
    await first(
      `SELECT CAST(call_count AS TEXT) AS call_count, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
              CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens
       FROM billing_ai_monthly_rollup
       WHERE month='2026-12' AND provider='deepseek' AND model='molis/deepseek-flash'`,
    ),
    { call_count: '1', cost_micro_cny: '5', estimated_input_tokens: '1' },
  )
  assert.equal(
    await first(
      'SELECT last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ).then((row) => row?.last_seq),
    nextSeq,
  )

  // A hole above the cursor is skipped without missing later rows.
  const afterHole = nextSeq + 7
  await db
    .prepare(
      `INSERT INTO billing_ai_procurement
       (seq, attempt_id, hold_id, credit_period_id, order_id, product, owner_kind, owner_id,
        actor_user_id, task_id, prompt_id, provider, model, upstream_request_id, pricing_version,
        usage_source, attribution, estimated_input_tokens, estimated_output_tokens,
        input_hit_tokens, input_miss_tokens, output_tokens, reserved_units, billed_units,
        released_units, cost_micro_cny, hold_overrun_micro_cny, abort_risk_micro_cny,
        fault_reason, occurred_at, created_at)
       VALUES (?, 'post-hole', ?, ?, ?, 'WORK', 'USER', ?, ?, NULL, 'general.chat',
               'deepseek', 'molis/deepseek-flash', 'hole-up', 'v2026.12', 'OFFICIAL', 'USER',
               CAST('2' AS INTEGER), CAST('0' AS INTEGER), CAST('2' AS INTEGER),
               CAST('0' AS INTEGER), CAST('0' AS INTEGER), CAST('10' AS INTEGER),
               CAST('5' AS INTEGER), CAST('5' AS INTEGER), CAST('6' AS INTEGER),
               CAST('0' AS INTEGER), CAST('0' AS INTEGER), NULL, ?, ?)`,
    )
    .bind(
      afterHole,
      base.holdId,
      base.creditPeriodId,
      base.orderId,
      owner.id,
      owner.id,
      baseTime + 20_000,
      baseTime + 6 * 86_400_000,
    )
    .run()
  await cleanup(baseTime + 7 * 86_400_000)
  assert.equal(
    await first(
      'SELECT last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ).then((row) => row?.last_seq),
    afterHole,
  )
  assert.equal(
    await first(
      `SELECT CAST(call_count AS TEXT) AS call_count FROM billing_ai_monthly_rollup
       WHERE month='2027-01' AND provider='deepseek' AND model='molis/deepseek-flash'`,
    ).then((row) => row?.call_count),
    '3',
  )
})

test('rollup caps ten batches per run, catches up backlog, rolls back failures and tolerates concurrency', async (t) => {
  const helpers = await setup(t)
  const { db, first, rows, cleanup, insertProcurementRows } = helpers
  const base = await seedBase(helpers)
  const runAt = baseTime + 4 * 86_400_000
  const backlog = 10_010
  await insertProcurementRows(base, backlog, baseTime + 30_000)

  const total = backlog + 1
  const expectedCost = 123200 + backlog * 1000
  await cleanup(runAt)

  const afterFirst = await first(
    'SELECT last_seq FROM billing_rollup_cursor WHERE job_name=?',
    'ai_procurement_rollup',
  )
  assert.equal(afterFirst?.last_seq, 10_000)
  assert.deepEqual(
    await first(
      `SELECT CAST(SUM(CAST(call_count AS INTEGER)) AS TEXT) AS calls,
              CAST(SUM(CAST(cost_micro_cny AS INTEGER)) AS TEXT) AS cost
       FROM billing_ai_monthly_rollup WHERE month='2027-01'`,
    ),
    { calls: '10000', cost: String(123200 + 9999 * 1000) },
  )

  await cleanup(runAt + 1_000)
  assert.deepEqual(
    await first(
      `SELECT CAST(SUM(CAST(call_count AS INTEGER)) AS TEXT) AS calls,
              CAST(SUM(CAST(cost_micro_cny AS INTEGER)) AS TEXT) AS cost
       FROM billing_ai_monthly_rollup WHERE month='2027-01'`,
    ),
    { calls: String(total), cost: String(expectedCost) },
  )
  assert.equal(
    await first(
      'SELECT last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ).then((row) => row?.last_seq),
    await first('SELECT MAX(seq) AS max_seq FROM billing_ai_procurement').then(
      (row) => row?.max_seq,
    ),
  )

  // Failure in the middle of a batch rolls back aggregates and cursor together.
  await db
    .prepare(
      `CREATE TRIGGER rollup_failure_test BEFORE INSERT ON billing_ai_monthly_rollup
       BEGIN SELECT RAISE(ABORT, 'injected rollup failure'); END`,
    )
    .run()
  await insertProcurementRows(base, 5, baseTime + 40_000, 10_010)
  await cleanup(runAt + 2_000)
  assert.equal(
    await first(
      'SELECT last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ).then((row) => row?.last_seq),
    10_011,
  )
  assert.equal(
    await first(
      `SELECT CAST(SUM(CAST(call_count AS INTEGER)) AS TEXT) AS calls
       FROM billing_ai_monthly_rollup WHERE month='2027-01'`,
    ).then((row) => row?.calls),
    String(total),
  )
  await db.prepare('DROP TRIGGER rollup_failure_test').run()
  await cleanup(runAt + 3_000)
  assert.equal(
    await first(
      `SELECT CAST(SUM(CAST(call_count AS INTEGER)) AS TEXT) AS calls
       FROM billing_ai_monthly_rollup WHERE month='2027-01'`,
    ).then((row) => row?.calls),
    String(total + 5),
  )

  // Concurrent runs must not double count or lose rows.
  await insertProcurementRows(base, 60, baseTime + 50_000, 20_000)
  await Promise.all([cleanup(runAt + 4_000), cleanup(runAt + 4_000)])
  assert.equal(
    await first(
      `SELECT CAST(SUM(CAST(call_count AS INTEGER)) AS TEXT) AS calls
       FROM billing_ai_monthly_rollup WHERE month='2027-01'`,
    ).then((row) => row?.calls),
    String(total + 65),
  )
  assert.equal(
    await first(
      `SELECT CAST(SUM(CAST(call_count AS INTEGER)) AS TEXT) AS calls
       FROM billing_ai_monthly_rollup`,
    ).then((row) => row?.calls),
    await first('SELECT CAST(COUNT(*) AS TEXT) AS count FROM billing_ai_procurement').then(
      (row) => row?.count,
    ),
  )
  assert.deepEqual(
    await rows(`SELECT CAST(cost_micro_cny AS TEXT) AS cost FROM billing_period_cost_rollup`),
    [{ cost: String(123200 + (backlog + 5 + 60) * 1000) }],
  )
})

test('rollup preserves integers beyond JavaScript safe precision across batches', async (t) => {
  const helpers = await setup(t)
  const { db, first, cleanup } = helpers
  const base = await seedBase(helpers)
  const big = '8007199254740993'
  for (const [index, attempt] of ['big-one', 'big-two'].entries()) {
    await db
      .prepare(
        `INSERT INTO billing_ai_procurement
         (attempt_id, hold_id, credit_period_id, order_id, product, owner_kind, owner_id,
          actor_user_id, task_id, prompt_id, provider, model, upstream_request_id, pricing_version,
          usage_source, attribution, estimated_input_tokens, estimated_output_tokens,
          input_hit_tokens, input_miss_tokens, output_tokens, reserved_units, billed_units,
          released_units, cost_micro_cny, hold_overrun_micro_cny, abort_risk_micro_cny,
          fault_reason, occurred_at, created_at)
         VALUES (?, ?, ?, ?, 'WORK', 'USER', ?, ?, NULL, 'general.chat',
                 'deepseek', 'molis/deepseek-flash', ?, 'v2026.12', 'OFFICIAL', 'USER',
                 CAST(? AS INTEGER), CAST('0' AS INTEGER), CAST(? AS INTEGER),
                 CAST('0' AS INTEGER), CAST('0' AS INTEGER), CAST('10' AS INTEGER),
                 CAST('5' AS INTEGER), CAST('5' AS INTEGER), CAST('7' AS INTEGER),
                 CAST('0' AS INTEGER), CAST('0' AS INTEGER), NULL, ?, ?)`,
      )
      .bind(
        attempt,
        base.holdId,
        base.creditPeriodId,
        base.orderId,
        owner.id,
        owner.id,
        'big-up-' + index,
        big,
        big,
        baseTime + 60_000 + index,
        baseTime + 60_000 + index,
      )
      .run()
  }
  await cleanup(baseTime + 4 * 86_400_000)
  assert.deepEqual(
    await first(
      `SELECT CAST(estimated_input_tokens AS TEXT) AS estimated_input_tokens,
              CAST(input_hit_tokens AS TEXT) AS input_hit_tokens,
              CAST(cost_micro_cny AS TEXT) AS cost_micro_cny
       FROM billing_ai_monthly_rollup
       WHERE month='2027-01' AND provider='deepseek' AND model='molis/deepseek-flash'`,
    ),
    {
      estimated_input_tokens: '16014398509581986',
      input_hit_tokens: '16014398509561986',
      cost_micro_cny: '123214',
    },
  )
})

test('rollup cursor and sequence handling preserve 64-bit values beyond JavaScript safe integers', async (t) => {
  const helpers = await setup(t)
  const { db, rows, first, call, buy, cleanup } = helpers
  const order = await buy(baseTime, 'bigseq')
  const period = await first('SELECT id FROM billing_credit_period WHERE order_id=?', order.id)
  assert.ok(period?.id)
  const hold = await call(credits + '/holds', 201, {
    at: baseTime + 1_000,
    key: 'hold-bigseq',
    body: { ...usage('bigseq-job', baseTime + 1_000), amount: '1000' },
  })
  const base = {
    holdId: String(hold.hold.id),
    creditPeriodId: String(period.id),
    orderId: String(order.id),
  }
  async function insertBig(
    seq: string,
    attempt: string,
    occurredAt: number,
    provider = 'deepseek',
    model = 'molis/deepseek-flash',
    cost = '7',
  ) {
    await db
      .prepare(
        `INSERT INTO billing_ai_procurement
         (seq, attempt_id, hold_id, credit_period_id, order_id, product, owner_kind, owner_id,
          actor_user_id, task_id, prompt_id, provider, model, upstream_request_id, pricing_version,
          usage_source, attribution, estimated_input_tokens, estimated_output_tokens,
          input_hit_tokens, input_miss_tokens, output_tokens, reserved_units, billed_units,
          released_units, cost_micro_cny, hold_overrun_micro_cny, abort_risk_micro_cny,
          fault_reason, occurred_at, created_at)
         VALUES (${seq}, ${sqlText(attempt)}, ${sqlText(base.holdId)},
                 ${sqlText(base.creditPeriodId)}, ${sqlText(base.orderId)}, 'WORK', 'USER',
                 ${sqlText(owner.id)}, ${sqlText(owner.id)}, NULL, 'general.chat',
                 ${sqlText(provider)}, ${sqlText(model)}, ${sqlText('up-' + attempt)}, 'v2026.12',
                 'OFFICIAL', 'USER', CAST('100' AS INTEGER), CAST('10' AS INTEGER),
                 CAST('50' AS INTEGER), CAST('50' AS INTEGER), CAST('10' AS INTEGER),
                 CAST('1000' AS INTEGER), CAST('500' AS INTEGER), CAST('500' AS INTEGER),
                 CAST(${sqlText(cost)} AS INTEGER), CAST('0' AS INTEGER), CAST('0' AS INTEGER),
                 NULL, ${occurredAt}, ${occurredAt})`,
      )
      .run()
  }
  await insertBig(
    '10000000000000001',
    'bigseq-a',
    baseTime + 10_000,
    'deepseek',
    'molis/deepseek-flash',
    '7',
  )
  await insertBig(
    '10000000000000002',
    'bigseq-b',
    baseTime + 20_000,
    'deepseek',
    'molis/deepseek-flash',
    '11',
  )
  await insertBig(
    '10000000000000003',
    'bigseq-late',
    Date.UTC(2026, 11, 31, 15, 30),
    'openai',
    'molis/deepseek-v4-pro',
    '13',
  )

  await cleanup(baseTime + 4 * 86_400_000)
  assert.deepEqual(
    await rows(
      'SELECT CAST(seq AS TEXT) AS seq FROM billing_ai_procurement ORDER BY billing_ai_procurement.seq',
    ),
    [{ seq: '10000000000000001' }, { seq: '10000000000000002' }, { seq: '10000000000000003' }],
  )
  assert.deepEqual(
    await first(
      'SELECT CAST(last_seq AS TEXT) AS last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ),
    { last_seq: '10000000000000003' },
  )
  assert.deepEqual(
    await rows(
      `SELECT month, provider, model, CAST(call_count AS TEXT) AS call_count,
              CAST(cost_micro_cny AS TEXT) AS cost_micro_cny
       FROM billing_ai_monthly_rollup ORDER BY month, provider, model`,
    ),
    [
      {
        month: '2026-12',
        provider: 'openai',
        model: 'molis/deepseek-v4-pro',
        call_count: '1',
        cost_micro_cny: '13',
      },
      {
        month: '2027-01',
        provider: 'deepseek',
        model: 'molis/deepseek-flash',
        call_count: '2',
        cost_micro_cny: '18',
      },
    ],
  )
  assert.deepEqual(
    await first(
      `SELECT CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
              CAST(call_count AS TEXT) AS call_count
       FROM billing_period_cost_rollup`,
    ),
    { cost_micro_cny: '31', call_count: '3' },
  )

  // A later gap above the 64-bit cursor must continue without rescanning old rows.
  await insertBig(
    '10000000000000010',
    'bigseq-c',
    baseTime + 30_000,
    'deepseek',
    'molis/deepseek-flash',
    '17',
  )
  await cleanup(baseTime + 5 * 86_400_000)
  assert.deepEqual(
    await first(
      'SELECT CAST(last_seq AS TEXT) AS last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ),
    { last_seq: '10000000000000010' },
  )
  assert.deepEqual(
    await first(
      `SELECT CAST(call_count AS TEXT) AS call_count, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny
       FROM billing_ai_monthly_rollup
       WHERE month='2027-01' AND provider='deepseek' AND model='molis/deepseek-flash'`,
    ),
    { call_count: '3', cost_micro_cny: '35' },
  )

  // Concurrent runs advance the large cursor with guards and never double count.
  await insertBig(
    '10000000000000020',
    'bigseq-d',
    baseTime + 40_000,
    'deepseek',
    'molis/deepseek-flash',
    '19',
  )
  await insertBig(
    '10000000000000021',
    'bigseq-e',
    baseTime + 50_000,
    'deepseek',
    'molis/deepseek-flash',
    '23',
  )
  await Promise.all([cleanup(baseTime + 6 * 86_400_000), cleanup(baseTime + 6 * 86_400_000)])
  assert.deepEqual(
    await first(
      'SELECT CAST(last_seq AS TEXT) AS last_seq FROM billing_rollup_cursor WHERE job_name=?',
      'ai_procurement_rollup',
    ),
    { last_seq: '10000000000000021' },
  )
  assert.deepEqual(
    await first('SELECT CAST(MAX(seq) AS TEXT) AS max_seq FROM billing_ai_procurement'),
    { max_seq: '10000000000000021' },
  )
  assert.deepEqual(
    await first(
      `SELECT CAST(call_count AS TEXT) AS call_count, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny
       FROM billing_ai_monthly_rollup
       WHERE month='2027-01' AND provider='deepseek' AND model='molis/deepseek-flash'`,
    ),
    { call_count: '5', cost_micro_cny: '77' },
  )
  assert.deepEqual(
    await first(
      `SELECT CAST(cost_micro_cny AS TEXT) AS cost_micro_cny,
              CAST(call_count AS TEXT) AS call_count
       FROM billing_period_cost_rollup`,
    ),
    { cost_micro_cny: '90', call_count: '6' },
  )
  await cleanup(baseTime + 7 * 86_400_000)
  assert.deepEqual(
    await first(
      `SELECT CAST(call_count AS TEXT) AS call_count, CAST(cost_micro_cny AS TEXT) AS cost_micro_cny
       FROM billing_ai_monthly_rollup
       WHERE month='2027-01' AND provider='deepseek' AND model='molis/deepseek-flash'`,
    ),
    { call_count: '5', cost_micro_cny: '77' },
  )
})

test('monthly rollup separates tokenized calls from partial receipts and unresolved calls', async (t) => {
  const helpers = await setup(t)
  await seedBase(helpers)
  const at = baseTime + 20000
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
  }
  await helpers.settleCap({
    referenceId: 'v4-tokenized',
    attemptId: 'v4-tokenized',
    at,
    holdAmount: '10000',
    requested: '18400',
    procurementOverrides: {
      ...evidence,
      attribution: 'HOLD_OVERRUN',
      holdOverrunMicroCny: '8',
    },
  })
  for (const time of [at + 1000, at + 2000]) {
    await helpers.cleanup(time)
    assert.deepEqual(
      await helpers.first(
        'SELECT call_count, estimated_calls, partial_calls, pending_calls, billed_units FROM billing_ai_monthly_rollup',
      ),
      {
        call_count: 2,
        estimated_calls: 1,
        partial_calls: 0,
        pending_calls: 0,
        billed_units: 141690000,
      },
    )
  }
})
