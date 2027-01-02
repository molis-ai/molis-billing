import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { test, type TestContext } from 'node:test'

const migrations = new URL('../migrations/', import.meta.url)
const readiness = readFileSync(new URL('../rust/src/core/readiness.sql', import.meta.url), 'utf8')
const tables = [
  'billing_provider_statement',
  'billing_ai_procurement',
  'billing_ai_monthly_rollup',
  'billing_period_cost_rollup',
  'billing_rollup_cursor',
  'billing_abuse_state',
  'billing_reconciliation_diff',
]

function database(t: TestContext, through: string | null = '0004') {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys = ON')
  for (const file of readdirSync(migrations)
    .filter((file) => file.endsWith('.sql'))
    .sort()) {
    if (through === null || file.slice(0, 4) <= through) {
      db.exec(readFileSync(new URL(file, migrations), 'utf8'))
    }
  }
  return db
}

function insert(db: DatabaseSync, table: string, row: Record<string, SQLInputValue>) {
  const columns = Object.keys(row)
  return db
    .prepare(
      `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
    )
    .run(...Object.values(row))
}

const subject = { product: 'WORK', owner_kind: 'USER', owner_id: 'owner' }
const order = {
  ...subject,
  id: 'order',
  actor_user_id: 'owner',
  plan_id: 'work-personal-test',
  plan_version: 1,
  interval: 'MONTH',
  currency: 'CNY',
  amount_minor: 1000,
  monthly_credits: 100,
  billing_time_zone: 'Asia/Shanghai',
  status: 'PAID',
  created_at: 0,
  payment_expires_at: 1800000,
  paid_at: 1,
  payment_provider: 'mock',
  provider_payment_id: 'payment',
}

function seed(db: DatabaseSync) {
  db.exec(readFileSync(new URL('fixtures/plans.sql', import.meta.url), 'utf8'))
  insert(db, 'billing_order', order)
  insert(db, 'billing_subscription', {
    ...subject,
    id: 'subscription',
    plan_id: order.plan_id,
    billing_time_zone: order.billing_time_zone,
    anchor_at: 1,
  })
  insert(db, 'billing_order_service_period', {
    ...subject,
    order_id: order.id,
    subscription_id: 'subscription',
    plan_id: order.plan_id,
    month_offset: 0,
    month_count: 1,
    starts_at: 1,
    ends_at: 1000,
  })
  insert(db, 'billing_credit_period', {
    ...subject,
    id: 'period',
    order_id: order.id,
    month_index: 0,
    starts_at: 1,
    expires_at: 1000,
    status: 'ACTIVE',
    granted: 100,
    available: 70,
    reserved: 20,
    consumed: 10,
    expired: 0,
    granted_at: 1,
    updated_at: 1,
  })
  insert(db, 'billing_credit_hold', {
    ...subject,
    id: 'hold',
    credit_period_id: 'period',
    reference_id: 'reference',
    actor_user_id: 'owner',
    calling_service: 'work',
    request_id: 'request',
    status: 'OPEN',
    amount: 20,
    reserved: 20,
    settled: 0,
    released: 0,
    expired: 0,
    occurred_at: 1,
    created_at: 1,
    expires_at: 100,
    updated_at: 1,
  })
  insert(db, 'billing_audit', {
    ...subject,
    id: 'audit',
    calling_service: 'work',
    actor_user_id: 'owner',
    operation: 'adjust',
    target_id: 'period',
    request_id: 'request',
    details_json: '{}',
    created_at: 1,
  })
}

const adjustment = {
  ...subject,
  id: 'refund',
  credit_period_id: 'period',
  kind: 'ADJUST_REFUND',
  delta_available: 5,
  delta_consumed: -5,
  calling_service: 'work',
  request_id: 'request',
  audit_id: 'audit',
  occurred_at: 1,
  created_at: 1,
}

const procurement = {
  ...subject,
  attempt_id: 'attempt',
  hold_id: 'hold',
  credit_period_id: 'period',
  order_id: 'order',
  actor_user_id: 'owner',
  prompt_id: 'general.chat',
  provider: 'deepseek',
  model: 'molis/deepseek-flash',
  pricing_version: 'v2026.12',
  usage_source: 'OFFICIAL',
  attribution: 'USER',
  estimated_input_tokens: 100,
  estimated_output_tokens: 20,
  input_hit_tokens: 80,
  input_miss_tokens: 20,
  output_tokens: 10,
  reserved_units: 20,
  billed_units: 10,
  released_units: 10,
  cost_micro_cny: 1,
  hold_overrun_micro_cny: 0,
  abort_risk_micro_cny: 0,
  occurred_at: 100,
  created_at: 101,
}

test('0004 creates seven STRICT tables', (t) => {
  const db = database(t, '0003')
  for (const name of tables) {
    assert.throws(() => db.prepare(`SELECT 1 FROM ${name}`), /no such table/)
  }
  db.exec(readFileSync(new URL('0004_ai_token_billing.sql', migrations), 'utf8'))
  for (const name of tables) {
    assert.equal(
      db.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(name)?.strict,
      1,
    )
  }
})

test('readiness requires the full migration chain but accepts an empty catalog', (t) => {
  const db = database(t, '0007')
  for (const file of [
    '0008_plan_tier_and_upgrade.sql',
    '0009_ai_termination_and_audit.sql',
    '0010_cloud_lifecycle.sql',
  ]) {
    assert.throws(() => db.prepare(readiness).get(), /no such table|no such column/)
    db.exec(readFileSync(new URL(file, migrations), 'utf8'))
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM billing_plan').get()?.n, 0)
  assert.equal(db.prepare(readiness).get()?.ok, 1)
  db.exec('ALTER TABLE billing_plan_version DROP COLUMN tier_rank')
  assert.throws(() => db.prepare(readiness).get(), /no such column: tier_rank/)
})

test('readiness rejects an incomplete metering rollout', (t) => {
  const db = database(t, null)
  for (const [table, fields] of [
    [
      'billing_ai_procurement',
      [
        'termination_reason',
        'metering_status',
        'usage_evidence',
        'model_version',
        'tokenizer_version',
        'tokenizer_sha256',
      ],
    ],
    ['billing_ai_monthly_rollup', ['pending_calls', 'partial_calls', 'estimated_calls']],
  ] as const) {
    for (const field of fields) {
      db.exec('SAVEPOINT incomplete')
      db.exec(`ALTER TABLE ${table} DROP COLUMN ${field}`)
      assert.throws(() => db.prepare(readiness).get(), new RegExp('no such column: ' + field))
      db.exec('ROLLBACK TO incomplete; RELEASE incomplete')
      assert.equal(db.prepare(readiness).get()?.ok, 1)
    }
  }
})

test('readiness detects missing task, seat and lifecycle fields even on empty tables', (t) => {
  const db = database(t, null)
  const columns = {
    billing_credit_hold: ['billing_task_id', 'task_type', 'call_type', 'task_detail'],
    billing_team_seat: ['membership_id'],
    billing_order: ['cloud_history_disclosed'],
    billing_cloud_cleanup_claim: [
      'product',
      'owner_kind',
      'owner_id',
      'ended_at',
      'claim_id',
      'claim_until',
    ],
    billing_seat_capacity_reset: [
      'order_id',
      'seat_id',
      'product',
      'tenant_id',
      'user_id',
      'membership_id',
      'seat_version',
      'assigned_by',
      'assigned_at',
      'reset_at',
    ],
  }
  for (const [table, fields] of Object.entries(columns)) {
    for (const field of fields) {
      db.exec('SAVEPOINT incomplete')
      // Rename keeps dependent triggers and indexes present, isolating the missing column.
      db.exec(`ALTER TABLE ${table} RENAME COLUMN ${field} TO missing_column`)
      assert.throws(() => db.prepare(readiness).get(), /no such column/, `${table}.${field}`)
      db.exec('ROLLBACK TO incomplete; RELEASE incomplete')
      assert.equal(db.prepare(readiness).get()?.ok, 1)
    }
  }
})

test('readiness rejects missing named billing indexes and triggers', (t) => {
  const db = database(t, null)
  const objects = db
    .prepare(
      "SELECT type,name FROM sqlite_schema WHERE type IN ('trigger','index') AND name GLOB 'billing_*'",
    )
    .all()
  assert.ok(objects.length)
  for (const { type, name } of objects) {
    db.exec('SAVEPOINT incomplete')
    db.exec(`DROP ${type} ${name}`)
    assert.equal(db.prepare(readiness).get()?.ok, 0, String(name))
    db.exec('ROLLBACK TO incomplete; RELEASE incomplete')
    assert.equal(db.prepare(readiness).get()?.ok, 1)
  }
})

test('full schema readiness requires all seven AI tables', (t) => {
  const db = database(t, null)
  assert.equal(db.prepare(readiness).get()?.ok, 1)
  for (const name of tables) {
    db.exec('SAVEPOINT incomplete')
    db.exec(`DROP TABLE ${name}`)
    assert.throws(() => db.prepare(readiness).get(), /no such table/)
    db.exec('ROLLBACK TO incomplete; RELEASE incomplete')
  }
})

test('purchase revenue is captured from the immutable plan version for both intervals', (t) => {
  const db = database(t)
  seed(db)
  insert(db, 'billing_order', {
    ...order,
    id: 'year',
    interval: 'YEAR',
    amount_minor: 10000,
    provider_payment_id: 'year-payment',
  })
  assert.deepEqual(
    db
      .prepare('SELECT ai_revenue_minor FROM billing_order ORDER BY id')
      .all()
      .map((row) => row.ai_revenue_minor),
    [100, 100],
  )
  assert.throws(
    () => db.exec("UPDATE billing_order SET ai_revenue_minor = 0 WHERE id = 'order'"),
    /immutable/,
  )
  assert.throws(
    () => insert(db, 'billing_order', { ...order, id: 'wrong', ai_revenue_minor: 1 }),
    /quote differs/,
  )
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_plan_version SET ai_revenue_minor=0 WHERE plan_id='work-personal-test'",
      ),
    /immutable/,
  )
  assert.throws(
    () =>
      db.exec(`INSERT INTO billing_plan_version
    (plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,ai_revenue_minor)
    VALUES ('bad',1,'WORK','USER','Bad','CNY',1,1,1,-1)`),
    /CHECK/,
  )
  db.exec(`INSERT INTO billing_plan_version
    (plan_id,plan_version,product,owner_kind,name,currency,monthly_price_minor,yearly_price_minor,monthly_credits,ai_revenue_minor)
    VALUES ('work-personal-test',2,'WORK','USER','New','CNY',1000,10000,100,200);
    UPDATE billing_plan SET current_version=2 WHERE plan_id='work-personal-test'`)
  assert.equal(
    db.prepare("SELECT ai_revenue_minor FROM billing_order WHERE id='order'").get()
      ?.ai_revenue_minor,
    100,
  )
})

test('fee, renew count and adjustment shapes preserve conservation', (t) => {
  const db = database(t)
  seed(db)
  const payment = {
    provider: 'mock',
    external_event_id: 'event',
    event_kind: 'PAYMENT',
    provider_payment_id: 'payment',
    order_id: 'order',
    amount_minor: 1000,
    currency: 'CNY',
    request_hash: 'a'.repeat(64),
    response_json: '{}',
    audit_id: 'audit',
    occurred_at: 1,
    received_at: 1,
  }
  insert(db, 'billing_payment_event', payment)
  assert.equal(db.prepare('SELECT fee_minor FROM billing_payment_event').get()?.fee_minor, 0)
  assert.throws(
    () =>
      insert(db, 'billing_payment_event', {
        ...payment,
        external_event_id: 'negative',
        fee_minor: -1,
      }),
    /CHECK/,
  )
  assert.equal(db.prepare('SELECT renew_count FROM billing_credit_hold').get()?.renew_count, 0)
  db.exec('UPDATE billing_credit_hold SET renew_count=15')
  for (const count of [-1, 16]) {
    assert.throws(
      () => db.prepare('UPDATE billing_credit_hold SET renew_count=?').run(count),
      /CHECK/,
    )
  }
  assert.throws(() => db.exec('UPDATE billing_credit_hold SET reserved=19'), /CHECK/)
  assert.throws(() => db.exec('UPDATE billing_credit_period SET available=71'), /CHECK/)
  insert(db, 'billing_credit_ledger', adjustment)
  insert(db, 'billing_credit_ledger', {
    ...adjustment,
    id: 'expired-refund',
    delta_granted: 5,
    delta_consumed: 0,
  })
  for (const bad of [
    { delta_available: 0, delta_consumed: 0 },
    { delta_available: -5, delta_consumed: 5 },
    { delta_available: 5, delta_consumed: 0 },
    { delta_available: 5, delta_consumed: 0, delta_reserved: -5 },
    { delta_available: 5, delta_consumed: -5, delta_expired: 1, delta_granted: 1 },
  ]) {
    assert.throws(
      () => insert(db, 'billing_credit_ledger', { ...adjustment, id: 'bad', ...bad }),
      /CHECK/,
    )
  }
  assert.throws(() => db.exec('UPDATE billing_credit_ledger SET delta_available=1'), /append-only/)
  assert.throws(() => db.exec('DELETE FROM billing_credit_ledger'), /append-only/)
  assert.throws(
    () =>
      db.exec(
        "INSERT OR REPLACE INTO billing_credit_ledger SELECT * FROM billing_credit_ledger WHERE id='refund'",
      ),
    /append-only/,
  )
})

test('procurement enforces scope, amount conservation, enums and a monotonic sequence', (t) => {
  const db = database(t)
  seed(db)
  const first = insert(db, 'billing_ai_procurement', procurement).lastInsertRowid
  assert.throws(() => insert(db, 'billing_ai_procurement', procurement), /UNIQUE/)
  for (const bad of [
    { usage_source: 'UNKNOWN' },
    { attribution: 'UNKNOWN' },
    { owner_kind: 'UNKNOWN' },
    { owner_id: 'other' },
    { actor_user_id: 'other' },
    { hold_id: 'missing' },
    { credit_period_id: 'missing' },
    { order_id: 'missing' },
    { billed_units: 21, released_units: 0 },
    { released_units: 11 },
    { output_tokens: 1.5 },
  ]) {
    assert.throws(
      () => insert(db, 'billing_ai_procurement', { ...procurement, attempt_id: 'bad', ...bad }),
      /CHECK|FOREIGN KEY|INTEGER/,
    )
  }
  for (const [column, value] of Object.entries(procurement)) {
    if (typeof value === 'number') {
      assert.throws(
        () =>
          insert(db, 'billing_ai_procurement', {
            ...procurement,
            attempt_id: 'negative',
            [column]: -1,
          }),
        /CHECK/,
      )
    }
  }
  for (const attribution of ['PLATFORM_FAULT', 'ZERO_COST']) {
    assert.throws(
      () =>
        insert(db, 'billing_ai_procurement', { ...procurement, attempt_id: 'bad', attribution }),
      /CHECK/,
    )
    assert.throws(
      () =>
        insert(db, 'billing_ai_procurement', {
          ...procurement,
          attempt_id: 'bad',
          attribution,
          billed_units: 0,
          released_units: 19,
        }),
      /CHECK/,
    )
    assert.throws(
      () =>
        db
          .prepare('UPDATE billing_ai_procurement SET attribution=? WHERE attempt_id=?')
          .run(attribution, 'attempt'),
      /CHECK/,
    )
  }
  const zero = insert(db, 'billing_ai_procurement', {
    ...procurement,
    attempt_id: 'zero',
    usage_source: 'ZERO',
    attribution: 'ZERO_COST',
    billed_units: 0,
    released_units: 20,
    cost_micro_cny: 0,
    occurred_at: 99,
  }).lastInsertRowid
  assert.ok(zero > first)
  db.exec("DELETE FROM billing_ai_procurement WHERE attempt_id = 'zero'")
  const late = insert(db, 'billing_ai_procurement', {
    ...procurement,
    attempt_id: 'late',
    usage_source: 'PARTIAL_OFFICIAL',
    attribution: 'PLATFORM_FAULT',
    billed_units: 0,
    released_units: 20,
    occurred_at: 98,
  }).lastInsertRowid
  assert.ok(late > zero)
  assert.deepEqual(
    db
      .prepare('SELECT attempt_id FROM billing_ai_procurement WHERE seq > ? ORDER BY seq')
      .all(first)
      .map((row) => row.attempt_id),
    ['late'],
  )
  const page = db
    .prepare(
      'EXPLAIN QUERY PLAN SELECT seq FROM billing_ai_procurement ORDER BY occurred_at DESC, seq DESC LIMIT 20',
    )
    .all()
  assert.match(String(page[0].detail), /billing_ai_procurement_page/)
})

test('ZERO usage always bills zero and releases the full reservation', (t) => {
  const db = database(t)
  seed(db)
  for (const attribution of ['USER', 'HOLD_OVERRUN']) {
    const charged = { ...procurement, attempt_id: `charged-${attribution}`, attribution }
    assert.throws(
      () => insert(db, 'billing_ai_procurement', { ...charged, usage_source: 'ZERO' }),
      /CHECK/,
    )
    assert.throws(
      () =>
        insert(db, 'billing_ai_procurement', {
          ...charged,
          usage_source: 'ZERO',
          billed_units: 0,
          released_units: 19,
        }),
      /CHECK/,
    )
    insert(db, 'billing_ai_procurement', charged)
    assert.throws(
      () =>
        db
          .prepare("UPDATE billing_ai_procurement SET usage_source='ZERO' WHERE attempt_id=?")
          .run(charged.attempt_id),
      /CHECK/,
    )
    assert.throws(
      () =>
        db
          .prepare(
            "UPDATE billing_ai_procurement SET usage_source='ZERO', billed_units=0, released_units=19 WHERE attempt_id=?",
          )
          .run(charged.attempt_id),
      /CHECK/,
    )
    const zero = {
      ...charged,
      attempt_id: `zero-${attribution}`,
      usage_source: 'ZERO',
      billed_units: 0,
      released_units: 20,
    }
    insert(db, 'billing_ai_procurement', zero)
    db.prepare(
      "UPDATE billing_ai_procurement SET usage_source='ZERO', billed_units=0, released_units=reserved_units WHERE attempt_id=?",
    ).run(charged.attempt_id)
    for (const attempt of [charged.attempt_id, zero.attempt_id]) {
      const row = db
        .prepare(
          'SELECT usage_source,billed_units,released_units FROM billing_ai_procurement WHERE attempt_id=?',
        )
        .get(attempt)
      assert.deepEqual({ ...row }, { usage_source: 'ZERO', billed_units: 0, released_units: 20 })
    }
  }
})

test('statement, rollups, cursor, abuse and reconciliation enforce their keys and checks', (t) => {
  const db = database(t)
  seed(db)
  insert(db, 'billing_ai_procurement', procurement)
  insert(db, 'billing_credit_ledger', adjustment)
  const statement = {
    month: '2026-12',
    provider: 'deepseek',
    currency: 'CNY',
    actual_cost_minor: 1,
    updated_by: 'admin',
    updated_at: 1,
  }
  const monthly = {
    month: statement.month,
    provider: statement.provider,
    model: 'flash',
    updated_at: 1,
  }
  const diff = {
    ...subject,
    id: 'diff',
    attempt_id: 'attempt',
    reason: 'usage correction',
    month: statement.month,
    diff_units: 5,
    diff_bps: 5000,
    disposition: 'AUDIT_ONLY',
    created_at: 1,
  }
  for (const [table, row] of [
    ['billing_provider_statement', statement],
    ['billing_ai_monthly_rollup', monthly],
    ['billing_reconciliation_diff', diff],
  ] as const) {
    for (const month of ['2026-00', '2026-13', '26-12', '2026-1', 'abcd-12', '0000-01']) {
      assert.throws(() => insert(db, table, { ...row, month }), /CHECK/)
    }
    insert(db, table, row)
    assert.throws(() => insert(db, table, row), /UNIQUE/)
  }
  assert.throws(
    () => db.exec('UPDATE billing_provider_statement SET actual_cost_minor=-1'),
    /CHECK/,
  )
  assert.throws(() => db.exec('UPDATE billing_ai_monthly_rollup SET call_count=-1'), /CHECK/)
  insert(db, 'billing_period_cost_rollup', {
    credit_period_id: 'period',
    order_id: 'order',
    updated_at: 1,
  })
  assert.throws(
    () => db.exec("UPDATE billing_period_cost_rollup SET order_id='missing'"),
    /FOREIGN KEY/,
  )
  assert.throws(() => db.exec('UPDATE billing_period_cost_rollup SET cost_micro_cny=-1'), /CHECK/)
  insert(db, 'billing_rollup_cursor', { job_name: 'procurement', updated_at: 1 })
  assert.equal(db.prepare('SELECT last_seq FROM billing_rollup_cursor').get()?.last_seq, 0)
  assert.throws(() => db.exec('UPDATE billing_rollup_cursor SET last_seq=-1'), /CHECK/)
  const abuse = {
    id: 'abuse',
    owner_kind: 'USER',
    owner_id: 'owner',
    actor_user_id: 'owner',
    day_key: '2028-02-29',
    updated_at: 1,
  }
  insert(db, 'billing_abuse_state', abuse)
  assert.throws(() => insert(db, 'billing_abuse_state', { ...abuse, id: 'duplicate' }), /UNIQUE/)
  assert.throws(() => db.exec("UPDATE billing_abuse_state SET day_key='2026-02-29'"), /CHECK/)
  assert.throws(() => db.exec("UPDATE billing_abuse_state SET status='LIMITED'"), /CHECK/)
  db.exec(
    "UPDATE billing_abuse_state SET status='LIMITED', policy='FORCE_NON_STREAM_AND_CAP_INPUT'",
  )
  assert.throws(() => db.exec('UPDATE billing_abuse_state SET daily_risk_micro_cny=-1'), /CHECK/)
  assert.throws(
    () => insert(db, 'billing_reconciliation_diff', { ...diff, id: 'duplicate' }),
    /UNIQUE/,
  )
  assert.throws(() => db.exec('UPDATE billing_reconciliation_diff SET diff_units=0'), /CHECK/)
  assert.throws(
    () => db.exec("UPDATE billing_reconciliation_diff SET disposition='REFUNDED'"),
    /CHECK/,
  )
  assert.throws(
    () => db.exec("UPDATE billing_reconciliation_diff SET refund_ledger_id='refund'"),
    /CHECK/,
  )
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_reconciliation_diff SET disposition='REFUNDED', refund_ledger_id='missing'",
      ),
    /subject adjustment/,
  )
  assert.throws(
    () => db.exec("UPDATE billing_reconciliation_diff SET owner_id='other'"),
    /FOREIGN KEY/,
  )
  db.exec(
    "UPDATE billing_reconciliation_diff SET disposition='REFUNDED', refund_ledger_id='refund'",
  )
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('reconciliation refunds have unique ledger references, matching amounts and a cumulative ceiling', (t) => {
  const db = database(t)
  seed(db)
  insert(db, 'billing_ai_procurement', procurement)
  insert(db, 'billing_ai_procurement', { ...procurement, attempt_id: 'other-attempt' })
  for (const [id, amount] of [
    ['refund', 5],
    ['refund-second', 5],
    ['refund-six', 6],
    ['refund-one', 1],
  ] as const) {
    insert(db, 'billing_credit_ledger', {
      ...adjustment,
      id,
      delta_available: amount,
      delta_consumed: -amount,
    })
  }
  const refunded = {
    ...subject,
    id: 'first',
    attempt_id: 'attempt',
    reason: 'first correction',
    month: '2026-12',
    diff_units: 5,
    diff_bps: 5000,
    disposition: 'REFUNDED',
    refund_ledger_id: 'refund',
    created_at: 1,
  }
  insert(db, 'billing_reconciliation_diff', refunded)
  assert.throws(
    () =>
      insert(db, 'billing_reconciliation_diff', {
        ...refunded,
        id: 'duplicate',
        reason: 'different reason',
      }),
    /UNIQUE/,
  )
  assert.throws(
    () =>
      insert(db, 'billing_reconciliation_diff', {
        ...refunded,
        id: 'duplicate',
        attempt_id: 'other-attempt',
      }),
    /UNIQUE/,
  )
  assert.throws(
    () =>
      insert(db, 'billing_reconciliation_diff', {
        ...refunded,
        id: 'bad',
        reason: 'mismatch',
        diff_units: 4,
        refund_ledger_id: 'refund-six',
      }),
    /matching amount/,
  )
  assert.throws(
    () =>
      insert(db, 'billing_reconciliation_diff', {
        ...refunded,
        id: 'bad',
        reason: 'over cap',
        diff_units: 6,
        refund_ledger_id: 'refund-six',
      }),
    /exceeds billed units/,
  )

  insert(db, 'billing_reconciliation_diff', {
    ...refunded,
    id: 'second',
    reason: 'second correction',
    disposition: 'AUDIT_ONLY',
    refund_ledger_id: null,
  })
  db.exec(
    "UPDATE billing_reconciliation_diff SET disposition='REFUNDED', refund_ledger_id='refund-second' WHERE id='second'",
  )
  // Updating a fully refunded attempt must not count the updated row twice.
  db.exec("UPDATE billing_reconciliation_diff SET diff_units=5 WHERE id='first'")
  assert.throws(
    () => db.exec("UPDATE billing_reconciliation_diff SET diff_units=6 WHERE id='first'"),
    /matching amount/,
  )
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_reconciliation_diff SET diff_units=6, refund_ledger_id='refund-six' WHERE id='first'",
      ),
    /exceeds billed units/,
  )
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_reconciliation_diff SET refund_ledger_id='refund-second' WHERE id='first'",
      ),
    /UNIQUE/,
  )

  insert(db, 'billing_reconciliation_diff', {
    ...refunded,
    id: 'other',
    attempt_id: 'other-attempt',
    diff_units: 6,
    refund_ledger_id: 'refund-six',
  })
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_reconciliation_diff SET attempt_id='other-attempt', reason='moved correction' WHERE id='first'",
      ),
    /exceeds billed units/,
  )
  insert(db, 'billing_reconciliation_diff', {
    ...refunded,
    id: 'audit',
    reason: 'third correction',
    diff_units: 1,
    disposition: 'AUDIT_ONLY',
    refund_ledger_id: null,
  })
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_reconciliation_diff SET disposition='REFUNDED', refund_ledger_id='refund-one' WHERE id='audit'",
      ),
    /exceeds billed units/,
  )
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_ai_procurement SET billed_units=9, released_units=11 WHERE attempt_id='attempt'",
      ),
    /exceeds billed units/,
  )
  const replacement = { ...procurement, billed_units: 9, released_units: 11 }
  const columns = Object.keys(replacement)
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT OR REPLACE INTO billing_ai_procurement (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        )
        .run(...Object.values(replacement)),
    /exceeds billed units/,
  )
  assert.equal(
    db
      .prepare(
        "SELECT SUM(diff_units) AS sum FROM billing_reconciliation_diff WHERE attempt_id='attempt' AND disposition='REFUNDED'",
      )
      .get()?.sum,
    10,
  )
  assert.equal(
    db.prepare("SELECT disposition FROM billing_reconciliation_diff WHERE id='audit'").get()
      ?.disposition,
    'AUDIT_ONLY',
  )
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('effective refunds cannot be revoked, rebound, deleted or replaced', (t) => {
  const db = database(t)
  db.exec('PRAGMA recursive_triggers = OFF')
  seed(db)
  insert(db, 'billing_ai_procurement', procurement)
  insert(db, 'billing_ai_procurement', { ...procurement, attempt_id: 'other-attempt' })
  for (const [id, amount] of [
    ['refund', 10],
    ['refund-same', 10],
    ['refund-smaller', 5],
    ['refund-one', 1],
  ] as const) {
    insert(db, 'billing_credit_ledger', {
      ...adjustment,
      id,
      delta_available: amount,
      delta_consumed: -amount,
    })
  }
  const refunded = {
    ...subject,
    id: 'effective',
    attempt_id: 'attempt',
    reason: 'first correction',
    month: '2026-12',
    diff_units: 10,
    diff_bps: 10000,
    disposition: 'REFUNDED',
    refund_ledger_id: 'refund',
    created_at: 1,
  }
  insert(db, 'billing_reconciliation_diff', refunded)
  for (const change of [
    "disposition='AUDIT_ONLY', refund_ledger_id=NULL",
    'refund_ledger_id=NULL',
    "refund_ledger_id='refund-same'",
    "attempt_id='other-attempt'",
    "diff_units=5, refund_ledger_id='refund-smaller'",
    "id='changed'",
    "reason='changed'",
    "month='2026-11'",
    'diff_bps=5000',
    'created_at=2',
    'rowid=rowid+1000',
  ]) {
    assert.throws(
      () => db.exec(`UPDATE billing_reconciliation_diff SET ${change} WHERE id='effective'`),
      /immutable/,
    )
  }
  for (const change of [
    "owner_kind='TENANT'",
    "owner_id='other'",
    "product='OTHER'",
    'diff_units=5',
  ]) {
    assert.throws(
      () => db.exec(`UPDATE billing_reconciliation_diff SET ${change} WHERE id='effective'`),
      /subject adjustment with matching amount/,
    )
  }
  assert.throws(
    () => db.exec("DELETE FROM billing_reconciliation_diff WHERE id='effective'"),
    /immutable/,
  )

  // Check implicit deletes caused by REPLACE even with recursive triggers off.
  const audit = {
    ...refunded,
    id: 'audit',
    reason: 'audit correction',
    disposition: 'AUDIT_ONLY',
    refund_ledger_id: null,
  }
  insert(db, 'billing_reconciliation_diff', audit)
  const rowid = db
    .prepare("SELECT rowid FROM billing_reconciliation_diff WHERE id='effective'")
    .get()?.rowid
  assert.equal(typeof rowid, 'number')
  for (const replacement of [
    { ...audit, id: 'effective' },
    { ...audit, id: 'replacement', reason: refunded.reason },
    { ...audit, id: 'replacement', rowid: rowid as number },
    { ...refunded, id: 'replacement', attempt_id: 'other-attempt' },
  ]) {
    const columns = Object.keys(replacement)
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT OR REPLACE INTO billing_reconciliation_diff (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
          )
          .run(...Object.values(replacement)),
      /immutable/,
    )
  }
  for (const change of [
    "id='effective'",
    "reason='first correction'",
    `rowid=${rowid}`,
    "attempt_id='other-attempt', disposition='REFUNDED', refund_ledger_id='refund'",
  ]) {
    assert.throws(
      () => db.exec(`UPDATE OR REPLACE billing_reconciliation_diff SET ${change} WHERE id='audit'`),
      /immutable/,
    )
  }

  assert.deepEqual(
    { ...db.prepare("SELECT * FROM billing_reconciliation_diff WHERE id='effective'").get() },
    refunded,
  )
  assert.equal(
    db.prepare("SELECT delta_available FROM billing_credit_ledger WHERE id='refund'").get()
      ?.delta_available,
    10,
  )
  assert.equal(
    db
      .prepare(
        "SELECT SUM(diff_units) AS sum FROM billing_reconciliation_diff WHERE attempt_id='attempt' AND disposition='REFUNDED'",
      )
      .get()?.sum,
    10,
  )
  assert.throws(
    () =>
      insert(db, 'billing_reconciliation_diff', {
        ...refunded,
        id: 'excess',
        reason: 'third correction',
        diff_units: 1,
        refund_ledger_id: 'refund-one',
      }),
    /exceeds billed units/,
  )
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM billing_reconciliation_diff WHERE id='audit'").get() },
    audit,
  )
  db.exec("DELETE FROM billing_reconciliation_diff WHERE id='audit'")
  assert.equal(
    db.prepare("SELECT id FROM billing_reconciliation_diff WHERE id='audit'").get(),
    undefined,
  )
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('refunded procurement identity and settled units cannot be swapped, replaced or raised', (t) => {
  const db = database(t)
  db.exec('PRAGMA recursive_triggers = OFF')
  seed(db)
  insert(db, 'billing_ai_procurement', procurement)
  insert(db, 'billing_ai_procurement', {
    ...procurement,
    attempt_id: 'zero',
    usage_source: 'ZERO',
    attribution: 'ZERO_COST',
    billed_units: 0,
    released_units: 20,
    cost_micro_cny: 0,
    occurred_at: 99,
  })
  insert(db, 'billing_ai_procurement', {
    ...procurement,
    attempt_id: 'fresh',
    billed_units: 5,
    released_units: 15,
    occurred_at: 98,
  })
  insert(db, 'billing_credit_ledger', {
    ...adjustment,
    id: 'refund',
    delta_available: 10,
    delta_consumed: -10,
  })
  const refunded = {
    ...subject,
    id: 'diff',
    attempt_id: 'attempt',
    reason: 'first correction',
    month: '2026-12',
    diff_units: 10,
    diff_bps: 10000,
    disposition: 'REFUNDED',
    refund_ledger_id: 'refund',
    created_at: 1,
  }
  insert(db, 'billing_reconciliation_diff', refunded)
  const attemptRow = {
    ...db.prepare("SELECT * FROM billing_ai_procurement WHERE attempt_id='attempt'").get(),
  }
  const zeroRow = {
    ...db.prepare("SELECT * FROM billing_ai_procurement WHERE attempt_id='zero'").get(),
  }
  const refundedSeq = attemptRow.seq as number

  // UPDATE OR REPLACE cannot rewrite a zero-cost purchase onto the refunded attempt identity.
  assert.throws(
    () =>
      db.exec(
        "UPDATE OR REPLACE billing_ai_procurement SET attempt_id='attempt' WHERE attempt_id='zero'",
      ),
    /immutable/,
  )
  assert.throws(
    () =>
      db
        .prepare('UPDATE OR REPLACE billing_ai_procurement SET seq=? WHERE attempt_id=?')
        .run(refundedSeq, 'zero'),
    /immutable/,
  )
  // INSERT OR REPLACE cannot replace a refunded purchase even at the current refund ceiling.
  const replacement = {
    ...procurement,
    attempt_id: 'attempt',
    billed_units: 10,
    released_units: 10,
    occurred_at: 200,
    created_at: 201,
  }
  const columns = Object.keys(replacement)
  assert.throws(
    () =>
      db
        .prepare(
          `INSERT OR REPLACE INTO billing_ai_procurement (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        )
        .run(...Object.values(replacement)),
    /immutable/,
  )
  // Refunded purchases cannot be renamed or rebound either.
  assert.throws(
    () =>
      db.exec("UPDATE billing_ai_procurement SET attempt_id='renamed' WHERE attempt_id='attempt'"),
    /immutable/,
  )
  assert.throws(
    () => db.exec("UPDATE billing_ai_procurement SET owner_id='other' WHERE attempt_id='attempt'"),
    /immutable/,
  )

  // Raising billed_units cannot expand the original refund ceiling.
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_ai_procurement SET billed_units=20, released_units=0 WHERE attempt_id='attempt'",
      ),
    /immutable/,
  )
  assert.throws(
    () =>
      db.exec(
        "UPDATE billing_ai_procurement SET billed_units=6, released_units=14 WHERE attempt_id='fresh'",
      ),
    /billed_units/,
  )
  // Legitimate downward revisions remain available before any refund.
  db.exec(
    "UPDATE billing_ai_procurement SET billed_units=4, released_units=16 WHERE attempt_id='fresh'",
  )

  // The original refund ceiling still holds after the rejected tampering.
  insert(db, 'billing_credit_ledger', {
    ...adjustment,
    id: 'refund-extra',
    delta_available: 1,
    delta_consumed: -1,
  })
  assert.throws(
    () =>
      insert(db, 'billing_reconciliation_diff', {
        ...refunded,
        id: 'extra',
        reason: 'second correction',
        diff_units: 1,
        diff_bps: 1000,
        refund_ledger_id: 'refund-extra',
      }),
    /exceeds billed units/,
  )
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM billing_ai_procurement WHERE attempt_id='attempt'").get() },
    attemptRow,
  )
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM billing_ai_procurement WHERE attempt_id='zero'").get() },
    zeroRow,
  )
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM billing_reconciliation_diff WHERE id='diff'").get() },
    refunded,
  )
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('0009 preserves legacy attempts without guessing termination from usage or risk', (t) => {
  const db = database(t, '0006')
  seed(db)
  insert(db, 'billing_ai_procurement', {
    ...procurement,
    usage_source: 'PARTIAL_OFFICIAL',
    abort_risk_micro_cny: 100,
  })
  db.exec(readFileSync(new URL('0009_ai_termination_and_audit.sql', migrations), 'utf8'))
  assert.deepEqual(
    {
      ...db
        .prepare(
          'SELECT termination_reason, usage_source, attribution, abort_risk_micro_cny FROM billing_ai_procurement',
        )
        .get(),
    },
    {
      termination_reason: 'UNKNOWN',
      usage_source: 'PARTIAL_OFFICIAL',
      attribution: 'USER',
      abort_risk_micro_cny: 100,
    },
  )
  assert.throws(
    () => db.exec("UPDATE billing_ai_procurement SET termination_reason='ABORT'"),
    /CHECK/,
  )
  assert.throws(
    () => db.exec('UPDATE billing_ai_procurement SET termination_reason=NULL'),
    /NOT NULL/,
  )
})
