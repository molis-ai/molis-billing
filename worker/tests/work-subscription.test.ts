import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { startRawRuntime } from '../scripts/local-runtime.mjs'
import { applySchema, seedPlans } from './d1-fixture.ts'

test('Auth and Work share catalog, subscriptions, balance, ledger, orders and replay keys', async (t) => {
  const secret = randomBytes(32).toString('base64url')
  const runtime = startRawRuntime({
    bindings: { MOLIS_ENVIRONMENT: 'test', MOLIS_INTERNAL_SECRET: secret },
    auth: async (request: Request) => {
      const { owner, product, sessionScope } = await request.json()
      const work = request.headers.get('Authorization') === 'Bearer desktop'
      assert.equal(sessionScope, work ? 'ANY' : undefined)
      return Response.json({ data: { product, owner, role: 'SELF', userId: 'alice' } })
    },
  })
  t.after(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', 'billing')
  await applySchema(db)
  await seedPlans(db)
  const caller = await runtime.getWorker('caller')
  const key = randomUUID()
  const url = (path: string) =>
    'https://billing.internal/api/v1/' + path + '?product=WORK&ownerKind=USER&ownerId=alice'
  const call = (path: string, desktop: boolean, order = false) =>
    caller.fetch(url(path), {
      method: order ? 'POST' : 'GET',
      headers: {
        'X-Molis-Internal-Secret': secret,
        Authorization: desktop ? 'Bearer desktop' : 'Bearer web',
        ...(desktop && { 'X-Molis-Work-Subject': 'alice' }),
        ...(order && { 'Content-Type': 'application/json', 'Idempotency-Key': key }),
      },
      ...(order && {
        body: JSON.stringify({
          planId: 'work-personal-test',
          interval: 'MONTH',
          billingTimeZone: 'Asia/Shanghai',
        }),
      }),
    })
  const created = await call('orders', true, true)
  const payload = await created.json()
  assert.equal(created.ok, true, JSON.stringify(payload))
  assert.equal(payload.data.status, 'PENDING_PAYMENT')
  assert.equal((await (await call('orders', false, true)).json()).data.id, payload.data.id)
  for (const path of [
    'catalog/plans',
    'subscriptions',
    'credits/balance',
    'credits/ledger',
    'orders',
  ]) {
    const web = await call(path, false)
    assert.equal(web.status, 200, path)
    const { data: webData } = await web.json()
    const work = await call(path, true)
    assert.equal(work.status, 200, path)
    const { data } = await work.json()
    assert.deepEqual(data, webData)
    if (path === 'catalog/plans') assert.equal(data.items[0].tierRank, 1)
    if (path === 'orders') assert.equal(data.items.length, 1)
  }
  const spoof = await runtime.dispatchFetch(url('orders'), {
    headers: { Authorization: 'Bearer desktop', 'X-Molis-Work-Subject': 'alice' },
  })
  assert.equal(spoof.status, 404)
})
