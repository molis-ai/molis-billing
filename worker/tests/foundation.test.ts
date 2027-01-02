import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { startLocalRuntime } from '../scripts/local-runtime.mjs'
import { authFetch } from '../rust/src/runtime/foundation.js'
import { applySchema, seedPlans, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const secret = randomBytes(32).toString('base64url')
const header = 'X-Molis-Internal-Secret'
const personal = 'work-personal-test'
const team = 'work-team-test'
const now = Date.UTC(2027, 0, 31, 14, 15, 16, 123)

async function assertError(response: Response, status: number, code: string) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  const text = await response.text()
  assert.equal(JSON.parse(text).error.code, code)
  assert.equal(text.includes(secret), false)
}

function authFixture() {
  const calls: { path: string; requestId: string | null; body?: Record<string, unknown> }[] = []
  const fetch = async (request: Request) => {
    const url = new URL(request.url)
    const authorization = request.headers.get('Authorization')
    const call: (typeof calls)[number] = {
      path: url.pathname,
      requestId: request.headers.get('X-Request-Id'),
    }
    calls.push(call)
    if (
      url.origin !== 'https://auth.internal' ||
      request.method !== 'POST' ||
      request.headers.get(header) !== secret ||
      request.headers.has('Cookie')
    )
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
    if (authorization === 'Bearer expired')
      return Response.json({ error: { code: 'SESSION_REVOKED', message: secret } }, { status: 401 })
    const body = await request.json()
    call.body = body
    if (url.pathname === '/internal/v1/tenants/members/verify') {
      assert.equal(authorization, null)
      assert.deepEqual(body.userIds, ['user-1'])
      return Response.json({
        data: {
          tenantId: body.tenantId,
          tenantStatus: 'ACTIVE',
          activeMembers: [{ userId: 'user-1', membershipId: 'member-1', role: 'ADMIN' }],
        },
      })
    }
    const { product, owner, sessionScope, allowDisabledTenant } = body
    const disabled =
      authorization === 'Bearer disabled' ||
      authorization === 'Bearer disabled-member' ||
      authorization === 'Bearer disabled-owner'
    if (disabled && !allowDisabledTenant)
      return Response.json({ error: { code: 'TENANT_DISABLED' } }, { status: 403 })
    if (authorization === 'Bearer redirect') return Response.redirect('https://invalid.example/')
    if (authorization === 'Bearer broken') return new Response('invalid')
    if (authorization === 'Bearer unauthorized')
      return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 })
    if (authorization === 'Bearer left')
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
    if (authorization === 'Bearer product' && sessionScope !== 'ANY')
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
    if (body.scopeId !== 'subscription-management' || product !== 'WORK' || !owner)
      return Response.json({ error: { code: 'INVALID_REQUEST' } }, { status: 400 })
    if (owner.kind === 'USER' && owner.id !== undefined && owner.id !== 'user-1')
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 })
    return Response.json({
      data: {
        userId: 'user-1',
        displayName: 'Example user',
        product,
        owner: {
          kind: owner.kind,
          id: authorization === 'Bearer wrong-subject' ? 'team-other' : (owner.id ?? 'user-1'),
        },
        role:
          owner.kind === 'USER'
            ? 'SELF'
            : authorization.endsWith('member')
              ? 'MEMBER'
              : authorization.endsWith('owner')
                ? 'OWNER'
                : 'ADMIN',
        ...(owner.kind === 'TENANT' && { tenantStatus: disabled ? 'DISABLED' : 'ACTIVE' }),
      },
    })
  }
  return { fetch, calls }
}

function billingHeaders(credential = 'valid') {
  return { [header]: secret, Authorization: `Bearer ${credential}`, 'X-Request-Id': 'fixture-1' }
}

const catalogPath = '/api/v1/catalog/plans'
const teamQuery = '?ownerKind=TENANT&ownerId=team-1'

