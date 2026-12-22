import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { compatibilityDate } from './environment.mjs'

const rustDirectory = new URL('../rust/', import.meta.url)
const rustPath = (relative) => fileURLToPath(new URL(relative, rustDirectory))

export function startRawRuntime({
  database = true,
  meter = false,
  bindings = {},
  auth,
  triggerHandlers = false,
  handleStructuredLogs,
} = {}) {
  return new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'billing',
          modulesRoot: rustPath('.'),
          modules: [
            ...(meter
              ? [
                  {
                    type: 'ESModule',
                    path: rustPath('meter.js'),
                    contents: readFileSync(
                      new URL('../tests/d1-meter.js', import.meta.url),
                      'utf8',
                    ),
                  },
                ]
              : []),
            { type: 'ESModule', path: rustPath('src/runtime/entrypoint.js') },
            { type: 'ESModule', path: rustPath('build/index.js') },
            { type: 'CompiledWasm', path: rustPath('build/index_bg.wasm') },
          ],
          compatibilityDate,
          bindings: { ENVIRONMENT_ID: 'billing-isolated-test', ...bindings },
          d1Databases: database ? { DB: 'billing-isolated-test' } : {},
          serviceBindings: auth ? { AUTH: auth } : {},
        },
        {
          name: 'caller',
          compatibilityDate,
          modules: true,
          script: 'export default { fetch(request, env) { return env.BILLING.fetch(request) } }',
          serviceBindings: { BILLING: { name: 'billing', entrypoint: 'BillingInternal' } },
        },
      ],
      d1Persist: false,
      unsafeTriggerHandlers: triggerHandlers,
      handleStructuredLogs,
    }),
  )
}

// Only the pre-existing numeric fixtures use this client. Contract tests use
// startRawRuntime and observe the exact request and response bodies.
const fixtureFields = new Set([
  'amount',
  'monthlyCredits',
  'amountMinor',
  'monthlyPriceMinor',
  'yearlyPriceMinor',
  'available',
  'reserved',
  'granted',
  'consumed',
  'expired',
  'settled',
  'released',
  'deltaGranted',
  'deltaAvailable',
  'deltaReserved',
  'deltaConsumed',
  'deltaExpired',
  'storageLimitBytes',
  'seatLimit',
  'historyRetentionDays',
])

export function fixtureRequest(path, init, secret) {
  if (typeof init?.body !== 'string') return init
  const webhook = path === '/api/v1/webhooks/mock'
  const credit = path.startsWith('/internal/v1/credits/')
  if (!webhook && !credit && path !== '/fixture/credits/pay') return init
  let input
  try {
    input = JSON.parse(init.body)
  } catch {
    return init
  }
  // Credit size tests append whitespace to otherwise canonical fixture JSON.
  const json = credit ? init.body.trimEnd() : init.body
  if (JSON.stringify(input) !== json) return init
  const padding = init.body.slice(json.length)
  const converted = JSON.stringify(input, (key, value) =>
    fixtureFields.has(key) && Number.isSafeInteger(value) ? String(value) : value,
  )
  const body = converted + padding
  if (!webhook || body === init.body) return { ...init, body }
  const headers = new Headers(init.headers)
  const signature = 'X-Molis-Payment-Signature'
  const sign = (bytes) => createHmac('sha256', secret).update(bytes).digest('hex')
  // Translate only a valid fixture signature. Invalid notices reach the Worker unchanged.
  if (!secret || headers.get(signature) !== sign(init.body)) return init
  headers.set(signature, sign(body))
  return { ...init, headers, body }
}

function fixtureFetch(fetch, secret) {
  return async (url, init) => {
    // Miniflare also calls dispatchFetch with its own Request and a live body stream.
    if (typeof url !== 'string' && !(url instanceof URL)) return fetch(url, init)
    const path = new URL(url).pathname
    const response = await fetch(url, fixtureRequest(path, init, secret))
    if (!path.startsWith('/api/v1/') && !path.startsWith('/internal/v1/credits/')) return response
    response.json = async () =>
      JSON.parse(await response.text(), (key, value) => {
        if (!fixtureFields.has(key) || value === null) return value
        if (typeof value !== 'string') throw new TypeError('Expected decimal string for ' + key)
        const numeric = Number(value)
        if (!Number.isSafeInteger(numeric) || String(numeric) !== value)
          throw new RangeError('Numeric fixture cannot represent ' + key)
        return numeric
      })
    return response
  }
}

export function startLocalRuntime(options = {}) {
  const runtime = startRawRuntime(options)
  const getWorker = runtime.getWorker.bind(runtime)
  runtime.getWorker = async (...args) => {
    const worker = await getWorker(...args)
    if (args[0] !== 'caller') return worker
    return { fetch: fixtureFetch((url, init) => worker.fetch(url, init)) }
  }
  runtime.dispatchFetch = fixtureFetch(
    runtime.dispatchFetch.bind(runtime),
    options.bindings?.MOLIS_MOCK_WEBHOOK_SECRET,
  )
  return runtime
}
