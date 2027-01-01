import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const credits = '/internal/v1/credits'
const adminPrefix = '/internal/v1/admin'
const owner = { kind: 'USER', id: 'platform-billing-user' } as const
const adminId = 'platform-admin'
const baseTime = Date.UTC(2027, 0, 1)

type SendOptions = {
  method?: 'GET' | 'POST' | 'PUT'
  at?: number
  body?: unknown
  key?: string
  token?: string | null
  secret?: string | null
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
    taskId: 'task-1',
    promptId: 'general.chat',
    provider: 'deepseek',
    model: 'molis/deepseek-flash',
    upstreamRequestId: 'upstream-' + attemptId,
    pricingVersion: 'v2026.12',
    terminationReason: 'NORMAL_COMPLETE',
    usageSource: 'OFFICIAL',
    attribution: 'USER',
    estimatedInputTokens: '90000',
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
  const state = {
    adminAllowed: true,
    authDown: false,
    adminCalls: [] as { authorization: string | null; path: string }[],
  }
  const runtime = startRawRuntime({
    bindings: {
      MOLIS_ENVIRONMENT: 'test',
      MOLIS_INTERNAL_SECRET: secret,
    },
    auth: async (request: Request) => {
      assert.equal(request.headers.get('X-Molis-Internal-Secret'), secret)
      const path = new URL(request.url).pathname
      const authorization = request.headers.get('Authorization')
      if (path === '/internal/v1/platform/billing/authorize') {
        state.adminCalls.push({ authorization, path })
        if (state.authDown) return new Response(null, { status: 503 })
        if (authorization === 'Bearer admin-token') {
          if (!state.adminAllowed)
            return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
          return Response.json({
            data: { userId: adminId, permission: 'PLATFORM_PERMISSION_WRITE' },
          })
        }
        if (authorization === 'Bearer member-token')
          return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
        if (authorization === 'Bearer revoked-token')
          return Response.json({ error: { code: 'SESSION_EXPIRED' } }, { status: 401 })
        if (authorization === 'Bearer audit-token')
          return Response.json({ data: { userId: 'audit-user', permission: 'AUDIT_READ' } })
        return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 })
      }
      if (path === '/internal/v1/platform/audit/authorize')
        return Response.json({ data: { userId: owner.id, permission: 'AUDIT_READ' } })
      assert.equal(path, '/internal/v1/subjects/verify')
      const body = await request.json()
      const tenant = body.owner.kind === 'TENANT'
      const secondOwner = authorization === 'Bearer second-owner-token'
      const userOwner = secondOwner ? { kind: 'USER', id: 'second-owner' } : owner
      return Response.json({
        data: {
          userId: tenant ? 'team-admin' : userOwner.id,
          product: body.product,
          owner: tenant ? body.owner : userOwner,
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
    const {
      method = 'POST',
      at = baseTime,
      body,
      key,
      token = 'session',
      secret: requestSecret = secret,
      headers = {},
    } = options
    const response = await caller.fetch(origin + path, {
      method,
      headers: {
        ...(requestSecret !== null && { 'X-Molis-Internal-Secret': requestSecret }),
        'X-Test-Now': String(at),
        ...(key && { 'Idempotency-Key': key }),
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(token !== null && path.startsWith('/api/v1/') && { Authorization: `Bearer ${token}` }),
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

  async function admin(method: 'GET' | 'POST' | 'PUT', path: string, options: SendOptions = {}) {
    const { token = 'admin-token', ...rest } = options
    return send(adminPrefix + path, {
      ...rest,
      method,
      token: null,
      headers: {
        ...(token !== null && { Authorization: `Bearer ${token}` }),
        ...rest.headers,
      },
    })
  }

  async function adminCall(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    status = 200,
    options: SendOptions = {},
  ) {
    const result = await admin(method, path, options)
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
    planId: string,
    at: number,
    label: string,
    interval = 'MONTH',
    token = 'session',
  ) {
    const order = await call('/api/v1/orders', 201, {
      at,
      token,
      key: nextKey(`${label}-create`),
      body: { planId, interval },
    })
    const paid = await call(`/api/v1/orders/${order.id}/mock-pay`, 200, {
      at,
      token,
      key: nextKey(`${label}-pay`),
      body: {},
    })
    return { order, paid }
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

  return {
    runtime,
    db,
    caller,
    secret,
    state,
    send,
    call,
    admin,
    adminCall,
    rows,
    first,
    buy,
    settleCap,
    cleanup,
    nextKey,
  }
}

type Helpers = Awaited<ReturnType<typeof setup>>

test('admin routes enforce the private channel, current platform permission and strict input validation', async (t) => {
  const helpers = await setup(t)
  const { runtime, secret, state, send, admin, adminCall, db } = helpers

  const publicDenied = await runtime.dispatchFetch(origin + adminPrefix + '/pricing', {
    headers: {
      'X-Molis-Internal-Secret': secret,
      Authorization: 'Bearer admin-token',
    },
  })
  assert.equal(publicDenied.status, 404)
  await publicDenied.body?.cancel()

  for (const requestSecret of [null, 'wrong-secret']) {
    const denied = await send(adminPrefix + '/pricing', {
      method: 'GET',
      token: null,
      secret: requestSecret,
      headers: { Authorization: 'Bearer admin-token' },
    })
    assert.equal(denied.status, 404)
    assert.equal(denied.error?.code, 'NOT_FOUND')
  }
  assert.equal(state.adminCalls.length, 0)

  for (const [headers, status, code] of [
    [{ Authorization: 'Bearer unknown-token' }, 401, 'UNAUTHENTICATED'],
    [{ Authorization: 'Bearer member-token' }, 403, 'FORBIDDEN'],
    [{ Authorization: 'Bearer revoked-token' }, 401, 'SESSION_EXPIRED'],
    [{ Authorization: 'Bearer audit-token' }, 503, 'AUTH_UNAVAILABLE'],
    [{ Authorization: 'Token admin-token' }, 401, 'UNAUTHENTICATED'],
  ] as const) {
    const denied = await send(adminPrefix + '/pricing', {
      method: 'GET',
      token: null,
      headers,
    })
    assert.equal(denied.status, status, JSON.stringify(denied.body))
    assert.equal(denied.error?.code, code)
  }
  const onlyToken = await send(adminPrefix + '/pricing', {
    method: 'GET',
    token: null,
  })
  assert.equal(onlyToken.status, 401)

  for (const [header, value] of [
    ['Cookie', 'session=untrusted'],
    ['X-CSRF-Token', 'csrf'],
    ['X-Actor-User-Id', 'actor'],
  ] as const) {
    const before = state.adminCalls.length
    const denied = await send(adminPrefix + '/pricing', {
      method: 'GET',
      token: null,
      headers: {
        Authorization: 'Bearer admin-token',
        [header]: value,
      },
    })
    assert.equal(denied.status, 404, header)
    assert.equal(state.adminCalls.length, before)
  }

  state.authDown = true
  const unavailable = await send(adminPrefix + '/pricing', {
    method: 'GET',
    token: null,
    headers: { Authorization: 'Bearer admin-token' },
  })
  assert.equal(unavailable.status, 503)
  assert.equal(unavailable.error?.code, 'AUTH_UNAVAILABLE')
  state.authDown = false

  const pricing = await adminCall('GET', '/pricing')
  assert.deepEqual(pricing, {
    pricingVersion: 'v2026.12',
    currency: 'CNY',
    priceUnit: 'micro_cny_per_million_tokens',
    targetMarginBps: 1000,
    markupBps: 11500,
    markupMultiplier: '1.15',
    unitsPerMicroCny: '1000',
    models: [
      {
        model: 'molis/deepseek-flash',
        inputHitMicroCnyPerMillion: '40000',
        inputMissMicroCnyPerMillion: '2000000',
        outputMicroCnyPerMillion: '8000000',
        maxOutputTokens: 16384,
      },
      {
        model: 'molis/deepseek-v4-pro',
        inputHitMicroCnyPerMillion: '300000',
        inputMissMicroCnyPerMillion: '9000000',
        outputMicroCnyPerMillion: '27000000',
        maxOutputTokens: 32768,
      },
    ],
  })
  assert.equal(state.adminCalls.at(-1)?.authorization, 'Bearer admin-token')
  assert.equal(state.adminCalls.at(-1)?.path, '/internal/v1/platform/billing/authorize')

  for (const [method, path, options, status, code] of [
    ['GET', '/overview', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/overview?month=2027-01&month=2027-02', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/overview?month=2027-13', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/overview?month=0000-01', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/overview?month=2027-01&actorUserId=x', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/pricing?month=2027-01', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/orders?limit=0', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/orders?limit=101', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/orders?status=UNKNOWN', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/orders?cursor=bad', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/calls?usageSource=UNKNOWN', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/calls?model=molis/deepseek-flash&q=', {}, 400, 'INVALID_REQUEST'],
    ['GET', '/abuse?status=PAUSED', {}, 400, 'INVALID_REQUEST'],
    ['POST', '/abuse/state-1/release', {}, 400, 'INVALID_REQUEST'],
    ['PUT', '/statements/2027-13', { body: { statements: [] } }, 400, 'INVALID_REQUEST'],
    ['PUT', '/statements/2027-01', { key: 'k-bad-body', body: {} }, 400, 'INVALID_REQUEST'],
    [
      'PUT',
      '/statements/2027-01',
      {
        key: 'k-bad-amount',
        body: { statements: [{ provider: 'deepseek', actualCostMinor: 123, currency: 'CNY' }] },
      },
      400,
      'INVALID_REQUEST',
    ],
    [
      'PUT',
      '/statements/2027-01',
      {
        key: 'k-dup-provider',
        body: {
          statements: [
            { provider: 'deepseek', actualCostMinor: '1', currency: 'CNY' },
            { provider: 'deepseek', actualCostMinor: '2', currency: 'CNY' },
          ],
        },
      },
      400,
      'INVALID_REQUEST',
    ],
    ['GET', '/orders/missing', {}, 404, 'NOT_FOUND'],
    ['GET', '/calls/missing', {}, 404, 'NOT_FOUND'],
    ['POST', '/abuse/missing/release', { key: 'k-missing', body: {} }, 404, 'NOT_FOUND'],
    ['GET', '/unknown', {}, 404, 'NOT_FOUND'],
  ] as const) {
    const result = await admin(method as 'GET' | 'POST' | 'PUT', path as string, {
      ...(options as SendOptions),
    })
    assert.equal(result.status, status, `${method} ${path} ${JSON.stringify(result.body)}`)
    assert.equal(result.error?.code, code, `${method} ${path}`)
  }
  assert.equal(
    await db.prepare('SELECT COUNT(*) AS n FROM billing_provider_statement').first('n'),
    0,
  )
})

test('overview computes the 500 yuan sample, annual amortization, statements, refunds and fees', async (t) => {
  const helpers = await setup(t)
  const { db, adminCall, call, buy, settleCap, cleanup, nextKey } = helpers

  await db
    .prepare(
      `INSERT INTO billing_plan_version
       (plan_id, plan_version, product, owner_kind, name, currency,
        monthly_price_minor, yearly_price_minor, monthly_credits, ai_revenue_minor)
       VALUES ('work-finance-500', 1, 'WORK', 'USER', 'Finance 500', 'CNY',
               CAST('50000' AS INTEGER), CAST('500000' AS INTEGER),
               CAST('600000000000' AS INTEGER), CAST('50000' AS INTEGER))`,
    )
    .run()
  await db
    .prepare(
      `INSERT INTO billing_plan
       (plan_id, product, owner_kind, sale_status, current_version, updated_at)
       VALUES ('work-finance-500', 'WORK', 'USER', 'ON_SALE', 1, 0)`,
    )
    .run()

  assert.equal(
    (await call('/api/v1/catalog/plans', 200, { method: 'GET' })).items.find(
      (plan) => plan.planId === 'work-personal-pro',
    ).tierRank,
    2,
  )
  const { order } = await buy('work-finance-500', baseTime, 'finance500')
  assert.equal(order.amountMinor, '50000')
  assert.equal(order.aiRevenueMinor, '50000')

  const usageAt = baseTime + 12 * 3_600_000
  await settleCap({
    referenceId: 'usage-job',
    attemptId: 'attempt-500',
    at: usageAt,
    holdAmount: '500000000350',
    requested: '500000000350',
    procurementOverrides: {
      estimatedInputTokens: '90000',
      estimatedOutputTokens: '10000',
      inputHitTokens: '1',
      inputMissTokens: '217391304',
      outputTokens: '0',
      costMicroCny: '434782609',
    },
  })
  const faultAt = usageAt + 1_000
  await settleCap({
    referenceId: 'fault-job',
    attemptId: 'attempt-loss',
    at: faultAt,
    holdAmount: '1',
    requested: '0',
    procurementOverrides: {
      terminationReason: 'PLATFORM_FAULT',
      usageSource: 'ZERO',
      attribution: 'PLATFORM_FAULT',
      estimatedInputTokens: '0',
      estimatedOutputTokens: '0',
      inputHitTokens: '0',
      inputMissTokens: '0',
      outputTokens: '0',
      costMicroCny: '10000000',
      faultReason: 'CONTENT_COMMIT_FAILED',
    },
  })
  const runAt = baseTime + 4 * 86_400_000
  await cleanup(runAt)

  const firstOverview = await adminCall('GET', '/overview?month=2027-01', 200, { at: runAt })
  assert.equal(firstOverview.month, '2027-01')
  assert.equal(firstOverview.hasData, true)
  assert.deepEqual(firstOverview.revenue, {
    grossRevenueMinor: '50000',
    aiRevenueMinor: '50000',
    refundMinor: '0',
    paymentFeeMinor: '300',
    netRevenueMinor: '49700',
  })
  assert.equal(firstOverview.netRevenueMinor, '49700')
  assert.equal(firstOverview.totalCostMicroCny, '444782609')
  assert.equal(firstOverview.totalCostMinor, '44478')
  assert.equal(firstOverview.grossMarginBps, 1051)
  assert.equal(firstOverview.targetMarginBps, 1000)
  assert.equal(firstOverview.netProfitMicroCny, '52217391')
  assert.equal(firstOverview.costSource, 'ESTIMATED_ROLLUP')
  assert.equal(firstOverview.estimated, true)
  assert.deepEqual(firstOverview.missingProviders, ['deepseek'])
  assert.deepEqual(firstOverview.costAttribution, {
    userCostMicroCny: '434782609',
    platformFaultCostMicroCny: '10000000',
    holdOverrunMicroCny: '0',
    abortRiskMicroCny: '0',
  })
  assert.deepEqual(firstOverview.budgetTokens, {
    estimatedTotalTokens: '100000',
    actualTotalTokens: '217391305',
    diff: '217291305',
    overBudget: true,
  })
  assert.equal(firstOverview.providers.length, 1)
  assert.deepEqual(
    {
      provider: firstOverview.providers[0].provider,
      costSource: firstOverview.providers[0].costSource,
      missingStatement: firstOverview.providers[0].missingStatement,
      callCount: firstOverview.providers[0].callCount,
      estimatedCostMicroCny: firstOverview.providers[0].estimatedCostMicroCny,
      effectiveCostMicroCny: firstOverview.providers[0].effectiveCostMicroCny,
      platformFaultCostMicroCny: firstOverview.providers[0].platformFaultCostMicroCny,
      models: firstOverview.providers[0].models.map((model: any) => ({
        model: model.model,
        callCount: model.callCount,
        budgetTokenDiff: model.budgetTokenDiff,
        costMicroCny: model.costMicroCny,
      })),
    },
    {
      provider: 'deepseek',
      costSource: 'ESTIMATED_ROLLUP',
      missingStatement: true,
      callCount: 2,
      estimatedCostMicroCny: '444782609',
      effectiveCostMicroCny: '444782609',
      platformFaultCostMicroCny: '10000000',
      models: [
        {
          model: 'molis/deepseek-flash',
          callCount: 2,
          budgetTokenDiff: '217291305',
          costMicroCny: '444782609',
        },
      ],
    },
  )
  assert.equal(firstOverview.aggregationUpdatedAt, runAt)
  assert.equal(firstOverview.rollupCursor.updatedAt, runAt)

  const statementBody = {
    statements: [
      { provider: 'deepseek', actualCostMinor: '44478', currency: 'CNY', note: 'January bill' },
    ],
  }
  const saved = await adminCall('PUT', '/statements/2027-01', 200, {
    at: runAt + 1_000,
    key: 'statement-key-1',
    body: statementBody,
  })
  assert.deepEqual(saved, {
    month: '2027-01',
    savedAt: runAt + 1_000,
    statements: [
      {
        provider: 'deepseek',
        actualCostMinor: '44478',
        currency: 'CNY',
        note: 'January bill',
        updatedBy: adminId,
        updatedAt: runAt + 1_000,
      },
    ],
  })
  assert.deepEqual(
    await helpers.first(
      `SELECT provider, currency, CAST(actual_cost_minor AS TEXT) AS actual_cost_minor, note,
              updated_by, updated_at FROM billing_provider_statement WHERE month='2027-01'`,
    ),
    {
      provider: 'deepseek',
      currency: 'CNY',
      actual_cost_minor: '44478',
      note: 'January bill',
      updated_by: adminId,
      updated_at: runAt + 1_000,
    },
  )
  assert.equal(
    await helpers
      .first(
        `SELECT COUNT(*) AS n FROM billing_audit
       WHERE operation='billing.admin.statements.save' AND target_id='2027-01'
         AND actor_user_id=? AND calling_service='billing-admin'`,
        adminId,
      )
      .then((row) => row?.n),
    1,
  )
  assert.deepEqual(
    await helpers
      .first(
        `SELECT operation, actor_user_id, response_status FROM billing_idempotency_receipt
       WHERE idempotency_key='statement-key-1'`,
      )
      .then((row) => ({ ...row })),
    {
      operation: 'billing.admin.statements.save',
      actor_user_id: adminId,
      response_status: 200,
    },
  )
  assert.deepEqual(
    await adminCall('PUT', '/statements/2027-01', 200, {
      at: runAt + 2_000,
      key: 'statement-key-1',
      body: statementBody,
    }),
    saved,
  )
  const conflict = await helpers.admin('PUT', '/statements/2027-01', {
    at: runAt + 3_000,
    key: 'statement-key-1',
    body: {
      statements: [{ provider: 'deepseek', actualCostMinor: '44479', currency: 'CNY' }],
    },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.error?.code, 'IDEMPOTENCY_CONFLICT')

  const statedOverview = await adminCall('GET', '/overview?month=2027-01', 200, { at: runAt })
  assert.equal(statedOverview.costSource, 'STATEMENT')
  assert.equal(statedOverview.estimated, false)
  assert.deepEqual(statedOverview.missingProviders, [])
  assert.equal(statedOverview.totalCostMicroCny, '444780000')
  assert.equal(statedOverview.totalCostMinor, '44478')
  assert.equal(statedOverview.grossMarginBps, 1051)
  assert.deepEqual(statedOverview.costAttribution, {
    userCostMicroCny: '434780000',
    platformFaultCostMicroCny: '10000000',
    holdOverrunMicroCny: '0',
    abortRiskMicroCny: '0',
  })
  assert.equal(statedOverview.providers[0].costSource, 'STATEMENT')
  assert.equal(statedOverview.providers[0].estimatedCostMicroCny, '444782609')
  assert.equal(statedOverview.providers[0].effectiveCostMicroCny, '444780000')
  assert.equal(statedOverview.providers[0].statementCostMinor, '44478')

  const large = '10000000000000001'
  const largeSaved = await adminCall('PUT', '/statements/2027-02', 200, {
    at: runAt + 4_000,
    key: 'statement-key-large',
    body: {
      statements: [{ provider: 'openai', actualCostMinor: large, currency: 'USD' }],
    },
  })
  assert.equal(largeSaved.statements[0].actualCostMinor, large)
  assert.equal(
    await helpers
      .first(
        `SELECT CAST(actual_cost_minor AS TEXT) AS actual_cost_minor
       FROM billing_provider_statement WHERE month='2027-02' AND provider='openai'`,
      )
      .then((row) => row?.actual_cost_minor),
    large,
  )
  const largeOverview = await adminCall('GET', '/overview?month=2027-02', 200, { at: runAt })
  assert.equal(largeOverview.costSource, 'STATEMENT')
  assert.equal(largeOverview.totalCostMicroCny, '100000000000000010000')
  assert.equal(largeOverview.hasData, true)
  assert.equal(largeOverview.revenue.grossRevenueMinor, '0')
  assert.equal(largeOverview.grossMarginBps, null)

  const emptyOverview = await adminCall('GET', '/overview?month=2027-03', 200, { at: runAt })
  assert.equal(emptyOverview.hasData, false)
  assert.equal(emptyOverview.totalCostMicroCny, '0')
  assert.equal(emptyOverview.grossMarginBps, null)
  assert.deepEqual(emptyOverview.missingProviders, [])
})

// The credit refresh is at Shanghai midnight, including the year crossing.
// Expected amounts are in fen for a 190 yuan year followed by a 69 yuan month.
for (const [label, index, offset, expectedGross, expectedAi] of [
  ['before refresh', 1, -1, 25900, 5500],
  ['revoked at refresh', 1, 0, 24317, 5000],
  ['after refresh', 1, 1, 24317, 5500],
  ['sixth month', 5, 1, 17985, 5500],
  ['eleventh month', 10, 1, 10070, 5500],
  ['last month', 11, 1, 8487, 5500],
] as const) {
  test('annual upgrade revenue closes once: ' + label, async (t) => {
    const { buy, call, adminCall, nextKey, cleanup } = await setup(t)
    const boundary = (i: number) => Date.UTC(2026, 11 + i, 1, -8)
    const start = boundary(0)
    const cut = boundary(index) + offset
    const { order } = await buy('work-personal-sync', start, 'old', 'YEAR')
    const elapsed = offset < 0 ? index - 1 : index
    for (let i = 1; i < index; i++) await cleanup(boundary(i))
    const { paid } = await buy('work-personal-pro', cut, 'upgrade')
    assert.equal(paid.paidAt, cut)
    await call('/api/v1/orders/' + paid.id + '/mock-pay', 200, {
      at: cut + 1,
      key: nextKey('confirm-again'),
      body: {},
    })
    const at = boundary(14)
    await cleanup(at)
    const report = (i: number) =>
      adminCall(
        'GET',
        '/overview?month=' + new Date(boundary(i) + 8 * 3600000).toISOString().slice(0, 7),
        200,
        { at },
      )
    const current = await report(elapsed)
    const fee = elapsed === 0 ? 155 : 41
    assert.deepEqual(current.revenue, {
      grossRevenueMinor: String(expectedGross),
      aiRevenueMinor: String(expectedAi),
      refundMinor: '0',
      paymentFeeMinor: String(fee),
      netRevenueMinor: String(expectedGross - fee),
    })
    assert.equal(current.grossRevenueMinor, current.revenue.grossRevenueMinor)
    assert.equal(current.aiRevenueMinor, current.revenue.aiRevenueMinor)
    assert.equal(current.netProfitMicroCny, String((expectedGross - fee) * 10000))
    assert.equal(current.grossMarginBps, 10000)
    assert.deepEqual((await report(elapsed)).revenue, current.revenue)
    let gross = expectedGross
    for (let i = 0; i < elapsed; i++) {
      const previous = await report(i)
      assert.equal(previous.revenue.grossRevenueMinor, '1583')
      gross += Number(previous.revenue.grossRevenueMinor)
    }
    assert.equal(gross, 25900)
    assert.equal((await report(elapsed + 1)).revenue.grossRevenueMinor, '0')
    const detail = await adminCall('GET', '/orders/' + order.id, 200, { at })
    assert.deepEqual(detail.revenue.periodRevenueMinor, [...Array(11).fill('1583'), '1587'])
    assert.equal(detail.creditPeriods.length, elapsed + 1)
    assert.equal(
      detail.creditPeriods.filter((p: { status: string }) => p.status === 'REVOKED').length,
      offset === 0 ? 1 : 0,
    )
  })
}

test('annual upgrade revenue posts in the payment month and keeps the new annual schedule', async (t) => {
  const { buy, call, adminCall, nextKey, cleanup } = await setup(t)
  const start = Date.UTC(2026, 11, 31, 14)
  const cut = start + 3 * 3600000
  await buy('work-personal-sync', start, 'old', 'YEAR')
  const read = (month: string) => adminCall('GET', '/overview?month=' + month, 200, { at: cut })
  const dec = await read('2026-12')
  const pending = await call('/api/v1/orders', 201, {
    at: cut - 1,
    key: nextKey('create'),
    body: { planId: 'work-personal-pro', interval: 'YEAR' },
  })
  const payment = '/api/v1/orders/' + pending.id + '/mock-pay'
  assert.equal((await read('2027-01')).hasData, false)
  await call(payment, 503, {
    at: cut,
    key: nextKey('rollback'),
    body: {},
    headers: { 'X-Test-Fail-After-Grant': '1' },
  })
  assert.equal((await read('2027-01')).hasData, false)
  await call(payment, 200, { at: cut, key: nextKey('paid'), body: {} })
  assert.deepEqual((await read('2026-12')).revenue, dec.revenue)
  assert.equal(dec.revenue.grossRevenueMinor, '1583')
  const jan = await read('2027-01')
  assert.deepEqual(jan.revenue, {
    grossRevenueMinor: '23167',
    aiRevenueMinor: '5000',
    refundMinor: '0',
    paymentFeeMinor: '414',
    netRevenueMinor: '22753',
  })
  const at = Date.UTC(2027, 1, 5)
  await cleanup(at)
  const feb = await adminCall('GET', '/overview?month=2027-02', 200, { at })
  assert.equal(feb.revenue.grossRevenueMinor, '5750')
  assert.equal(feb.revenue.aiRevenueMinor, '5000')
})

test('annual upgrade revenue ignores expired team checkouts and concurrent replays', async (t) => {
  const { call, adminCall, nextKey } = await setup(t)
  const scope = '?ownerKind=TENANT&ownerId=annual-closeout-team'
  const order = (planId: string, interval: string, at: number) =>
    call('/api/v1/orders' + scope, 201, {
      at,
      key: nextKey('team-order'),
      body: { planId, interval },
    })
  const pay = (id: string, at: number, status = 200) =>
    call('/api/v1/orders/' + id + '/mock-pay' + scope, status, {
      at,
      key: nextKey('team-pay'),
      body: {},
    })
  const read = (at: number) => adminCall('GET', '/overview?month=2027-01', 200, { at })
  const first = await order('work-team-starter', 'YEAR', baseTime)
  await pay(first.id, baseTime)
  const stale = await order('work-team-growth', 'MONTH', baseTime + 1)
  const deadline = stale.paymentExpiresAt
  await pay(stale.id, deadline, 409)
  const before = await read(deadline)
  assert.equal(before.revenue.grossRevenueMinor, '16583')
  assert.equal(before.revenue.aiRevenueMinor, '15000')
  const upgrade = await order('work-team-growth', 'MONTH', deadline + 1)
  const cut = deadline + 2
  const replies = await Promise.all([pay(upgrade.id, cut), pay(upgrade.id, cut)])
  assert.deepEqual(replies[0], replies[1])
  assert.deepEqual((await read(cut)).revenue, {
    grossRevenueMinor: '248900',
    aiRevenueMinor: '55000',
    refundMinor: '0',
    paymentFeeMinor: '1493',
    netRevenueMinor: '247407',
  })
})

test('annual orders amortize over twelve Shanghai months, refunds and negative revenue stay explicit', async (t) => {
  const helpers = await setup(t)
  const { adminCall, call, buy, cleanup, nextKey } = helpers
  await buy('work-personal-sync', baseTime, 'annual', 'YEAR')

  for (let month = 1; month < 12; month++) {
    await cleanup(Date.UTC(2027, month, 1, 1, 0, 0))
  }
  assert.deepEqual(
    await helpers.rows(
      `SELECT month_index, CAST(granted AS TEXT) AS granted, status
       FROM billing_credit_period ORDER BY month_index`,
    ),
    Array.from({ length: 12 }, (_, index) => ({
      month_index: index,
      granted: '5000000000',
      status: index === 11 ? 'ACTIVE' : 'EXPIRED',
    })),
  )

  const monthlyRevenue = [
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1583',
    '1587',
  ]
  for (let month = 1; month <= 12; month++) {
    const overview = await adminCall(
      'GET',
      `/overview?month=2027-${String(month).padStart(2, '0')}`,
      200,
      { at: Date.UTC(2027, month - 1, 15) },
    )
    assert.equal(overview.revenue.grossRevenueMinor, monthlyRevenue[month - 1], `month ${month}`)
    assert.equal(overview.revenue.paymentFeeMinor, month === 1 ? '114' : '0', `fee month ${month}`)
    assert.equal(
      overview.revenue.netRevenueMinor,
      month === 1 ? '1469' : monthlyRevenue[month - 1],
      `net month ${month}`,
    )
  }

  const renewal = await call('/api/v1/orders', 201, {
    at: Date.UTC(2027, 11, 1, 0, 0, 0),
    key: nextKey('future-create'),
    body: { planId: 'work-personal-sync', interval: 'MONTH' },
  })
  assert.equal(renewal.amountMinor, '1900')
  const paidRenewal = await call(`/api/v1/orders/${renewal.id}/mock-pay`, 200, {
    at: Date.UTC(2027, 11, 1, 0, 0, 0),
    key: nextKey('future-pay'),
    body: {},
  })
  assert.equal(paidRenewal.servicePeriod.startsAt, Date.UTC(2028, 0, 1))
  const refunded = await call(`/api/v1/orders/${renewal.id}/refund`, 200, {
    at: Date.UTC(2027, 11, 2, 0, 0, 0),
    key: nextKey('future-refund'),
    body: {},
  })
  assert.equal(refunded.status, 'REFUNDED')
  assert.equal(
    await helpers
      .first('SELECT COUNT(*) AS n FROM billing_credit_period WHERE order_id=?', renewal.id)
      .then((row) => row?.n),
    0,
  )

  const december = await adminCall('GET', '/overview?month=2027-12', 200, {
    at: Date.UTC(2027, 11, 2, 1, 0, 0),
  })
  assert.deepEqual(december.revenue, {
    grossRevenueMinor: '1587',
    aiRevenueMinor: '500',
    refundMinor: '1900',
    paymentFeeMinor: '11',
    netRevenueMinor: '-324',
  })
  assert.equal(december.grossMarginBps, null)
  assert.equal(december.netProfitMicroCny, '-3240000')
  assert.equal(december.hasData, true)

  const annualOrders = await adminCall('GET', '/orders?status=PAID', 200, {
    at: Date.UTC(2027, 11, 2, 1, 0, 0),
  })
  assert.equal(annualOrders.items.length, 1)
  const annualDetail = await adminCall('GET', `/orders/${annualOrders.items[0].id}`, 200, {
    at: Date.UTC(2027, 11, 2, 1, 0, 0),
  })
  assert.deepEqual(annualDetail.revenue.periodRevenueMinor, [...Array(11).fill('1583'), '1587'])
  assert.equal(annualDetail.creditPeriods.length, 12)
  assert.equal(annualDetail.paymentSummary.paymentFeeMinor, '114')
  assert.equal(annualDetail.refundable, false)
})

test('admin orders, calls, abuse, refund receipt replay and live revocation work end to end', async (t) => {
  const helpers = await setup(t)
  const { db, admin, adminCall, call, buy, settleCap, cleanup, state, nextKey } = helpers
  const { order: firstOrder } = await buy('work-personal-pro', baseTime, 'first')

  const renewal = await call('/api/v1/orders', 201, {
    at: Date.UTC(2027, 0, 15),
    key: nextKey('renewal-create'),
    body: { planId: 'work-personal-pro', interval: 'MONTH' },
  })
  const paidRenewal = await call(`/api/v1/orders/${renewal.id}/mock-pay`, 200, {
    at: Date.UTC(2027, 0, 15),
    key: nextKey('renewal-pay'),
    body: {},
  })
  assert.equal(paidRenewal.servicePeriod.startsAt, Date.UTC(2027, 1, 1))
  assert.equal(paidRenewal.refundable, true)

  const activeRefund = await admin('POST', `/orders/${firstOrder.id}/refund`, {
    at: Date.UTC(2027, 0, 20),
    key: 'active-refund',
    body: {},
  })
  assert.equal(activeRefund.status, 409)
  assert.equal(activeRefund.error?.code, 'ORDER_NOT_REFUNDABLE')

  const refundAt = Date.UTC(2027, 0, 20, 12, 0, 0)
  const refunded = await adminCall('POST', `/orders/${renewal.id}/refund`, 200, {
    at: refundAt,
    key: 'admin-refund-1',
    body: {},
  })
  assert.equal(refunded.id, renewal.id)
  assert.equal(refunded.status, 'REFUNDED')
  assert.equal(refunded.refundedAt, refundAt)
  assert.equal(refunded.servicePeriod.startsAt, Date.UTC(2027, 1, 1))
  assert.equal(refunded.servicePeriod.revokedAt, refundAt)
  assert.equal(refunded.servicePeriod.revokedAt < refunded.servicePeriod.startsAt, true)

  const refundAudit = await helpers.first(
    `SELECT calling_service, actor_user_id, operation, target_id, product, owner_kind, owner_id,
            details_json FROM billing_audit
     WHERE operation='billing.admin.order.refund' AND target_id=?`,
    renewal.id,
  )
  assert.equal(refundAudit?.calling_service, 'billing-admin')
  assert.equal(refundAudit?.actor_user_id, adminId)
  assert.equal(refundAudit?.owner_id, owner.id)
  const refundDetails = JSON.parse(String(refundAudit?.details_json))
  assert.equal(refundDetails.feeMinor, '0')
  assert.equal(refundDetails.aiRevenueMinor, '5000')
  assert.deepEqual(refundDetails.periodRevenueMinor, ['6900'])
  assert.equal(refundDetails.replay, false)
  assert.deepEqual(
    await helpers
      .first(
        `SELECT calling_service, actor_user_id, operation, response_status
       FROM billing_idempotency_receipt WHERE idempotency_key='admin-refund-1'`,
      )
      .then((row) => ({ ...row })),
    {
      calling_service: 'billing-admin',
      actor_user_id: adminId,
      operation: 'billing.admin.order.refund',
      response_status: 200,
    },
  )
  assert.deepEqual(
    await adminCall('POST', `/orders/${renewal.id}/refund`, 200, {
      at: refundAt + 60_000,
      key: 'admin-refund-1',
      body: {},
    }),
    refunded,
  )
  const replayOtherKey = await admin('POST', `/orders/${renewal.id}/refund`, {
    at: refundAt + 120_000,
    key: 'admin-refund-2',
    body: {},
  })
  assert.equal(replayOtherKey.status, 409)
  assert.equal(replayOtherKey.error?.code, 'ORDER_NOT_REFUNDABLE')
  assert.equal(
    await helpers
      .first(
        `SELECT COUNT(*) AS n FROM billing_audit
       WHERE operation='billing.admin.order.refund' AND target_id=?`,
        renewal.id,
      )
      .then((row) => row?.n),
    1,
  )
  for (const [options, status] of [
    [{ body: {} }, 400],
    [{ key: '', body: {} }, 400],
    [{ key: 'admin-refund-bad', body: { unexpected: true } }, 400],
  ] as const) {
    const invalid = await admin('POST', `/orders/${renewal.id}/refund`, {
      ...(options as SendOptions),
      at: refundAt + 180_000,
    })
    assert.equal(invalid.status, status, JSON.stringify(invalid.body))
  }
  const missing = await admin('POST', '/orders/missing-order/refund', {
    at: refundAt,
    key: 'missing-order',
    body: {},
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.error?.code, 'NOT_FOUND')

  const firstAt = Date.UTC(2027, 0, 10, 12, 0, 0)
  await settleCap({
    referenceId: 'call-job',
    attemptId: 'attempt-call',
    at: firstAt,
    holdAmount: '1000000000',
    requested: '141680000',
  })
  const abuseAt = Date.UTC(2027, 0, 11, 12, 0, 0)
  await settleCap({
    referenceId: 'abuse-job',
    attemptId: 'attempt-abuse',
    at: abuseAt,
    holdAmount: '72680000',
    requested: '72680000',
    procurementOverrides: {
      terminationReason: 'USER_ABORT',
      usageSource: 'PARTIAL_OFFICIAL',
      usageEvidence: 'VVVM',
      inputMissTokens: '30000',
      outputTokens: '0',
      estimatedInputTokens: '200000',
      estimatedOutputTokens: '50000',
      costMicroCny: '63200',
      abortRiskMicroCny: '1000000',
    },
  })
  await cleanup(Date.UTC(2027, 0, 12))

  assert.deepEqual(
    await helpers.first(
      `SELECT owner_kind, owner_id, actor_user_id, day_key, status, policy, trigger_reason,
              CAST(daily_risk_micro_cny AS TEXT) AS daily_risk_micro_cny
       FROM billing_abuse_state`,
    ),
    {
      owner_kind: 'USER',
      owner_id: owner.id,
      actor_user_id: owner.id,
      day_key: '2027-01-11',
      status: 'LIMITED',
      policy: 'FORCE_NON_STREAM_AND_CAP_INPUT',
      trigger_reason: 'DAILY_RISK',
      daily_risk_micro_cny: '1000000',
    },
  )

  const calls = await adminCall('GET', '/calls', 200, { at: abuseAt + 3_600_000 })
  assert.equal(calls.items.length, 2)
  assert.equal(calls.nextCursor, null)
  assert.equal(calls.items[0].attemptId, 'attempt-abuse')
  assert.equal(calls.items[0].terminationReason, 'USER_ABORT')
  assert.equal(calls.items[0].meteringStatus, 'PARTIAL')
  assert.equal(calls.items[0].usageEvidence, 'VVVM')
  assert.equal(calls.items[1].meteringStatus, 'CONFIRMED')
  assert.equal(calls.items[1].attemptId, 'attempt-call')
  assert.deepEqual(
    {
      attemptId: calls.items[1].attemptId,
      ownerKind: calls.items[1].ownerKind,
      ownerId: calls.items[1].ownerId,
      orderId: calls.items[1].orderId,
      provider: calls.items[1].provider,
      model: calls.items[1].model,
      usageSource: calls.items[1].usageSource,
      attribution: calls.items[1].attribution,
      estimatedTotalTokens: calls.items[1].estimatedTotalTokens,
      actualTotalTokens: calls.items[1].actualTotalTokens,
      budgetTokenDiff: calls.items[1].budgetTokenDiff,
      reservedUnits: calls.items[1].reservedUnits,
      billedUnits: calls.items[1].billedUnits,
      releasedUnits: calls.items[1].releasedUnits,
      costMicroCny: calls.items[1].costMicroCny,
    },
    {
      attemptId: 'attempt-call',
      ownerKind: 'USER',
      ownerId: owner.id,
      orderId: firstOrder.id,
      provider: 'deepseek',
      model: 'molis/deepseek-flash',
      usageSource: 'OFFICIAL',
      attribution: 'USER',
      estimatedTotalTokens: '100000',
      actualTotalTokens: '110000',
      budgetTokenDiff: '10000',
      reservedUnits: '1000000000',
      billedUnits: '141680000',
      releasedUnits: '858320000',
      costMicroCny: '123200',
    },
  )
  assert.equal(calls.items[0].estimatedTotalTokens, '250000')
  assert.equal(calls.items[0].actualTotalTokens, '110000')
  assert.equal(calls.items[0].budgetTokenDiff, '-140000')

  const julyQuery = 'month=2027-02'
  assert.equal(
    (await adminCall('GET', `/calls?${julyQuery}`, 200, { at: abuseAt })).items.length,
    0,
  )
  for (const [query, count] of [
    ['month=2027-01', 2],
    ['provider=deepseek&model=molis%2Fdeepseek-flash', 2],
    [`ownerKind=USER&ownerId=${owner.id}`, 2],
    [`actorUserId=${owner.id}`, 2],
    [`orderId=${firstOrder.id}`, 2],
    ['taskId=task-1', 2],
    ['promptId=general.chat', 2],
    ['usageSource=OFFICIAL', 1],
    ['usageSource=PARTIAL_OFFICIAL', 1],
    ['attribution=USER', 2],
    ['attribution=PLATFORM_FAULT', 0],
    ['q=attempt-abuse', 1],
    ['q=missing-search', 0],
  ] as const) {
    const filtered = await adminCall('GET', `/calls?${query}`, 200, { at: abuseAt })
    assert.equal(filtered.items.length, count, query)
  }
  const firstPage = await adminCall('GET', '/calls?limit=1', 200, { at: abuseAt })
  assert.equal(firstPage.items.length, 1)
  assert.equal(firstPage.items[0].attemptId, 'attempt-abuse')
  assert.equal(typeof firstPage.nextCursor, 'string')
  const secondPage = await adminCall(
    'GET',
    `/calls?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
    200,
    { at: abuseAt },
  )
  assert.equal(secondPage.items.length, 1)
  assert.equal(secondPage.items[0].attemptId, 'attempt-call')
  assert.equal(secondPage.nextCursor, null)

  const callDetail = await adminCall('GET', '/calls/attempt-call', 200, { at: abuseAt })
  assert.equal(callDetail.attemptId, 'attempt-call')
  assert.equal(callDetail.meteringStatus, 'CONFIRMED')
  assert.equal(callDetail.hold.id, calls.items[1].holdId)
  assert.equal(callDetail.hold.status, 'CLOSED')
  assert.equal(callDetail.hold.settled, '141680000')
  assert.equal(callDetail.creditPeriod.id, callDetail.creditPeriodId)
  assert.equal(callDetail.order.id, firstOrder.id)
  assert.deepEqual(callDetail.reconciliationDiffs, [])
  const callDetailQuery = await admin('GET', '/calls/attempt-call?month=2027-01', {
    at: abuseAt,
  })
  assert.equal(callDetailQuery.status, 400)

  const abuseAtAdmin = abuseAt + 3_600_000
  const abuse = await adminCall('GET', '/abuse?status=LIMITED', 200, { at: abuseAtAdmin })
  assert.equal(abuse.items.length, 1)
  const stateId = abuse.items[0].id
  assert.deepEqual(
    {
      ownerKind: abuse.items[0].ownerKind,
      ownerId: abuse.items[0].ownerId,
      actorUserId: abuse.items[0].actorUserId,
      dayKey: abuse.items[0].dayKey,
      consecutiveAborts: abuse.items[0].consecutiveAborts,
      dailyRiskMicroCny: abuse.items[0].dailyRiskMicroCny,
      status: abuse.items[0].status,
      policy: abuse.items[0].policy,
      triggerReason: abuse.items[0].triggerReason,
    },
    {
      ownerKind: 'USER',
      ownerId: owner.id,
      actorUserId: owner.id,
      dayKey: '2027-01-11',
      consecutiveAborts: 1,
      dailyRiskMicroCny: '1000000',
      status: 'LIMITED',
      policy: 'FORCE_NON_STREAM_AND_CAP_INPUT',
      triggerReason: 'DAILY_RISK',
    },
  )
  assert.deepEqual(abuse.stats, {
    totalCount: 1,
    limitedCount: 1,
    consecutiveAbortSubjects: 1,
    consecutiveAbortsTotal: 1,
    dailyRiskMicroCny: '1000000',
    releasedCount: 0,
  })
  for (const [query, count] of [
    [`ownerKind=USER&ownerId=${owner.id}`, 1],
    [`actorUserId=${owner.id}`, 1],
    [`q=${owner.id}`, 1],
    ['status=NORMAL', 0],
  ] as const) {
    const filtered = await adminCall('GET', `/abuse?${query}`, 200, { at: abuseAtAdmin })
    assert.equal(filtered.items.length, count, query)
  }

  const releaseAt = abuseAt + 7_200_000
  const released = await adminCall('POST', `/abuse/${stateId}/release`, 200, {
    at: releaseAt,
    key: 'release-key-1',
    body: {},
  })
  assert.deepEqual(
    {
      id: released.id,
      status: released.status,
      policy: released.policy,
      consecutiveAborts: released.consecutiveAborts,
      dailyRiskMicroCny: released.dailyRiskMicroCny,
      releasedAt: released.releasedAt,
      releasedBy: released.releasedBy,
      changed: released.changed,
    },
    {
      id: stateId,
      status: 'NORMAL',
      policy: 'NORMAL',
      consecutiveAborts: 0,
      dailyRiskMicroCny: '0',
      releasedAt: releaseAt,
      releasedBy: adminId,
      changed: true,
    },
  )
  const releaseAudit = await helpers.first(
    `SELECT actor_user_id, operation, target_id, details_json FROM billing_audit
     WHERE operation='billing.admin.abuse.release' AND target_id=?`,
    stateId,
  )
  assert.equal(releaseAudit?.actor_user_id, adminId)
  assert.equal(JSON.parse(String(releaseAudit?.details_json)).changed, true)
  assert.deepEqual(
    await helpers
      .first(
        `SELECT operation, response_status FROM billing_idempotency_receipt
       WHERE idempotency_key='release-key-1'`,
      )
      .then((row) => ({ ...row })),
    { operation: 'billing.admin.abuse.release', response_status: 200 },
  )
  assert.deepEqual(
    await adminCall('POST', `/abuse/${stateId}/release`, 200, {
      at: releaseAt + 1_000,
      key: 'release-key-1',
      body: {},
    }),
    released,
  )
  const secondRelease = await adminCall('POST', `/abuse/${stateId}/release`, 200, {
    at: releaseAt + 2_000,
    key: 'release-key-2',
    body: {},
  })
  assert.equal(secondRelease.changed, false)
  assert.equal(secondRelease.releasedAt, releaseAt)
  assert.equal(secondRelease.releasedBy, adminId)
  assert.equal(secondRelease.updatedAt, releaseAt)
  assert.equal(
    await helpers
      .first(
        `SELECT COUNT(*) AS n FROM billing_audit
       WHERE operation='billing.admin.abuse.release' AND target_id=?`,
        stateId,
      )
      .then((row) => row?.n),
    2,
  )
  const afterRelease = await adminCall('GET', '/abuse', 200, {
    at: releaseAt + 3_000,
  })
  assert.deepEqual(afterRelease.stats, {
    totalCount: 1,
    limitedCount: 0,
    consecutiveAbortSubjects: 0,
    consecutiveAbortsTotal: 0,
    dailyRiskMicroCny: '0',
    releasedCount: 1,
  })
  assert.equal(afterRelease.items[0].status, 'NORMAL')
  assert.equal(afterRelease.items[0].policy, 'NORMAL')

  const orders = await adminCall('GET', '/orders?month=2027-01', 200, {
    at: releaseAt,
  })
  assert.equal(orders.items.length, 2)
  const firstListItem = orders.items.find((item: any) => item.id === firstOrder.id)
  const renewalListItem = orders.items.find((item: any) => item.id === renewal.id)
  assert.equal(firstListItem.status, 'PAID')
  assert.equal(firstListItem.refundable, false)
  assert.equal(firstListItem.paymentFeeMinor, '41')
  assert.equal(firstListItem.costRollup.costMicroCny, '186400')
  assert.equal(firstListItem.costRollup.callCount, 2)
  assert.equal(renewalListItem.status, 'REFUNDED')
  assert.equal(renewalListItem.refundable, false)
  assert.equal(renewalListItem.paymentFeeMinor, '41')
  assert.equal(renewalListItem.costRollup.costMicroCny, '0')
  assert.equal(renewalListItem.servicePeriod.revokedAt, refundAt)

  for (const [query, count] of [
    ['status=PAID', 1],
    ['status=REFUNDED', 1],
    [`q=${firstOrder.id}`, 1],
    [`ownerKind=USER&ownerId=${owner.id}`, 2],
  ] as const) {
    const result = await admin('GET', `/orders?${query}`, { at: releaseAt })
    assert.equal(result.status, 200, `${query} ${JSON.stringify(result.body)}`)
    assert.equal(result.data.items.length, count, query)
  }
  const ordersPage = await adminCall('GET', '/orders?limit=1', 200, { at: releaseAt })
  assert.equal(ordersPage.items.length, 1)
  assert.equal(typeof ordersPage.nextCursor, 'string')
  const ordersNext = await adminCall(
    'GET',
    `/orders?limit=1&cursor=${encodeURIComponent(ordersPage.nextCursor)}`,
    200,
    { at: releaseAt },
  )
  assert.equal(ordersNext.items.length, 1)
  assert.equal(ordersNext.nextCursor, null)

  const detail = await adminCall('GET', `/orders/${firstOrder.id}`, 200, { at: releaseAt })
  assert.equal(detail.subscription.planId, 'work-personal-pro')
  assert.equal(detail.creditPeriods.length, 1)
  assert.equal(detail.creditPeriods[0].granted, '50000000000')
  assert.equal(detail.creditPeriods[0].consumed, '214360000')
  assert.equal(detail.paymentEvents.length, 1)
  assert.deepEqual(
    {
      eventKind: detail.paymentEvents[0].eventKind,
      amountMinor: detail.paymentEvents[0].amountMinor,
      feeMinor: detail.paymentEvents[0].feeMinor,
      provider: detail.paymentEvents[0].provider,
    },
    { eventKind: 'PAYMENT', amountMinor: '6900', feeMinor: '41', provider: 'mock' },
  )
  assert.deepEqual(detail.paymentSummary, {
    paymentFeeMinor: '41',
    refundAmountMinor: '0',
  })
  assert.deepEqual(detail.revenue, {
    amountMinor: '6900',
    aiRevenueMinor: '5000',
    interval: 'MONTH',
    periodRevenueMinor: ['6900'],
  })
  assert.equal(detail.costRollup.costMicroCny, '186400')
  assert.equal(detail.costRollup.callCount, 2)
  assert.equal(detail.costRollup.periods.length, 1)
  assert.equal(detail.costRollup.periods[0].costMicroCny, '186400')
  assert.equal(detail.costRollup.periods[0].callCount, '2')
  assert.deepEqual(detail.adjustments, [])
  assert.equal(detail.refundable, false)

  const refundedDetail = await adminCall('GET', `/orders/${renewal.id}`, 200, {
    at: releaseAt,
  })
  assert.equal(refundedDetail.status, 'REFUNDED')
  assert.equal(refundedDetail.paymentSummary.paymentFeeMinor, '41')
  assert.equal(refundedDetail.paymentSummary.refundAmountMinor, '6900')
  assert.equal(refundedDetail.creditPeriods.length, 0)
  assert.equal(refundedDetail.costRollup.costMicroCny, '0')
  assert.equal(refundedDetail.refundable, false)
  const detailQuery = await admin('GET', `/orders/${firstOrder.id}?status=PAID`, {
    at: releaseAt,
  })
  assert.equal(detailQuery.status, 400)

  assert.ok(
    state.adminCalls.length > 0 &&
      state.adminCalls.every(
        (call) =>
          call.path === '/internal/v1/platform/billing/authorize' &&
          call.authorization === 'Bearer admin-token',
      ),
  )
  const callsBeforeRevoke = state.adminCalls.length
  state.adminAllowed = false
  const revoked = await admin('GET', '/overview?month=2027-01', { at: releaseAt })
  assert.equal(revoked.status, 403)
  assert.equal(revoked.error?.code, 'FORBIDDEN')
  const revokedWrite = await admin('POST', `/abuse/${stateId}/release`, {
    at: releaseAt,
    key: 'release-revoked',
    body: {},
  })
  assert.equal(revokedWrite.status, 403)
  assert.equal(revokedWrite.error?.code, 'FORBIDDEN')
  assert.equal(state.adminCalls.length, callsBeforeRevoke + 2)
  state.adminAllowed = true
  const restored = await adminCall('GET', '/overview?month=2027-01', 200, { at: releaseAt })
  assert.equal(restored.month, '2027-01')
})
test('admin refund idempotency key is scoped to the platform administrator across owners', async (t) => {
  const helpers = await setup(t)
  const { admin, adminCall, call, buy, first, nextKey } = helpers

  await buy('work-personal-pro', baseTime, 'owner-one-base')
  const firstRenewal = await call('/api/v1/orders', 201, {
    at: Date.UTC(2027, 0, 15),
    key: nextKey('owner-one-renewal-create'),
    body: { planId: 'work-personal-pro', interval: 'MONTH' },
  })
  const firstPaid = await call(`/api/v1/orders/${firstRenewal.id}/mock-pay`, 200, {
    at: Date.UTC(2027, 0, 15),
    key: nextKey('owner-one-renewal-pay'),
    body: {},
  })
  assert.equal(firstPaid.refundable, true)

  const secondToken = 'second-owner-token'
  await buy('work-personal-pro', baseTime, 'owner-two-base', 'MONTH', secondToken)
  const secondRenewal = await call('/api/v1/orders', 201, {
    at: Date.UTC(2027, 0, 15),
    token: secondToken,
    key: nextKey('owner-two-renewal-create'),
    body: { planId: 'work-personal-pro', interval: 'MONTH' },
  })
  const secondPaid = await call(`/api/v1/orders/${secondRenewal.id}/mock-pay`, 200, {
    at: Date.UTC(2027, 0, 15),
    token: secondToken,
    key: nextKey('owner-two-renewal-pay'),
    body: {},
  })
  assert.equal(secondPaid.refundable, true)
  assert.equal(secondPaid.ownerId, 'second-owner')
  assert.equal(secondPaid.servicePeriod.startsAt, Date.UTC(2027, 1, 1))

  const refundAt = Date.UTC(2027, 0, 20, 12, 0, 0)
  const refunded = await adminCall('POST', `/orders/${firstRenewal.id}/refund`, 200, {
    at: refundAt,
    key: 'admin-shared-key',
    body: {},
  })
  assert.equal(refunded.status, 'REFUNDED')
  assert.deepEqual(
    await first(
      `SELECT product, owner_kind, owner_id, actor_user_id, calling_service, operation
       FROM billing_idempotency_receipt WHERE idempotency_key='admin-shared-key'`,
    ),
    {
      product: 'WORK',
      owner_kind: 'USER',
      owner_id: adminId,
      actor_user_id: adminId,
      calling_service: 'billing-admin',
      operation: 'billing.admin.order.refund',
    },
  )

  const conflict = await admin('POST', `/orders/${secondRenewal.id}/refund`, {
    at: refundAt + 1_000,
    key: 'admin-shared-key',
    body: {},
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.error?.code, 'IDEMPOTENCY_CONFLICT')
  assert.deepEqual(
    await first(
      `SELECT o.status, o.refunded_at, p.revoked_at
       FROM billing_order o JOIN billing_order_service_period p ON p.order_id=o.id
       WHERE o.id=?`,
      secondRenewal.id,
    ),
    { status: 'PAID', refunded_at: null, revoked_at: null },
  )
  assert.equal(
    await first(
      `SELECT COUNT(*) AS n FROM billing_payment_event
       WHERE order_id=? AND event_kind='REFUND'`,
      secondRenewal.id,
    ).then((row) => row?.n),
    0,
  )
  assert.equal(
    await first(
      `SELECT COUNT(*) AS n FROM billing_audit
       WHERE target_id=? AND operation='billing.admin.order.refund'`,
      secondRenewal.id,
    ).then((row) => row?.n),
    0,
  )
  assert.equal(
    await first(
      `SELECT COUNT(*) AS n FROM billing_audit
       WHERE target_id=? AND operation='billing.admin.order.refund'`,
      firstRenewal.id,
    ).then((row) => row?.n),
    1,
  )
  assert.equal(
    await first(
      `SELECT COUNT(*) AS n FROM billing_idempotency_receipt
       WHERE idempotency_key='admin-shared-key'`,
    ).then((row) => row?.n),
    1,
  )

  const secondRefunded = await adminCall('POST', `/orders/${secondRenewal.id}/refund`, 200, {
    at: refundAt + 2_000,
    key: 'admin-shared-key-owner-two',
    body: {},
  })
  assert.equal(secondRefunded.status, 'REFUNDED')
  assert.equal(secondRefunded.id, secondRenewal.id)
})
