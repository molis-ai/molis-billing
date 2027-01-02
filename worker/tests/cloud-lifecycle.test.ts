import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'

import { startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, sqlFile } from './d1-fixture.ts'

const day = 86_400_000
const initial = Date.UTC(2027, 0, 1)
const origin = 'https://billing.internal'
const lifecycle = '/internal/v1/subscriptions/lifecycle'
const starter = 'work-team-starter'
const growth = 'work-team-growth'

async function fixture(t: TestContext, team = true) {
  const key = () => randomBytes(32).toString('base64url')
  const secret = key()
  const signing = key()
  const owner = team ? { kind: 'TENANT', id: 'team' } : { kind: 'USER', id: 'owner' }
  let now = initial
  const role = (user: string) =>
    user === 'owner' ? 'OWNER' : user === 'admin' ? 'ADMIN' : 'MEMBER'
  const runtime = startRawRuntime({
    bindings: {
      MOLIS_ENVIRONMENT: 'test',
      MOLIS_INTERNAL_SECRET: secret,
      MOLIS_MOCK_WEBHOOK_SECRET: signing,
    },
    auth: async (req: Request) => {
      assert.equal(req.headers.get('X-Molis-Internal-Secret'), secret)
      const { tenantId, userIds, product } = await req.json()
      if (userIds)
        return Response.json({
          data: {
            tenantId,
            tenantStatus: 'ACTIVE',
            activeMembers: userIds.map((userId: string) => ({
              userId,
              membershipId: 'm-' + userId,
              role: role(userId),
            })),
          },
        })
      const userId = req.headers.get('Authorization')?.slice(7)
      assert.ok(userId)
      return Response.json({
        data: {
          owner,
          product,
          userId,
          role: team ? role(userId) : 'SELF',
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

  async function read(response: Promise<Response>, expected: number) {
    const result = await response
    const reply = await result.json()
    assert.equal(result.status, expected, JSON.stringify(reply))
    return reply.data ?? reply.error.code
  }
  function call(path: string, body?: object, status = 200, actor = 'owner', extra = {}) {
    const scope = '?product=WORK&ownerKind=' + owner.kind + '&ownerId=' + owner.id
    return read(
      caller.fetch(origin + '/api/v1/' + path + scope, {
        method: body ? 'POST' : 'GET',
        headers: {
          'X-Test-Now': String(now),
          'X-Molis-Internal-Secret': secret,
          Authorization: 'Bearer ' + actor,
          ...(body && { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }),
          ...extra,
        },
        body: body && JSON.stringify(body),
      }),
      status,
    )
  }
  const make = (planId: string, disclosed = true, headers = {}, status = 201) =>
    call(
      'orders',
      { planId, interval: 'MONTH', ...(disclosed && { cloudHistoryDisclosureAccepted: true }) },
      status,
      'owner',
      headers,
    )
  const pay = (id: string, status = 200, extra = {}) =>
    call('orders/' + id + '/mock-pay', {}, status, 'owner', extra)
  const notify = (
    order: { id: string; amountMinor: string; currency: string },
    status = 200,
    amountMinor = order.amountMinor,
  ) => {
    const body = JSON.stringify({
      eventId: 'pay.' + order.id,
      kind: 'PAYMENT',
      paymentId: 'mock.' + order.id,
      orderId: order.id,
      amountMinor,
      currency: order.currency,
    })
    return read(
      runtime.dispatchFetch(origin + '/api/v1/webhooks/mock', {
        method: 'POST',
        headers: {
          'X-Test-Now': String(now),
          'X-Molis-Payment-Signature': createHmac('sha256', signing).update(body).digest('hex'),
        },
        body,
      }),
      status,
    )
  }
  function service(payload = {}, status = 200, credential = secret, publicEntry = false) {
    const options = {
      method: 'POST',
      headers: {
        'X-Test-Now': String(now),
        'X-Molis-Internal-Secret': credential,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ product: 'WORK', owner, action: 'CHECK', ...payload }),
    }
    return read(
      publicEntry
        ? runtime.dispatchFetch(origin + lifecycle, options)
        : caller.fetch(origin + lifecycle, options),
      status,
    )
  }
  const assign = (userId: string, status = 201, actor = 'admin') =>
    call('seats', { userId }, status, actor)
  const rows = async (table: string) => db.prepare('SELECT COUNT(*) n FROM ' + table).first('n')
  return { db, service, call, make, pay, notify, assign, rows, clock: (n: number) => (now = n) }
}

test('expired 12→5 resets every assignment exactly at activation and preserves replacement seats on replay', async (t) => {
  const f = await fixture(t)
  const first = await f.pay((await f.make(growth)).id)
  const users = ['owner', ...Array.from({ length: 11 }, (_, i) => 'member-' + i)]
  for (const id of users) await f.assign(id)
  const renewal = await f.pay((await f.make(growth)).id)
  assert.equal(renewal.servicePeriod.startsAt, first.servicePeriod.endsAt)
  assert.equal((await f.call('seats')).usedSeats, 12)
  assert.equal((await f.service()).hasFuture, true)
  assert.equal((await f.service()).paidThroughAt, renewal.servicePeriod.endsAt)
  f.clock(renewal.servicePeriod.endsAt)
  const expired = await f.make(starter)
  assert.equal((await f.call('seats')).usedSeats, 12)
  assert.equal(await f.notify(expired, 400, '1'), 'INVALID_REQUEST')
  await f.pay(expired.id, 503, { 'X-Test-Fail-After-Grant': '1' })
  assert.equal(await f.rows('billing_seat_capacity_reset'), 0)
  f.clock(expired.paymentExpiresAt)
  assert.equal(await f.notify(expired, 409), 'ORDER_EXPIRED')
  assert.equal((await f.call('seats')).usedSeats, 12)
  const next = await f.make(starter)
  const paid = await f.notify(next)
  assert.equal(paid.status, 'PAID')
  assert.equal(await f.rows('billing_seat_capacity_reset'), 12)
  const archived = await f.db
    .prepare(
      "SELECT seat_id,membership_id,seat_version FROM billing_seat_capacity_reset WHERE user_id='owner'",
    )
    .first()
  assert.ok(archived)
  const hasGeneration = (
    await f.db.prepare('PRAGMA table_info(billing_team_seat)').all()
  ).results.some((row) => row.name === 'membership_id')
  assert.equal(archived.membership_id, hasGeneration ? 'm-owner' : null)
  assert.equal(archived.seat_version, 1)
  await assert.rejects(
    f.db
      .prepare(
        "INSERT INTO billing_team_seat(id,product,tenant_id,user_id,status,assigned_by,assigned_at) VALUES (?,'WORK','team','fresh','ACTIVE','admin',0)",
      )
      .bind(archived.seat_id)
      .run(),
    /retired seat id/,
  )
  const seats = await f.call('seats')
  assert.deepEqual([seats.usedSeats, seats.seatLimit], [0, '5'])
  for (const id of users) {
    const rights = await f.call('entitlements/check', {}, 200, id)
    assert.deepEqual(
      [rights.seatAssigned, rights.mySeatAssigned, rights.entitlements],
      [false, false, null],
    )
  }
  assert.equal(await f.assign('member-0', 403, 'member-0'), 'FORBIDDEN')
  for (let n = 0; n < 5; n++) await f.assign('fresh-' + n)
  assert.equal(await f.assign('fresh-5', 409), 'SEAT_LIMIT_REACHED')
  const before = await f.call('seats')
  assert.deepEqual(await f.notify(next), paid)
  assert.deepEqual(await f.call('seats'), before)
  assert.equal(await f.rows('billing_seat_capacity_reset'), 12)
  assert.equal(await f.rows('billing_order_service_period'), 3)
})

test('existing seats at the exact limit survive, old history promises outlive a second disclosed term', async (t) => {
  const f = await fixture(t)
  const old = await f.pay((await f.make(growth, false)).id)
  for (let n = 0; n < 5; n++) await f.assign('member-' + n)
  const end = old.servicePeriod.endsAt
  f.clock(end)
  const before = await f.service()
  assert.equal(before.cleanupDisclosed, false)
  assert.equal(before.historyRetentionDays, '365')
  assert.equal(before.cleanupAt, end + 365 * day)
  const next = await f.pay((await f.make(starter)).id)
  assert.equal((await f.call('seats')).usedSeats, 5)
  assert.equal(await f.rows('billing_seat_capacity_reset'), 0)
  const ended = next.servicePeriod.endsAt
  f.clock(ended + 90 * day)
  const after = await f.service()
  assert.equal(after.historyRetentionDays, '180')
  assert.equal(after.cleanupDisclosed, true)
  assert.equal(after.protectedUntil, end + 365 * day)
  assert.equal(after.cleanupAt, end + 365 * day)
  await f.service({ action: 'CLAIM', claimId: 'a', expectedEndedAt: ended }, 409)
})

test('only internal lifecycle callers claim the exact expired generation and serialize with activation', async (t) => {
  const f = await fixture(t, false)
  await f.service({}, 404, 'incorrect')
  await f.service({}, 404, undefined, true)
  await f.service({ product: 'OTHER' }, 400)
  await f.service({ action: 'CLAIM' }, 400)
  const unknown = await f.service()
  assert.equal(unknown.endedAt, null)
  assert.equal(unknown.cleanupAt, null)
  const key = { 'Idempotency-Key': randomUUID() }
  const original = await f.make('work-personal-pro', true, key)
  assert.equal(await f.make('work-personal-pro', false, key, 409), 'IDEMPOTENCY_CONFLICT')
  const paid = await f.pay(original.id)
  const end = paid.servicePeriod.endsAt
  const job = { action: 'CLAIM', expectedEndedAt: end, claimId: 'job' }
  const release = { action: 'RELEASE', claimId: 'job' }
  const due = end + 90 * day
  const state = await f.service()
  assert.deepEqual(
    [state.active, state.endedAt, state.paidThroughAt, state.cleanupAt],
    [true, null, end, due],
  )
  f.clock(due - 1)
  await f.service(job, 409)
  f.clock(due)
  await f.service({ ...job, expectedEndedAt: end - 1 }, 409)
  const claim = await f.service(job)
  assert.equal(claim.claimUntil, due + 60_000)
  assert.equal(claim.claimId, 'job')
  f.clock(due + 100)
  assert.equal((await f.service(job)).claimUntil, claim.claimUntil)
  await f.service({ ...job, claimId: 'other' }, 409)
  await f.service({ ...release, claimId: 'other' })
  assert.equal(await f.make('work-personal-sync', true, {}, 409), 'VERSION_CONFLICT')
  assert.equal((await f.service()).active, false)
  await f.service(release)
  await f.service(release)
  const next = await f.make('work-personal-sync')
  await f.service(job, 409)
  assert.equal((await f.notify(next)).status, 'PAID')
  await f.service(job, 409)
  assert.equal((await f.service()).active, true)
})

test('an abandoned cleanup lease expires, a fresh disclosed 365-day plan clears at day 90', async (t) => {
  const f = await fixture(t)
  const paid = await f.pay((await f.make(growth)).id)
  const end = paid.servicePeriod.endsAt
  f.clock(end + 90 * day)
  const job = { action: 'CLAIM', expectedEndedAt: end, claimId: 'abandoned' }
  const claim = await f.service(job)
  assert.equal(claim.historyRetentionDays, '365')
  assert.equal(claim.protectedUntil, null)
  await f.make(starter, true, {}, 409)
  f.clock(claim.claimUntil)
  const order = await f.make(starter)
  assert.equal((await f.pay(order.id)).status, 'PAID')
  await f.service(job, 409)
})

test('pending payment wins over cleanup, expired and duplicate notifications cannot change a lease', async (t) => {
  const f = await fixture(t)
  const old = await f.make(growth)
  const first = await f.notify(old)
  const end = first.servicePeriod.endsAt
  const job = { action: 'CLAIM', expectedEndedAt: end, claimId: 'old' }
  f.clock(end + 90 * day)
  const pending = await f.make(starter)
  f.clock(pending.paymentExpiresAt - 1)
  await f.service(job, 409)
  f.clock(pending.paymentExpiresAt)
  const granted = await f.service(job)
  assert.deepEqual(await f.notify(old), first)
  assert.equal(await f.notify(pending, 409), 'ORDER_EXPIRED')
  assert.equal((await f.service(job)).claimUntil, granted.claimUntil)
  await f.service({ action: 'RELEASE', claimId: job.claimId })
  const replacement = await f.make(starter)
  f.clock(replacement.paymentExpiresAt - 1)
  const paid = await f.notify(replacement)
  assert.equal(paid.servicePeriod.startsAt, replacement.paymentExpiresAt - 1)
  await f.service(job, 409)
  const future = await f.pay((await f.make(starter)).id)
  assert.equal(future.servicePeriod.startsAt, paid.servicePeriod.endsAt)
  assert.equal((await f.service()).hasFuture, true)
  await f.service(job, 409)
})
