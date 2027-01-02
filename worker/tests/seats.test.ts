import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { startLocalRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const origin = 'https://billing.internal'
const now = Date.UTC(2027, 4, 1)
const tenant = 'seat-team'
const team = '?ownerKind=TENANT&ownerId=' + tenant
const token = randomBytes(32).toString('base64url')
const resources = {
  syncEnabled: true,
  storageLimitBytes: 53_687_091_200,
  historyRetentionDays: 180,
  seatLimit: 5,
}

test('0003 preserves old plan versions, enforces resource invariants and keeps revoked seat history', async (t) => {
  const runtime = startLocalRuntime()
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  for (const migration of ['0001_billing_baseline.sql', '0002_billing_receipt_scope.sql']) {
    await db.batch((await sqlFile('migrations/' + migration)).map((sql) => db.prepare(sql)))
  }
  await db
    .prepare(
      "INSERT INTO billing_plan_version(plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits) VALUES ('legacy',1,'WORK','TENANT','Old','CNY',100,1000,1)",
    )
    .run()
  const migration = await sqlFile('migrations/0003_billing_entitlements_and_seats.sql')
  await db.batch(migration.map((sql) => db.prepare(sql)))
  const legacy = await db
    .prepare(
      "SELECT monthly_credits,sync_enabled,seat_limit FROM billing_plan_version WHERE plan_id='legacy'",
    )
    .first()
  assert.deepEqual(legacy, { monthly_credits: 1, sync_enabled: 0, seat_limit: null })
  await assert.rejects(
    db.prepare("UPDATE billing_plan_version SET seat_limit=1 WHERE plan_id='legacy'").run(),
    /immutable/,
  )
  await assert.rejects(
    db
      .prepare(
        "INSERT INTO billing_plan_version(plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits) VALUES ('new',1,'WORK','TENANT','Invalid','CNY',100,1000,1)",
      )
      .run(),
    /invalid plan entitlements/,
  )
  const assign = (id: string) =>
    db
      .prepare(
        "INSERT INTO billing_team_seat(id,product,tenant_id,user_id,status,assigned_by,assigned_at) VALUES (?,'WORK','team','user','ACTIVE','admin',0)",
      )
      .bind(id)
      .run()
  await assign('first')
  await assert.rejects(assign('duplicate'), /UNIQUE/)
  await db
    .prepare(
      "UPDATE billing_team_seat SET status='REVOKED',revoked_reason='MANUAL',revoked_by='admin',revoked_at=1 WHERE id='first'",
    )
    .run()
  await assign('second')
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_team_seat').first('n'), 2)
})

test('private seats enforce plan capacity, visibility, reconciliation, and public entitlements', async (t) => {
  const members = new Set([
    'owner',
    'member-a',
    'member-b',
    'member-c',
    'member-d',
    'member-e',
    'member-f',
  ])
  let disabled = false
  const generations = new Map<string, string>()
  let malformed = false
  let nextCursor: string | null | undefined
  let envelope: object = {}
  let rosterOverride: object = {}
  let promoted = false
  let memberCalls = 0
  const productScopes: string[] = []
  const runtime = startLocalRuntime({
    bindings: { MOLIS_ENVIRONMENT: 'test', MOLIS_INTERNAL_SECRET: token },
    auth: async (request: Request) => {
      assert.equal(request.headers.get('X-Molis-Internal-Secret'), token)
      const path = new URL(request.url).pathname
      const body = await request.json()
      const tenantStatus = disabled ? 'DISABLED' : 'ACTIVE'
      if (path.endsWith('/members/verify')) {
        memberCalls++
        return Response.json({
          ...envelope,
          data: {
            tenantId: body.tenantId,
            tenantStatus,
            nextCursor,
            activeMembers: body.userIds
              .filter((id: string) => members.has(id) && !(nextCursor && id === 'member-c'))
              .map((userId: string) => ({
                userId,
                membershipId: malformed
                  ? undefined
                  : (generations.get(userId) ?? 'membership-' + userId),
                role:
                  userId === 'owner'
                    ? 'OWNER'
                    : promoted && userId === 'member-c'
                      ? 'ADMIN'
                      : 'MEMBER',
              })),
            ...rosterOverride,
          },
        })
      }
      const actor = request.headers.get('Authorization')?.slice(7)
      assert.ok(actor)
      const { product, owner, allowDisabledTenant, sessionScope } = body
      if (sessionScope) productScopes.push(sessionScope)
      if (owner.kind === 'TENANT' && (!members.has(actor) || owner.id !== tenant)) {
        return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })
      }
      if (disabled && owner.kind === 'TENANT' && !allowDisabledTenant) {
        return Response.json({ error: { code: 'TENANT_DISABLED' } }, { status: 403 })
      }
      return Response.json({
        data: {
          userId: actor,
          product,
          owner: { kind: owner.kind, id: owner.id ?? actor },
          role: owner.kind === 'USER' ? 'SELF' : actor === 'owner' ? 'OWNER' : 'MEMBER',
          ...(owner.kind === 'TENANT' && { tenantStatus }),
        },
      })
    },
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  const seed = await sqlFile('seeds/local-test-plans.sql')
  await db.batch(seed.map((sql) => db.prepare(sql)))
  await db.batch(seed.map((sql) => db.prepare(sql)))
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM billing_plan_version').first('n'), 4)
  const caller = await runtime.getWorker('caller')
  let key = 0
  async function call(
    path: string,
    status: number,
    {
      body,
      actor = 'owner',
      scope = team,
      idempotency = 'seat-' + ++key,
      publicEntry = false,
      at = now,
      raw = false,
    }: {
      body?: object
      actor?: string
      scope?: string
      idempotency?: string
      publicEntry?: boolean
      at?: number
      raw?: boolean
    } = {},
  ) {
    const headers = {
      Authorization: 'Bearer ' + actor,
      'X-Test-Now': String(at),
      ...(!publicEntry && { 'X-Molis-Internal-Secret': token }),
      ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': idempotency }),
    }
    const target = origin + '/api/v1' + path + scope
    const options = { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) }
    const response = await (publicEntry
      ? runtime.dispatchFetch(target, options)
      : caller.fetch(target, options))
    const json = raw ? JSON.parse(await response.text()) : await response.json()
    assert.equal(response.status, status, JSON.stringify(json))
    return response.ok ? json.data : json.error.code
  }

  const quotes = await call('/catalog/plans', 200)
  assert.equal(quotes.items.length, 2)
  assert.deepEqual(
    quotes.items.find((row: { planId: string }) => row.planId === 'work-team-starter').entitlements,
    resources,
  )
  const entitlement = (actor: string, status = 200) =>
    call('/entitlements/check', status, {
      actor,
      body: {},
      publicEntry: true,
    })
  const assign = (userId: string, status: number, idempotency?: string) =>
    call('/seats', status, { body: { userId }, idempotency })
  assert.equal(await call('/seats', 400, { scope: '' }), 'INVALID_REQUEST')
  assert.equal(await call('/seats', 404, { publicEntry: true }), 'NOT_FOUND')
  assert.equal(
    await call('/seats', 404, { publicEntry: true, body: { userId: 'owner' } }),
    'NOT_FOUND',
  )
  assert.equal(await assign('owner', 409), 'SUBSCRIPTION_REQUIRED')
  const personal = await call('/orders', 201, {
    scope: '',
    body: { planId: 'work-personal-sync', interval: 'MONTH' },
  })
  await call('/orders/' + personal.id + '/mock-pay', 200, { scope: '', body: {} })
  const personalEntitlement = await call('/entitlements/check', 200, { scope: '', body: {} })
  assert.equal(personalEntitlement.seatAssigned, true)
  assert.equal(Object.hasOwn(personalEntitlement, 'mySeatAssigned'), false)
  assert.equal(personalEntitlement.entitlements.seatLimit, null)
  const order = await call('/orders', 201, {
    body: { planId: 'work-team-starter', interval: 'MONTH' },
  })
  await call('/orders/' + order.id + '/mock-pay', 200, { body: {} })
  assert.deepEqual((await call('/subscriptions', 200)).currentPeriod.entitlements, resources)
  await db
    .prepare(
      "INSERT INTO billing_plan_version(plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,sync_enabled,storage_limit_bytes,history_retention_days,seat_limit) SELECT plan_id,2,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,1,107374182400,365,15 FROM billing_plan_version WHERE plan_id='work-team-starter' AND plan_version=1",
    )
    .run()
  await db
    .prepare("UPDATE billing_plan SET current_version=2 WHERE plan_id='work-team-starter'")
    .run()
  const renewal = await call('/orders', 201, {
    body: { planId: 'work-team-starter', interval: 'MONTH' },
  })
  await call('/orders/' + renewal.id + '/mock-pay', 200, { body: {} })
  const periods = await call('/subscriptions', 200)
  assert.deepEqual(periods.currentPeriod.entitlements, resources)
  assert.equal(periods.currentPeriod.planVersion, 1)
  assert.equal(periods.futurePeriod.planVersion, 2)
  assert.equal(periods.futurePeriod.entitlements.seatLimit, 15)

  const nextResources = {
    syncEnabled: true,
    storageLimitBytes: '107374182400',
    historyRetentionDays: '365',
    seatLimit: '15',
  }
  const rawPeriods = await call('/subscriptions', 200, { raw: true })
  assert.deepEqual(rawPeriods.futurePeriod.entitlements, nextResources)
  assert.deepEqual(rawPeriods.currentPeriod.entitlements, {
    syncEnabled: true,
    storageLimitBytes: '53687091200',
    historyRetentionDays: '180',
    seatLimit: '5',
  })

  assert.equal((await entitlement('owner')).seatAssigned, false)
  assert.equal((await entitlement('owner')).entitlements, null)

  assert.equal(await assign('outsider', 404), 'NOT_FOUND')
  assert.equal(
    await call('/seats', 403, { actor: 'member-a', body: { userId: 'member-a' } }),
    'FORBIDDEN',
  )
  assert.equal(
    await call('/seats', 400, { body: { userId: 'owner', authorization: true } }),
    'INVALID_REQUEST',
  )
  const [first, replay] = await Promise.all([
    assign('owner', 201, 'first-seat'),
    assign('owner', 201, 'first-seat'),
  ])
  assert.deepEqual(first, replay)
  assert.equal(await assign('member-a', 409, 'first-seat'), 'IDEMPOTENCY_CONFLICT')
  assert.equal(await assign('owner', 409), 'SEAT_ALREADY_ASSIGNED')
  const ownerAccess = await entitlement('owner')
  assert.equal(ownerAccess.active, true)
  assert.equal(ownerAccess.seatAssigned, true)
  assert.equal(ownerAccess.mySeatAssigned, true)
  assert.equal(ownerAccess.planVersion, 1)
  assert.deepEqual(ownerAccess.entitlements, resources)
  assert.deepEqual(productScopes, ['ANY', 'ANY', 'ANY'])

  const checkAt = (at: number) =>
    call('/entitlements/check', 200, {
      scope: team + '&product=WORK',
      body: {},
      publicEntry: true,
      raw: true,
      at,
    })
  const beforeRenewal = await checkAt(periods.futurePeriod.startsAt - 1)
  assert.equal(beforeRenewal.planVersion, 1)
  assert.deepEqual(beforeRenewal.entitlements, rawPeriods.currentPeriod.entitlements)
  const renewed = await checkAt(periods.futurePeriod.startsAt)
  assert.equal(renewed.planVersion, 2)
  assert.deepEqual(renewed.entitlements, nextResources)

  for (const id of ['member-a', 'member-b', 'member-c']) await assign(id, 201)
  const lastTwo = await Promise.allSettled([
    call('/seats', 201, { body: { userId: 'member-d' } }),
    call('/seats', 201, { body: { userId: 'member-e' } }),
  ])
  assert.equal(lastTwo.filter((result) => result.status === 'fulfilled').length, 1)
  const rejected = lastTwo.find((result) => result.status === 'rejected')
  assert.ok(rejected?.status === 'rejected')
  assert.match(String(rejected.reason), /SEAT_LIMIT_REACHED/)
  assert.equal((await call('/seats', 200)).usedSeats, 5)
  assert.equal(await assign('member-f', 409), 'SEAT_LIMIT_REACHED')
  const seatCount = async () => (await call('/seats', 200)).usedSeats
  promoted = true
  assert.equal(await seatCount(), 5)
  assert.equal((await entitlement('member-c')).seatAssigned, true)
  malformed = true
  assert.equal(await call('/seats', 503), 'AUTH_UNAVAILABLE')
  malformed = false
  nextCursor = 'more'
  assert.equal(await call('/seats', 503), 'AUTH_UNAVAILABLE')
  nextCursor = null
  assert.equal(await seatCount(), 5)
  nextCursor = undefined
  const tuple = ['member-b', 'bad-generation', 'MEMBER']
  const row = { userId: 'member-b', membershipId: 'bad-generation', role: 'MEMBER' }
  const ownerRow = { userId: 'owner', membershipId: 'membership-owner', role: 'OWNER' }
  for (const [name, response] of Object.entries({
    tupleOnly: { activeMembers: [tuple] },
    missingUsersWithTuple: { activeMembers: [ownerRow, tuple] },
    nullRow: { activeMembers: [null] },
    booleanRow: { activeMembers: [true] },
    numberRow: { activeMembers: [1] },
    stringRow: { activeMembers: ['member-b'] },
    missingKey: { activeMembers: [{ userId: row.userId, membershipId: row.membershipId }] },
    extraKey: { activeMembers: [{ ...row, extra: true }] },
    invalidRole: { activeMembers: [{ ...row, role: 'PERSONAL' }] },
    invalidId: { activeMembers: [{ ...row, membershipId: 42 }] },
    invalidUser: { activeMembers: [{ ...row, userId: null }] },
    invalidList: { activeMembers: {} },
    unknownField: { more: true },
    invalidStatus: { tenantStatus: 'UNKNOWN' },
  })) {
    await t.test('rejects malformed roster ' + name, async () => {
      rosterOverride = response
      try {
        assert.equal(await call('/seats', 503), 'AUTH_UNAVAILABLE')
      } finally {
        rosterOverride = {}
      }
      assert.equal(await seatCount(), 5)
    })
  }
  await t.test('rejects duplicate membership across 200 and 1 seats', async () => {
    // Place 196 newer seats before the five existing seats in the roster.
    await db
      .prepare(
        `WITH RECURSIVE extra(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM extra WHERE n<196)
       INSERT INTO billing_team_seat(id,product,tenant_id,user_id,status,assigned_by,assigned_at,membership_id)
       SELECT 'extra-'||n,'WORK',?,'extra-'||n,'ACTIVE','owner',?,'membership-extra-'||n FROM extra`,
      )
      .bind(tenant, now + 1)
      .run()
    for (let i = 1; i <= 196; i++) members.add('extra-' + i)
    const last = await db
      .prepare(
        "SELECT user_id FROM billing_team_seat WHERE status='ACTIVE' AND tenant_id=? ORDER BY assigned_at,id LIMIT 1",
      )
      .bind(tenant)
      .first<string>('user_id')
    assert.ok(last)
    generations.set(last, 'membership-extra-1')
    const before = memberCalls
    try {
      assert.equal(await call('/seats', 503), 'AUTH_UNAVAILABLE')
      assert.equal(memberCalls - before, 2)
      assert.equal(
        await db
          .prepare("SELECT COUNT(*) FROM billing_team_seat WHERE status='ACTIVE' AND tenant_id=?")
          .bind(tenant)
          .first('COUNT(*)'),
        201,
      )
    } finally {
      generations.delete(last)
      for (let i = 1; i <= 196; i++) members.delete('extra-' + i)
      await db
        .prepare("DELETE FROM billing_team_seat WHERE tenant_id=? AND id LIKE 'extra-%'")
        .bind(tenant)
        .run()
    }
  })
  for (const field of [{ nextCursor: 'more' }, { error: { message: 'incomplete' } }]) {
    await t.test('rejects roster envelope with ' + Object.keys(field)[0], async () => {
      envelope = field
      members.delete('member-c')
      try {
        assert.equal(await call('/seats', 503), 'AUTH_UNAVAILABLE')
      } finally {
        members.add('member-c')
        envelope = {}
      }
    })
  }
  assert.equal(
    await db
      .prepare("SELECT COUNT(*) AS n FROM billing_team_seat WHERE revoked_reason='MEMBER_LEFT'")
      .first<number>('n'),
    0,
  )
  assert.equal(
    await db
      .prepare("SELECT COUNT(*) AS n FROM billing_audit WHERE operation='billing.seat.reconcile'")
      .first<number>('n'),
    0,
  )

  for (const reconcileDuringAbsence of [false, true]) {
    members.delete('member-c')
    if (reconcileDuringAbsence) assert.equal(await seatCount(), 4)
    members.add('member-c')
    const generation = 'rejoined-' + reconcileDuringAbsence
    generations.set('member-c', generation)
    const access = await entitlement('member-c')
    assert.equal(access.seatAssigned, false)
    assert.equal(access.mySeatAssigned, false)
    assert.equal(access.entitlements, null)
    assert.equal(await seatCount(), 4)
    const fresh = await assign('member-c', 201)
    assert.equal(await seatCount(), 5)
    assert.equal((await entitlement('member-c')).seatAssigned, true)
    assert.equal(
      await db
        .prepare('SELECT membership_id FROM billing_team_seat WHERE id=?')
        .bind(fresh.seatId)
        .first('membership_id'),
      generation,
    )
  }
  await db
    .prepare(
      "UPDATE billing_team_seat SET membership_id=NULL WHERE user_id='member-c' AND status='ACTIVE'",
    )
    .run()
  assert.equal((await entitlement('member-c')).seatAssigned, false)
  assert.equal(await seatCount(), 4)
  const replacement = await assign('member-c', 201)
  assert.equal(await seatCount(), 5)
  const reconciliations = await db
    .prepare("SELECT COUNT(*) AS n FROM billing_audit WHERE operation='billing.seat.reconcile'")
    .first<number>('n')
  assert.equal(reconciliations, 3)
  const memberView = await call('/seats', 200, { actor: 'member-a' })
  assert.equal(memberView.usedSeats, 5)
  assert.deepEqual(
    memberView.items.map((entry: { userId: string }) => entry.userId),
    ['member-a'],
  )

  const checkUrl = origin + '/internal/v1/work/seat' + team + '&product=WORK'
  const headers = {
    Authorization: 'Bearer member-b',
    'X-Molis-Internal-Secret': token,
    'X-Molis-Work-Subject': 'member-b',
    'X-Molis-Seat-Subject': 'member-a',
  }
  const check = () => caller.fetch(checkUrl, { headers })
  assert.equal((await runtime.dispatchFetch(checkUrl, { headers })).status, 404)
  assert.equal(
    (await caller.fetch(checkUrl, { headers: { ...headers, 'X-Molis-Work-Subject': 'owner' } }))
      .status,
    403,
  )
  const checked = await check()
  assert.equal(checked.status, 200)
  assert.deepEqual((await checked.json()).data, {
    product: 'WORK',
    ownerKind: 'TENANT',
    ownerId: tenant,
    userId: 'member-a',
    seatId: memberView.items[0].seatId,
  })

  const revoked = await call('/seats/member-a/revoke', 200, { body: {}, idempotency: 'revoke-a' })
  assert.equal(revoked.revokedReason, 'MANUAL')
  assert.equal((await entitlement('member-a')).seatAssigned, false)
  assert.equal((await (await check()).json()).data.seatId, null)
  assert.deepEqual(
    await call('/seats/member-a/revoke', 200, { body: {}, idempotency: 'revoke-a' }),
    revoked,
  )
  await assign('member-f', 201)
  members.delete('member-b')
  const rechecked = await call('/seats', 200)
  assert.equal(rechecked.usedSeats, 4)
  assert.equal(await entitlement('member-b', 404), 'NOT_FOUND')
  assert.equal(
    await db
      .prepare("SELECT revoked_reason FROM billing_team_seat WHERE user_id='member-b'")
      .first('revoked_reason'),
    'MEMBER_LEFT',
  )
  assert.equal(
    await db
      .prepare("SELECT COUNT(*) AS n FROM billing_audit WHERE operation='billing.seat.reconcile'")
      .first('n'),
    reconciliations + 1,
  )

  for (const [actor, retained] of [
    ['owner', true],
    ['member-a', false],
  ] as const) {
    const expired = await call('/entitlements/check', 200, {
      actor,
      body: {},
      publicEntry: true,
      at: periods.paidThroughAt + 1,
    })
    assert.equal(expired.active, false)
    assert.equal(expired.seatAssigned, false)
    assert.equal(expired.mySeatAssigned, retained)
    assert.equal(expired.entitlements, null)
  }

  disabled = true
  members.delete('member-c')
  const before = memberCalls
  assert.equal((await call('/seats', 200)).usedSeats, 4)
  assert.equal(memberCalls, before)
  assert.equal(
    await db
      .prepare("SELECT status FROM billing_team_seat WHERE user_id='member-c' AND id=?")
      .bind(replacement.seatId)
      .first('status'),
    'ACTIVE',
  )
  assert.equal(await call('/seats', 403, { actor: 'member-f' }), 'TENANT_DISABLED')
  assert.equal(await assign('member-f', 403), 'TENANT_DISABLED')
  assert.equal(await call('/seats/member-f/revoke', 403, { body: {} }), 'TENANT_DISABLED')
})
