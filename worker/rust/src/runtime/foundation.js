const dayMs = 86_400_000
const formatters = new Map()

function formatter(zone) {
  if (formatters.has(zone)) return formatters.get(zone)
  const format = new Intl.DateTimeFormat('en', {
    calendar: 'gregory',
    numberingSystem: 'latn',
    timeZone: zone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    fractionalSecondDigits: 3,
    hourCycle: 'h23',
  })
  if (formatters.size === 32) formatters.delete(formatters.keys().next().value)
  formatters.set(zone, format)
  return format
}

export function normalizeZone(zone) {
  // Intl also accepts numeric offsets in newer runtimes. Billing requires an IANA identifier.
  if (!/^[a-z][a-z0-9_+/-]*$/iu.test(zone)) throw new RangeError('Invalid time zone')
  return formatter(zone).resolvedOptions().timeZone
}

function partsAt(format, instant) {
  const fields = Object.fromEntries(
    format.formatToParts(instant).map(({ type, value }) => [type, value]),
  )
  return [
    Number(fields.year),
    Number(fields.month),
    Number(fields.day),
    Number(fields.hour),
    Number(fields.minute),
    Number(fields.second),
    Number(fields.fractionalSecond),
  ]
}

function wallTime(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  const time = new Date(0)
  time.setUTCFullYear(year, month - 1, day)
  time.setUTCHours(hour, minute, second, ms)
  return time.getTime()
}

function instantAt(format, wall) {
  const offsets = new Set(
    [-dayMs, 0, dayMs].map((delta) => {
      const instant = wall + delta
      return wallTime(...partsAt(format, instant)) - instant
    }),
  )
  const candidates = [...offsets].map((offset) => wall - offset).sort((a, b) => a - b)
  // First occurrence at a fold. In a gap, use the earlier offset to move forward by the gap.
  return (
    candidates.find((instant) => wallTime(...partsAt(format, instant)) === wall) ??
    candidates.at(-1)
  )
}

export function monthBoundary(anchorAt, zone, monthOffset) {
  if (monthOffset === 0) return anchorAt

  const format = formatter(zone)
  const [year, month, day, ...clock] = partsAt(format, anchorAt)
  const monthIndex = year * 12 + month - 1 + monthOffset
  const targetYear = Math.floor(monthIndex / 12)
  const targetMonth = (monthIndex % 12) + 1
  const monthEnd = new Date(wallTime(targetYear, targetMonth + 1, 0)).getUTCDate()
  return instantAt(format, wallTime(targetYear, targetMonth, Math.min(day, monthEnd), ...clock))
}

export function requestId() {
  return crypto.randomUUID()
}

export async function authFetch(env, path, authorization, body, requestId, etag) {
  const secret = env.MOLIS_INTERNAL_SECRET
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(secret))
    throw new Error('Auth transport unavailable')
  const local = env.MOLIS_ENVIRONMENT === 'dev' && env.AUTH_ORIGIN === 'http://127.0.0.1:8787'
  const binding =
    env.MOLIS_ENVIRONMENT === 'test' || env.MOLIS_ENVIRONMENT === 'prod' ? env.AUTH : undefined
  if (!local && typeof binding?.fetch !== 'function') throw new Error('Auth transport unavailable')

  // A membership assertion may include 200 pairs of bounded user and membership IDs.
  const maxResponseBytes = path === '/internal/v1/tenants/members/verify' ? 65_536 : 16_384
  const url = new URL(path, local ? 'http://127.0.0.1:8787' : 'https://auth.internal')
  const policy = path === '/internal/v1/role-policies/subscription-management'
  const signal = AbortSignal.timeout(policy ? 2_000 : 10_000)
  const request = new Request(url, {
    method: policy ? 'GET' : 'POST',
    headers: {
      Accept: 'application/json',
      ...(authorization ? { Authorization: authorization } : {}),
      ...(!policy && { 'Content-Type': 'application/json' }),
      ...(policy && etag && { 'If-None-Match': etag }),
      'X-Molis-Internal-Secret': secret,
      'X-Request-Id': requestId,
    },
    body: policy ? undefined : body,
    redirect: 'manual',
    signal,
  })
  let abort
  const deadline = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  const fetchReply = async () => {
    const response = await (local ? fetch(request) : binding.fetch(request))
    signal.throwIfAborted()
    if (policy && response.status === 304)
      return JSON.stringify({ status: 304, etag: response.headers.get('ETag'), result: null })
    const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase()
    if (contentType !== 'application/json' || (response.status >= 300 && response.status < 400))
      throw new Error('Invalid Auth response')
    const body = response.body?.pipeThrough(new TransformStream(), { signal })
    const reader = body?.getReader()
    if (!reader) throw new Error('Invalid Auth response')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let text = ''
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxResponseBytes) throw new Error('Invalid Auth response')
        text += decoder.decode(value, { stream: true })
      }
      // Rust validates the status and JSON envelope.
      return JSON.stringify({
        status: response.status,
        result: JSON.parse(text + decoder.decode()),
      })
    } finally {
      void reader.cancel().catch(() => {})
    }
  }
  return Promise.race([fetchReply(), deadline]).finally(() =>
    signal.removeEventListener('abort', abort),
  )
}