test('existing versions receive ranks in one batch without changing their immutable terms', async (t) => {
  const runtime = startLocalRuntime({
    bindings: { MOLIS_ENVIRONMENT: 'test', MOLIS_INTERNAL_SECRET: secret },
    auth: authFixture().fetch,
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  const migration = async (file: string) =>
    (await sqlFile('migrations/' + file)).map((sql) => db.prepare(sql))
  await db.batch(await migration('0001_billing_baseline.sql'))
  await db
    .prepare(
      `INSERT INTO billing_plan_version
    (plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits)
    VALUES ('work-personal-pro',1,'WORK','USER','pro','CNY',1,2,3),
           ('work-team-growth',1,'WORK','TENANT','growth','CNY',1,2,3),
           ('work-personal-sync',1,'WORK','USER','sync','CNY',100,200,300)`,
    )
    .run()
  const guard = () =>
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='billing_plan_version_no_update'",
      )
      .first('sql')
  const before = await guard()
  assert.ok(before)
  const upgrade = await migration('0008_plan_tier_and_upgrade.sql')
  // Even a failure after backfilling must leave the original schema protected.
  await assert.rejects(
    db.batch([...upgrade, db.prepare('UPDATE billing_plan_version SET tier_rank=1')]),
    /versions are immutable/u,
  )
  assert.equal(await guard(), before)
  assert.equal(
    await db
      .prepare(
        "SELECT COUNT(*) FROM pragma_table_info('billing_plan_version') WHERE name='tier_rank'",
      )
      .first('COUNT(*)'),
    0,
  )
  await db.batch(upgrade)
  assert.equal(await guard(), before)
  const rows = (
    await db
      .prepare('SELECT name,monthly_credits,tier_rank FROM billing_plan_version ORDER BY name')
      .all()
  ).results
  assert.deepEqual(rows, [
    { name: 'growth', monthly_credits: 3, tier_rank: 2 },
    { name: 'pro', monthly_credits: 3, tier_rank: 2 },
    { name: 'sync', monthly_credits: 300, tier_rank: 1 },
  ])
  await assert.rejects(
    db.prepare('UPDATE billing_plan_version SET tier_rank=1').run(),
    /versions are immutable/u,
  )
})

test('A01 single baseline cold start, repeat initialization and exact order snapshots', async (t) => {
  for (const existing of [false, true]) {
    await t.test(existing ? 'pre-seeded baseline' : 'fresh D1', async (context) => {
      const fixture = authFixture()
      const runtime = startLocalRuntime({
        bindings: { MOLIS_ENVIRONMENT: 'test', MOLIS_INTERNAL_SECRET: secret },
        auth: fixture.fetch,
      })
      context.after(() => runtime.dispose())
      const caller = await runtime.getWorker('caller')
      const db = await runtime.getD1Database('DB', 'billing')
      await applySchema(db)
      if (existing) await seedPlans(db)
      await seedPlans(db)
      await seedPlans(db)
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_plan').first('n'), 2)
      assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_plan_version').first('n'), 2)

      for (const [kind, planId, scope, prices, credits] of [
        ['USER', personal, '', [1000, 10000], 100],
        ['TENANT', team, teamQuery, [3000, 30000], 500],
      ] as const) {
        const response = await caller.fetch(origin + catalogPath + scope, {
          headers: billingHeaders(),
        })
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('Cache-Control'), 'no-store')
        const { data } = await response.json()
        assert.equal(data.items.length, 1)
        const [quote] = data.items
        assert.equal(quote.planId, planId)
        assert.equal(quote.planVersion, 1)
        assert.equal(quote.tierRank, 1)
        assert.equal(quote.ownerKind, kind)
        assert.equal(quote.currency, 'CNY')
        assert.equal(quote.monthlyCredits, credits)
        assert.deepEqual([quote.monthlyPriceMinor, quote.yearlyPriceMinor], prices)

        for (const [interval, amount] of [
          ['MONTH', quote.monthlyPriceMinor],
          ['YEAR', quote.yearlyPriceMinor],
        ]) {
          const id = `${kind}-${interval}`
          await db
            .prepare(
              `INSERT INTO billing_order
                 (id, product, owner_kind, owner_id, actor_user_id, plan_id, plan_version,
                  interval, currency, amount_minor, monthly_credits, billing_time_zone,
                  status, created_at, payment_expires_at)
               VALUES (?, 'WORK', ?, ?, 'user-1', ?, ?, ?, ?, ?, ?, 'Asia/Shanghai',
                       'PENDING_PAYMENT', ?, ?)`,
            )
            .bind(
              id,
              kind,
              kind === 'USER' ? 'user-1' : 'team-1',
              planId,
              quote.planVersion,
              interval,
              quote.currency,
              amount,
              credits,
              now,
              now + 1_800_000,
            )
            .run()
        }
      }

      assert.deepEqual(
        (
          await db.prepare('SELECT amount_minor FROM billing_order ORDER BY amount_minor').all()
        ).results.map((row) => row.amount_minor),
        [1000, 3000, 10000, 30000],
      )
      await assert.rejects(
        db.prepare("UPDATE billing_order SET amount_minor = 999 WHERE id = 'USER-MONTH'").run(),
        /quote is immutable/u,
      )
      await assert.rejects(
        db
          .prepare('UPDATE billing_plan_version SET monthly_credits = 1 WHERE plan_id = ?')
          .bind(personal)
          .run(),
        /versions are immutable/u,
      )
      await assert.rejects(
        db
          .prepare(
            "INSERT INTO billing_plan_version (plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,tier_rank) VALUES ('invalid-tier',1,'WORK','USER','invalid','CNY',1,10,1,0)",
          )
          .run(),
        /CHECK constraint failed/u,
      )
      await assert.rejects(
        db
          .prepare('UPDATE billing_plan_version SET tier_rank=2 WHERE plan_id=?')
          .bind(personal)
          .run(),
        /versions are immutable/u,
      )
      await db.batch([
        db
          .prepare(
            `INSERT INTO billing_plan_version (plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,created_at)
          VALUES (?, 2, 'WORK', 'USER', '新版', 'CNY', 1100, 11000, 110, ?)`,
          )
          .bind(personal, now),
        db
          .prepare(
            "UPDATE billing_plan SET current_version=2, sale_status='DISCONTINUED' WHERE plan_id=?",
          )
          .bind(personal),
      ])
      await seedPlans(db)
      assert.deepEqual(
        await db
          .prepare('SELECT current_version,sale_status FROM billing_plan WHERE plan_id=?')
          .bind(personal)
          .first(),
        { current_version: 2, sale_status: 'DISCONTINUED' },
      )
      const retired = await caller.fetch(origin + catalogPath, { headers: billingHeaders() })
      assert.deepEqual(await retired.json(), { data: { items: [] } })
      assert.equal(
        await db
          .prepare("SELECT amount_minor FROM billing_order WHERE id='USER-MONTH'")
          .first('amount_minor'),
        1000,
      )
      assert.ok(
        fixture.calls.every(
          ({ path, requestId }) =>
            path === '/internal/v1/subjects/verify' && requestId === 'fixture-1',
        ),
      )
    })
  }
})

