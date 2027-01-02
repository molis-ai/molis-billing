import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { startLocalRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, seedPlans } from './d1-fixture.ts'

test('steady-state requests use one D1 snapshot and one batch per mutation', async (t) => {
  const secret = randomBytes(32).toString('base64url')
  const signing = randomBytes(32).toString('base64url')
  const actor = 'private-fixture-user'
  let policyVersion = 0
  let policyReads = 0
  let policyReply: 'valid' | 'invalid' | 'unavailable' | 'timeout' | 'unchanged' = 'valid'
  const policyTags: (string | null)[] = []
  let adminOrder = 'ALL'
  let teamRole = 'OWNER'
  const dictionary = JSON.parse(
    readFileSync(new URL('../rust/src/policy/defaults.json', import.meta.url), 'utf8'),
  )
  const subscription = dictionary.find(
    (scope: { scopeId: string }) => scope.scopeId === 'subscription-management',
  )
  const owner = { kind: 'TENANT', id: 'meter-team' }
  const queries: string[][] = []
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
    auth: async (request: Request) => {
      const path = new URL(request.url).pathname
      if (path === '/internal/v1/role-policies/subscription-management') {
        policyReads++
        const etag = request.headers.get('If-None-Match')
        policyTags.push(etag)
        if (policyReply === 'unchanged') {
          assert.ok(etag)
          return new Response(null, { status: 304, headers: { ETag: etag } })
        }
        assert.equal(request.method, 'GET')
        assert.equal(request.headers.get('Authorization'), null)
        assert.equal(request.headers.get('X-Molis-Internal-Secret'), secret)
        if (policyReply === 'unavailable') return new Response(null, { status: 503 })
        if (policyReply === 'timeout') {
          await new Promise((resolve) => setTimeout(resolve, 2200))
          return new Response(null, { status: 503 })
        }
        const grants = Object.fromEntries(
          subscription.capabilities.map((item: { code: string; defaults: object }) => [
            item.code,
            { ...item.defaults },
          ]),
        )
        grants['order.manage'].ADMIN = adminOrder
        if (policyReply === 'invalid') grants['order.manage'].MEMBER = 'ALL'
        return Response.json({ data: { scopeId: subscription.scopeId, policyVersion, grants } })
      }
      const input = await request.json()
      if (path.endsWith('/members/verify')) {
        queries.push(input.userIds)
        return Response.json({
          data: {
            tenantId: input.tenantId,
            tenantStatus: 'ACTIVE',
            activeMembers: input.userIds.map((userId: string) => ({
              userId,
              membershipId: 'member-' + userId,
              role: 'MEMBER',
            })),
          },
        })
      }
      if (path.endsWith('/audit/authorize'))
        return Response.json({ data: { userId: actor, permission: 'AUDIT_READ' } })
      const team = input.owner?.kind === 'TENANT'
      return Response.json({
        data: {
          userId: actor,
          owner: team ? owner : { kind: 'USER', id: actor },
          product: 'WORK',
          role: team ? teamRole : 'SELF',
          rolePolicyVersion: policyVersion,
          ...(team && { tenantStatus: 'ACTIVE' }),
        },
      })
    },
  })
  t.after(() => runtime.dispose())
  const caller = await runtime.getWorker('caller')
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  await seedPlans(db)
  const now = Date.UTC(2028, 0, 1)
  let policyClock = now
  let key = 0
  const usedIds = new Map<string, string>()
  async function call(label: string, path: string, method: string, body?: object, reuse?: string) {
    const writes = method === 'GET' || label.endsWith('entitlement') || reuse ? 0 : 1
    const headers: Record<string, string> = {
      'X-Molis-Internal-Secret': secret,
      'X-Test-Now': String(policyClock),
      'Idempotency-Key': reuse ?? 'meter-' + ++key,
    }
    if (!path.startsWith('/internal') || label === 'audit')
      headers.Authorization = 'Bearer private-fixture-token'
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
        'X-Test-Now': String(policyClock),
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

  const scope = '?ownerKind=TENANT&ownerId=' + owner.id
  const teamOrder = await call('team-create', orders + scope, 'POST', {
    planId: 'work-team-test',
    interval: 'MONTH',
  })
  await call('team-pay', orders + '/' + teamOrder.id + '/mock-pay' + scope, 'POST')
  await call('team-seats-empty', '/api/v1/seats' + scope, 'GET')
  const withSeat = '/api/v1/seats' + scope
  const initialSeatKey = 'meter-' + (key + 1)
  await call('team-seat-assign', withSeat, 'POST', { userId: actor })
  assert.deepEqual(queries.splice(0), [[actor]], 'only the affected IDs are verified')
  await call('team-seat-assign-replay', withSeat, 'POST', { userId: actor }, initialSeatKey)
  assert.deepEqual(queries.splice(0), [], 'idempotent replay skips member verification')
  await call('team-seat-assign-existing', withSeat, 'POST', { userId: 'member-two' })
  assert.deepEqual(
    queries.splice(0),
    [['member-two', actor]],
    'target and active seats use one Auth request',
  )
  console.log('AUTH_SAMPLE seat-assign verify_members=1')
  await call('team-seats', withSeat, 'GET')
  await call('team-entitlement', '/api/v1/entitlements/check' + scope, 'POST')
  const teamUsage = { ...usage, owner }
  const teamHold = (
    await call('team-hold', credits + '/holds', 'POST', {
      ...teamUsage,
      amount: 10,
      expiresAt: now + 1000,
    })
  ).hold
  await call('team-consume', credits + '/consume', 'POST', { ...teamUsage, amount: 1 })
  await call('team-settle', credits + '/holds/' + teamHold.id + '/settle', 'POST', {
    ...teamUsage,
    segments: [{ occurredAt: now, amount: 2 }],
  })
  await call('team-release', credits + '/holds/' + teamHold.id + '/release', 'POST', teamUsage)

  // Reuse the active team seats and personal period, checking D1 costs on every write.
  async function reserveFor(identity: typeof usage, referenceId: string) {
    return call(referenceId, credits + '/holds', 'POST', { ...identity, referenceId, amount: '10' })
  }
  const personalConsumed = () =>
    db
      .prepare("SELECT SUM(consumed) AS total FROM billing_credit_period WHERE owner_kind='USER'")
      .first('total')
  const before = await personalConsumed()
  for (let i = 0; i < 3; i++) {
    const referenceId = 'team-abort-' + i
    const reserved = await reserveFor(teamUsage, referenceId)
    assert.equal(reserved.abusePolicy, 'NORMAL')
    await call(
      'settle-' + referenceId,
      credits + '/holds/' + reserved.hold.id + '/settle',
      'POST',
      {
        ...teamUsage,
        referenceId,
        mode: 'CAP_TO_HOLD',
        requestedUnits: '0',
        procurement: {
          attemptId: referenceId,
          promptId: 'general.chat',
          provider: 'deepseek',
          model: 'molis/deepseek-flash',
          pricingVersion: 'v2026.12',
          terminationReason: 'USER_ABORT',
          usageSource: 'ZERO',
          meteringStatus: 'PENDING',
          usageEvidence: 'MMMM',
          attribution: 'ZERO_COST',
          estimatedInputTokens: '1',
          estimatedOutputTokens: '1',
          inputHitTokens: '0',
          inputMissTokens: '0',
          outputTokens: '0',
          costMicroCny: '0',
          holdOverrunMicroCny: '0',
          abortRiskMicroCny: '0',
        },
      },
    )
  }
  assert.equal(
    (await reserveFor(teamUsage, 'limited-member')).abusePolicy,
    'FORCE_NON_STREAM_AND_CAP_INPUT',
  )
  assert.equal(
    (await reserveFor({ ...teamUsage, actorUserId: 'member-two' }, 'other-member')).abusePolicy,
    'NORMAL',
  )
  assert.equal((await reserveFor(usage, 'personal-scope')).abusePolicy, 'NORMAL')
  assert.equal(await personalConsumed(), before)
  assert.deepEqual(
    (
      await db
        .prepare(
          'SELECT owner_kind, owner_id, actor_user_id, consecutive_aborts FROM billing_abuse_state',
        )
        .all()
    ).results,
    [{ owner_kind: 'TENANT', owner_id: owner.id, actor_user_id: actor, consecutive_aborts: 3 }],
  )
  const revoke = '/api/v1/seats/' + actor + '/revoke' + scope
  const revokeKey = 'meter-' + (key + 1)
  await call('team-seat-revoke', revoke, 'POST', {})
  await call('team-seat-revoke-replay', revoke, 'POST', {}, revokeKey)
  await call('audit', '/internal/v1/audit-events', 'GET')
  assert.equal(policyReads, 0, 'default-version hot paths never fetch policy')
  teamRole = 'ADMIN'
  const orderInput = { planId: 'work-team-test', interval: 'MONTH' }
  async function expectOrderDenied() {
    const response = await caller.fetch('https://billing.internal' + orders + scope, {
      method: 'POST',
      headers: {
        'X-Molis-Internal-Secret': secret,
        'X-Test-Now': String(policyClock),
        'Idempotency-Key': 'meter-' + ++key,
        Authorization: 'Bearer private-fixture-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(orderInput),
    })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'FORBIDDEN')
  }
  policyVersion = 1
  policyReply = 'unavailable'
  await call('cold-default-fallback', orders + scope, 'POST', orderInput)
  await call('cold-default-backoff', orders + scope, 'POST', orderInput)
  assert.equal(policyReads, 1, 'cooldown holds the compiled defaults after a failed cold refresh')

  policyVersion = 2
  policyReply = 'valid'
  adminOrder = 'NONE'
  await call('new-version-during-backoff', orders + scope, 'POST', orderInput)
  assert.equal(policyReads, 1, 'a newer hint does not bypass the 15-second cooldown')
  policyClock += 15_500
  await expectOrderDenied()
  await expectOrderDenied()
  assert.equal(
    policyReads,
    2,
    'a valid version is fetched once and applied to the triggering request',
  )

  policyVersion = 3
  policyReply = 'invalid'
  adminOrder = 'ALL'
  await expectOrderDenied()
  await expectOrderDenied()
  assert.equal(
    policyReads,
    3,
    'tampered grants neither replace the last policy nor cause immediate retries',
  )

  policyClock += 15_500
  policyVersion = 4
  policyReply = 'timeout'
  await expectOrderDenied()
  await expectOrderDenied()
  assert.equal(policyReads, 4, 'timeout retains the last policy with backoff')

  policyClock += 17_500
  policyVersion = 5
  policyReply = 'valid'
  await call('restored-admin-order', orders + scope, 'POST', orderInput)
  await call('stable-admin-order', orders + scope, 'POST', orderInput)
  assert.equal(policyReads, 5)
  policyVersion = 4
  await call('stale-auth-hint', orders + scope, 'POST', orderInput)
  assert.equal(policyReads, 5, 'a stale Auth isolate does not roll back current grants')
  assert.deepEqual(policyTags, ['"v0"', '"v0"', '"v2"', '"v2"', '"v2"'])
  policyVersion = 6
  policyReply = 'unchanged'
  await call('unchanged-policy-fallback', orders + scope, 'POST', orderInput)
  await call('unchanged-policy-backoff', orders + scope, 'POST', orderInput)
  assert.equal(
    policyReads,
    6,
    'a 304 preserves the existing policy and cools down a mismatched hint',
  )
  assert.equal(policyTags.at(-1), '"v5"')
  console.log('POLICY_SAMPLE steady_fetches=0 changed_fetches=1 if_none_match=' + policyTags.at(-1))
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