test('Billing rejects public ingress and rechecks current Auth authority on private routes', async (t) => {
  const auth = authFixture()
  const runtime = startLocalRuntime({
    bindings: { MOLIS_ENVIRONMENT: 'test', MOLIS_INTERNAL_SECRET: secret },
    auth: auth.fetch,
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  await seedPlans(db)
  const caller = await runtime.getWorker('caller')
  for (const path of [catalogPath, '/internal/v1', '/internal/v1/credits/holds']) {
    await assertError(
      await runtime.dispatchFetch(origin + path, { headers: billingHeaders() }),
      404,
      'NOT_FOUND',
    )
  }
  await assertError(await caller.fetch(origin + catalogPath), 404, 'NOT_FOUND')
  await assertError(
    await caller.fetch(origin + '/internal/v1/credits/holds', {
      method: 'POST',
      headers: { Authorization: 'Bearer valid' },
    }),
    404,
    'NOT_FOUND',
  )
  await assertError(
    await caller.fetch(origin + catalogPath, {
      headers: { ...billingHeaders(), [header]: randomBytes(32).toString('base64url') },
    }),
    404,
    'NOT_FOUND',
  )
  await assertError(
    await caller.fetch(origin + catalogPath, { headers: { [header]: secret } }),
    401,
    'UNAUTHENTICATED',
  )
  assert.equal(auth.calls.length, 0)
  const positives = await Promise.all([
    caller.fetch(origin + catalogPath, { headers: billingHeaders() }),
    caller.fetch(origin + catalogPath + teamQuery, { headers: billingHeaders('member') }),
    caller.fetch(origin + catalogPath + teamQuery, { headers: billingHeaders() }),
  ])
  for (const response of positives) {
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
    await response.body?.cancel()
  }
  for (const [credential, status, code] of [
    ['expired', 401, 'SESSION_EXPIRED'],
    ['unauthorized', 401, 'UNAUTHENTICATED'],
    ['left', 403, 'FORBIDDEN'],
    ['disabled', 403, 'TENANT_DISABLED'],
    ['wrong-subject', 503, 'AUTH_UNAVAILABLE'],
    ['redirect', 503, 'AUTH_UNAVAILABLE'],
    ['broken', 503, 'AUTH_UNAVAILABLE'],
  ] as const) {
    await assertError(
      await caller.fetch(origin + catalogPath + teamQuery, { headers: billingHeaders(credential) }),
      status,
      code,
    )
  }
  await assertError(
    await caller.fetch(origin + catalogPath + '?ownerKind=USER&ownerId=another-user', {
      headers: billingHeaders(),
    }),
    403,
    'FORBIDDEN',
  )
  await assertError(
    await caller.fetch(origin + '/api/v1/orders' + teamQuery, {
      headers: billingHeaders('member'),
    }),
    403,
    'FORBIDDEN',
  )
  await assertError(
    await caller.fetch(origin + catalogPath + '?ownerKind=TENANT', { headers: billingHeaders() }),
    400,
    'INVALID_REQUEST',
  )
})

test('disabled team history is manager-only and product clients get only their declared read routes', async (t) => {
  const auth = authFixture()
  const runtime = startLocalRuntime({
    bindings: { MOLIS_ENVIRONMENT: 'test', MOLIS_INTERNAL_SECRET: secret },
    auth: auth.fetch,
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  const caller = await runtime.getWorker('caller')
  const publicFetch = (path: string, init?: RequestInit) =>
    runtime.dispatchFetch(origin + '/api/v1' + path, init)
  const privateFetch = (path: string, credential: string, method = 'GET') =>
    caller.fetch(origin + '/api/v1' + path + teamQuery, {
      method,
      headers: { ...billingHeaders(credential), 'Idempotency-Key': 'fixture-write' },
    })

  for (const path of ['/subscriptions', '/credits/balance', '/credits/ledger', '/orders']) {
    for (const credential of ['disabled', 'disabled-owner']) {
      const response = await privateFetch(path, credential)
      assert.equal(response.status, 200)
      assert.equal(auth.calls.at(-1)?.body?.allowDisabledTenant, true)
      assert.equal(auth.calls.at(-1)?.body?.scopeId, 'subscription-management')
      assert.equal(auth.calls.at(-1)?.body?.sessionScope, undefined)
      await response.body?.cancel()
    }
    await assertError(await privateFetch(path, 'disabled-member'), 403, 'TENANT_DISABLED')
  }
  await assertError(await privateFetch('/orders/missing', 'disabled'), 404, 'NOT_FOUND')
  for (const path of ['/orders', '/orders/order-1/refund', '/orders/order-1/mock-pay']) {
    await assertError(await privateFetch(path, 'disabled', 'POST'), 403, 'TENANT_DISABLED')
    assert.equal(auth.calls.at(-1)?.body?.allowDisabledTenant, undefined)
  }
  for (const path of [
    '/subscriptions',
    '/credits/balance',
    '/credits/ledger',
    '/entitlements/check',
  ]) {
    const method = path === '/entitlements/check' ? 'POST' : 'GET'
    const response = await publicFetch(path + teamQuery, {
      method,
      headers: { Authorization: 'Bearer product' },
    })
    assert.equal(response.status, 200)
    const subject = auth.calls.at(path === '/entitlements/check' ? -2 : -1)
    if (path === '/entitlements/check') {
      assert.equal(auth.calls.at(-1)?.path, '/internal/v1/tenants/members/verify')
    }
    assert.equal(subject?.path, '/internal/v1/subjects/verify')
    assert.equal(subject?.body?.sessionScope, 'ANY')
    assert.equal(subject?.body?.scopeId, 'subscription-management')
    await response.body?.cancel()
  }
  for (const [path, method] of [
    ['/credits/balance', 'GET'],
    ['/entitlements/check', 'POST'],
  ]) {
    const url = origin + '/api/v1' + path + teamQuery
    const response = await caller.fetch(url, {
      method,
      headers: { Authorization: 'Bearer product' },
    })
    assert.equal(response.status, 200)
    const subject = auth.calls.at(path === '/entitlements/check' ? -2 : -1)
    if (path === '/entitlements/check') {
      assert.equal(auth.calls.at(-1)?.path, '/internal/v1/tenants/members/verify')
    }
    assert.equal(subject?.path, '/internal/v1/subjects/verify')
    assert.equal(subject?.body?.sessionScope, 'ANY')
    await response.body?.cancel()
    await assertError(await caller.fetch(url, { method }), 401, 'UNAUTHENTICATED')
  }
  await assertError(await publicFetch('/subscriptions'), 401, 'UNAUTHENTICATED')
  await assertError(
    await publicFetch('/subscriptions', { headers: billingHeaders('product') }),
    404,
    'NOT_FOUND',
  )
  await assertError(
    await publicFetch('/orders', { headers: { Authorization: 'Bearer product' } }),
    404,
    'NOT_FOUND',
  )
  await assertError(
    await caller.fetch(origin + '/api/v1/subscriptions', {
      headers: { Authorization: 'Bearer product' },
    }),
    404,
    'NOT_FOUND',
  )
})

test('test and prod fail closed when the binding or internal secret is missing', async (t) => {
  for (const environment of ['test', 'prod']) {
    const noBinding = startLocalRuntime({
      bindings: {
        MOLIS_ENVIRONMENT: environment,
        MOLIS_INTERNAL_SECRET: secret,
        AUTH_ORIGIN: 'http://127.0.0.1:8787',
      },
    })
    t.after(() => noBinding.dispose())
    const caller = await noBinding.getWorker('caller')
    await assertError(
      await caller.fetch(origin + catalogPath, { headers: billingHeaders() }),
      503,
      'AUTH_UNAVAILABLE',
    )
  }
  const noSecret = startLocalRuntime({ bindings: { MOLIS_ENVIRONMENT: 'prod' } })
  t.after(() => noSecret.dispose())
  const caller = await noSecret.getWorker('caller')
  await assertError(
    await caller.fetch(origin + catalogPath, { headers: billingHeaders() }),
    503,
    'BILLING_UNAVAILABLE',
  )
})

test('a D1 guard miss rolls back preceding audit writes, while one concurrent write wins', async (t) => {
  const runtime = startLocalRuntime()
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  await seedPlans(db)
  const audit = (id: string) =>
    db
      .prepare(
        `INSERT INTO billing_audit
    VALUES (?, 'billing', NULL, 'plan.update', ?, 'WORK', 'USER', 'user-1', ?, '{}', ?)`,
      )
      .bind(id, personal, id, now)
  const guard = () =>
    db
      .prepare(
        `INSERT INTO billing_write_guard (failure)
    SELECT 1 WHERE CASE WHEN (
      EXISTS (SELECT 1 FROM billing_plan WHERE plan_id = ? AND sale_status = 'ON_SALE')
    ) THEN 0 ELSE 1 END = 1`,
      )
      .bind(personal)
  const change = () =>
    db.prepare("UPDATE billing_plan SET sale_status='DISCONTINUED' WHERE plan_id=?").bind(personal)
  const receipt = (auditId: string) =>
    db
      .prepare(
        `INSERT INTO billing_idempotency_receipt
      VALUES ('billing', 'user-1', 'plan.update', 'WORK', 'USER', 'user-1', 'request-1',
              ?, 200, '{"data":{"updated":true}}', ?, ?, ?)`,
      )
      .bind('a'.repeat(64), auditId, now, now + 60_000)
  const writes = await Promise.allSettled([
    db.batch([audit('a1'), guard(), change(), receipt('a1')]),
    db.batch([audit('a2'), guard(), change(), receipt('a2')]),
  ])
  assert.equal(writes.filter((result) => result.status === 'fulfilled').length, 1)
  const rejected = writes.find((result) => result.status === 'rejected')
  assert.match(String(rejected?.reason), /CHECK constraint failed: billing_write_guard_satisfied/u)
  await assert.rejects(db.batch([audit('replay'), receipt('replay')]), /UNIQUE constraint failed/u)
  assert.equal(await db.prepare('SELECT COUNT(*) n FROM billing_audit').first('n'), 1)
  assert.equal(await db.prepare('SELECT COUNT(*) n FROM billing_write_guard').first('n'), 0)
  assert.deepEqual(
    await db
      .prepare(
        'SELECT r.response_status, r.response_json FROM billing_idempotency_receipt r JOIN billing_audit a ON a.id=r.audit_id',
      )
      .first(),
    { response_status: 200, response_json: '{"data":{"updated":true}}' },
  )
})

test('the Auth client sends the subject verification request over the exact dev loopback only', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async (request: Request) => {
    assert.equal(request.url, 'http://127.0.0.1:8787/internal/v1/subjects/verify')
    assert.equal(request.redirect, 'manual')
    assert.equal(request.headers.get(header), secret)
    assert.equal(request.headers.get('Authorization'), 'Bearer fixture')
    assert.equal(request.headers.get('X-Request-Id'), 'fixture-verify')
    assert.deepEqual(await request.json(), {})
    return Response.json({ data: { userId: 'user-1' } })
  })
  const vars = { AUTH_ORIGIN: 'http://127.0.0.1:8787', MOLIS_INTERNAL_SECRET: secret }
  const verify = (env: typeof vars & { MOLIS_ENVIRONMENT: string }) =>
    authFetch(env, '/internal/v1/subjects/verify', 'Bearer fixture', '{}', 'fixture-verify')
  assert.deepEqual(JSON.parse(await verify({ ...vars, MOLIS_ENVIRONMENT: 'dev' })), {
    status: 200,
    result: { data: { userId: 'user-1' } },
  })
  for (const env of ['test', 'prod']) {
    await assert.rejects(verify({ ...vars, MOLIS_ENVIRONMENT: env }), /transport unavailable/u)
  }
  await assert.rejects(
    verify({ ...vars, MOLIS_ENVIRONMENT: 'dev', AUTH_ORIGIN: 'http://127.0.0.1:8789' }),
    /transport unavailable/u,
  )
  assert.equal(network.mock.callCount(), 1)
})

test('credit hot paths and maintenance use bounded index searches on the baseline', async (t) => {
  const runtime = startLocalRuntime()
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  const { readFile } = await import('node:fs/promises')
  for (const [query, bindings, indexes] of [
    ['consume_expired', 2, ['billing_credit_hold_period']],
    ['archive_holds', 2, ['billing_credit_hold_period']],
    ['release_due_holds', 4, ['billing_credit_hold_subject_open']],
    ['period_at', 5, ['billing_credit_period_subject']],
    ['archive_due', 4, ['billing_credit_period_subject_active']],
    [
      'cleanup_due',
      2,
      [
        'billing_credit_period_expiry',
        'billing_credit_hold_expiry',
        'billing_service_period_pending_credits',
      ],
    ],
  ] as const) {
    const sql = await readFile(
      new URL('../rust/src/credit/sql/' + query + '.sql', import.meta.url),
      'utf8',
    )
    const result = await db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .bind(...Array(bindings).fill(1))
      .all()
    const plan = result.results.map((row) => row.detail).join('\n')
    assert.doesNotMatch(plan, /SCAN (billing_|p\b|c\b|h\b)|billing_service_period_active\b/)
    if (query !== 'cleanup_due') assert.doesNotMatch(plan, /TEMP B-TREE/)
    for (const index of indexes) assert.ok(plan.includes(index), plan)
    console.log('QUERY_PLAN', query, plan)
  }
})

test('Billing catalog, orders, seats, ledger and audit retain bounded query plans', async (t) => {
  const runtime = startLocalRuntime()
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  const { readFile } = await import('node:fs/promises')
  const rust = async (file: string) =>
    readFile(new URL('../rust/src/' + file, import.meta.url), 'utf8')
  const [seats, seatService, orders, credit, audit, catalog, idem, payments] = await Promise.all(
    [
      'seats/repository.rs',
      'seats/service.rs',
      'orders/model.rs',
      'credit/api.rs',
      'audit/query.rs',
      'catalog/repository.rs',
      'core/idempotency.rs',
      'orders/payments/processor.rs',
    ].map(rust),
  )
  function sql(source: string, anchor: string) {
    const start = source.indexOf('"' + anchor)
    assert.notEqual(start, -1, anchor)
    const end = source.indexOf('"', start + 1)
    assert.ok(end > start, anchor)
    return source.slice(start + 1, end)
  }
  const active = sql(seats, 'FROM billing_team_seat')
  const capacity = sql(seats, 'FROM billing_order_service_period')
  const order = sql(orders, 'SELECT o.*,')
  const scoped = sql(orders, 'o.product=')
  const ledger = sql(credit, 'SELECT id, kind,')
  const paginated = sql(credit, ' ORDER BY created_at')
  const claims: [string, string, unknown[], string, string?][] = [
    [
      'seats.list',
      sql(seats, 'SELECT id AS seat_id').replace('{ACTIVE}', active),
      ['WORK', 'team'],
      'billing_team_seat_tenant_active',
    ],
    [
      'seats.probe',
      sql(
        seats,
        'SELECT id AS seat_id,user_id,assigned_by,assigned_at,version {ACTIVE} AND',
      ).replace('{ACTIVE}', active),
      ['WORK', 'team', 'person'],
      'billing_team_seat_active_unique',
    ],
    [
      'seats.capacity',
      sql(seats, 'SELECT v.seat_limit {CAPACITY}').replace('{CAPACITY}', capacity),
      ['WORK', 'team', 123],
      'billing_service_period_active',
    ],
    [
      'seats.reconcile_guard',
      'SELECT ' + sql(seatService, '(SELECT COUNT(*) FROM billing_team_seat'),
      ['WORK', 'team', '["seat"]', 1],
      'billing_team_seat',
    ],
    [
      'timeline.query',
      sql(orders, 'SELECT p.order_id, p.subscription_id')
        .replace('{ENTITLEMENTS}', 'v.seat_limit')
        .replace('{scope}', 'p.product=? AND p.owner_kind=? AND p.owner_id=?'),
      ['WORK', 'TENANT', 'team', 1],
      'billing_service_period_active',
    ],
    [
      'orders.list',
      sql(orders, '{READ_ORDER} WHERE {SCOPED}{cursor}')
        .replace('{READ_ORDER}', order)
        .replace('{SCOPED}', scoped)
        .replace('{cursor}', sql(orders, ' AND (o.created_at')),
      ['WORK', 'USER', 'person', 1, 'order', 20],
      'billing_order_page',
    ],
    [
      'orders.pending_expired',
      sql(orders, "{READ_ORDER} WHERE o.status='PENDING_PAYMENT'").replace('{READ_ORDER}', order),
      [1, 20],
      'billing_order_pending',
    ],
    [
      'ledger.manager',
      ledger + paginated,
      ['WORK', 'TENANT', 'team', 20],
      'billing_credit_ledger_page',
    ],
    [
      'ledger.member',
      ledger + sql(credit, ' AND actor_user_id=') + paginated,
      ['WORK', 'TENANT', 'team', 'person', 20],
      'billing_credit_ledger_actor_page',
    ],
    [
      'audit.list',
      sql(audit, 'SELECT id, calling_service') +
        sql(audit, ' WHERE (created_at') +
        sql(audit, ' ORDER BY created_at'),
      [1, 'event', 20],
      'billing_audit_page',
    ],
    [
      'catalog.list',
      sql(catalog, 'SELECT p.plan_id').replace('{ENTITLEMENTS}', 'v.seat_limit') +
        sql(catalog, '{} AND p.sale_status').slice(2),
      ['WORK', 'USER'],
      'billing_plan_catalog',
    ],
    [
      'idempotency.read',
      sql(idem, 'SELECT COALESCE(own.request_hash')
        .replace('{KEY_QUERY}', sql(idem, 'calling_service ='))
        .replace('{OTHER_ROUTE}', sql(idem, 'SELECT 1 FROM billing_idempotency_receipt')),
      ['svc', 'actor', 'op', 'WORK', 'TENANT', 'team', 'key', 1],
      'billing_idempotency_route_scope',
    ],
    [
      'payment_event.original',
      sql(payments, 'SELECT response_json FROM billing_payment_event'),
      ['provider', 'order', 'PAYMENT', 'payment'],
      'billing_payment_event_original',
    ],
    [
      'purge_expired',
      sql(idem, 'DELETE FROM billing_idempotency_receipt WHERE rowid IN'),
      [1, 20],
      'billing_idempotency_expiry',
    ],
  ]
  for (const [name, query, args, index, allowedSort] of claims) {
    await t.test(name, async () => {
      const result = await db
        .prepare('EXPLAIN QUERY PLAN ' + query)
        .bind(...args)
        .all()
      const plan = result.results.map((row) => row.detail).join('\n')
      console.log('QUERY_PLAN', name, plan)
      assert.ok(plan.includes(index), plan)
      assert.doesNotMatch(plan, /SCAN (?:billing_\w+|[opsv]\b)/)
      if (!allowedSort) assert.doesNotMatch(plan, /TEMP B-TREE/)
    })
  }
})
