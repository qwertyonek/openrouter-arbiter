/**
 * Client contract tests against a stubbed fetch.
 *
 * These assert the behaviours that protect a live account: no key in any
 * observable place, no unbounded retry, cancellation on unload, and honest error
 * classification. They do not touch the network.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createOpenRouterClient, OpenRouterError, CODES, parseRetryAfter,
  classifyStatus, encodePath,
} from '../lib/core/openrouter-client.js'

/** Build a fetch stub that records calls and replies from a queue. */
function stubFetch(replies) {
  const calls = []
  const queue = [...replies]
  const impl = async (url, init) => {
    calls.push({ url, init: { ...init, headers: { ...init.headers } } })
    const next = queue.shift()
    if (!next) throw new Error('stub ran out of replies')
    if (next.reject) throw next.reject
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (name) => next.headers?.[name.toLowerCase()] ?? null },
      text: async () => next.body ?? '',
    }
  }
  return { impl, calls }
}

test('public catalogue needs no key and sends no Authorization', async () => {
  const { impl, calls } = stubFetch([{ status: 200, body: JSON.stringify({ data: [{ id: 'a/b' }] }) }])
  const client = createOpenRouterClient({ fetchImpl: impl })
  const models = await client.models()
  assert.equal(models.length, 1)
  assert.equal(calls[0].init.headers.authorization, undefined)
})

test('an authenticated endpoint without a key fails as no-key, not unauthorized', async () => {
  const client = createOpenRouterClient({ fetchImpl: async () => { throw new Error('must not be called') } })
  await assert.rejects(
    () => client.credits({ key: null }),
    (error) => error instanceof OpenRouterError && error.code === CODES.NO_KEY,
  )
})

test('the key travels only in the header and never into an error', async () => {
  const secret = 'sk-or-v1-UNIQUE-MARKER'
  const { impl } = stubFetch([{ status: 401, body: JSON.stringify({ error: { message: 'nope' } }) }])
  const client = createOpenRouterClient({ fetchImpl: impl })
  await assert.rejects(
    () => client.credits({ key: secret }),
    (error) => {
      // The whole point: a UI may render this message and a log may store it.
      assert.equal(String(error.message).includes(secret), false)
      assert.equal(String(error.stack).includes(secret), false)
      assert.equal(error.code, CODES.UNAUTHORIZED)
      return true
    },
  )
})

test('a 429 with a short Retry-After is retried exactly once', async () => {
  const { impl, calls } = stubFetch([
    { status: 429, headers: { 'retry-after': '0' }, body: '' },
    { status: 200, body: JSON.stringify({ data: { total_credits: 5 } }) },
  ])
  const client = createOpenRouterClient({ fetchImpl: impl })
  const credits = await client.credits({ key: 'k' })
  assert.equal(credits.data.total_credits, 5)
  assert.equal(calls.length, 2, 'expected one retry')
})

test('a 429 asking for a long wait is NOT retried', async () => {
  // Retrying into a long rate limit is how a watcher gets itself throttled out.
  const { impl, calls } = stubFetch([
    { status: 429, headers: { 'retry-after': '60' }, body: '' },
  ])
  const client = createOpenRouterClient({ fetchImpl: impl })
  await assert.rejects(
    () => client.credits({ key: 'k' }),
    (error) => error.code === CODES.RATE_LIMITED && error.retryAfterMs === 60_000,
  )
  assert.equal(calls.length, 1)
})

test('a timeout becomes TIMEOUT, an unload abort becomes ABORTED', async () => {
  const hang = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    })
  })
  const slow = createOpenRouterClient({ fetchImpl: hang, timeoutMs: 20 })
  await assert.rejects(() => slow.credits({ key: 'k' }), (e) => e.code === CODES.TIMEOUT)

  const controller = new AbortController()
  const abortable = createOpenRouterClient({ fetchImpl: hang, timeoutMs: 10_000 })
  const pending = abortable.credits({ key: 'k', signal: controller.signal })
  setTimeout(() => controller.abort(), 10)
  await assert.rejects(() => pending, (e) => e.code === CODES.ABORTED)
})

test('a non-JSON body is reported as bad-response instead of throwing SyntaxError', async () => {
  const { impl } = stubFetch([{ status: 200, body: '<html>maintenance</html>' }])
  const client = createOpenRouterClient({ fetchImpl: impl })
  await assert.rejects(() => client.models(), (e) => e.code === CODES.BAD_RESPONSE)
})

test('a 204 or an empty body is handled without a parse failure', async () => {
  // Two different contracts, deliberately:
  //   - the catalogue wrappers normalise to an array, so a caller can always
  //     iterate and never guards for null;
  //   - an empty or 204 body from a bare request is null, not a SyntaxError.
  const { impl } = stubFetch([
    { status: 204, body: '' },
    { status: 200, body: '' },
  ])
  const client = createOpenRouterClient({ fetchImpl: impl })
  assert.deepEqual(await client.models(), [], 'catalogue wrapper yields an array')
  assert.deepEqual(await client.modelEndpoints('a/b'), [], 'endpoints wrapper yields an array')
})

test('the public endpoints route really is keyless', async () => {
  // Regression guard: this path needs two segments ("author/slug"), and a
  // one-segment matcher made a public call demand a key.
  const { impl, calls } = stubFetch([{ status: 200, body: JSON.stringify({ data: { endpoints: [] } }) }])
  const client = createOpenRouterClient({ fetchImpl: impl })
  await client.modelEndpoints('deepseek/deepseek-chat')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.headers.authorization, undefined)
})

test('parseRetryAfter understands seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('30'), 30_000)
  assert.equal(parseRetryAfter('0'), 0)
  assert.equal(parseRetryAfter(null), undefined)
  assert.equal(parseRetryAfter('not-a-date'), undefined)
  const future = new Date(Date.now() + 5_000).toUTCString()
  const ms = parseRetryAfter(future)
  assert.ok(ms > 3_000 && ms <= 5_000, 'date form should be relative, not epoch milliseconds')
})

test('classifyStatus maps the statuses the API actually returns', () => {
  assert.equal(classifyStatus(401), CODES.UNAUTHORIZED)
  assert.equal(classifyStatus(402), CODES.PAYMENT_REQUIRED)
  assert.equal(classifyStatus(403), CODES.FORBIDDEN)
  assert.equal(classifyStatus(404), CODES.NOT_FOUND)
  assert.equal(classifyStatus(429), CODES.RATE_LIMITED)
  assert.equal(classifyStatus(500), CODES.UPSTREAM)
  assert.equal(classifyStatus(502), CODES.UPSTREAM)
  assert.equal(classifyStatus(503), CODES.UPSTREAM)
})

test('encodePath keeps both halves of a model id and escapes the rest', () => {
  assert.equal(encodePath('deepseek/deepseek-chat'), 'deepseek/deepseek-chat')
  assert.equal(encodePath('meta-llama/llama 3'), 'meta-llama/llama%203')
  // A slash inside a slug must not create a third path segment.
  assert.equal(encodePath('a/b%2Fc'), 'a/b%252Fc')
})

test('modelEndpoints reads the endpoints array and tolerates its absence', async () => {
  const { impl } = stubFetch([
    { status: 200, body: JSON.stringify({ data: { endpoints: [{ provider_name: 'X' }] } }) },
    { status: 200, body: JSON.stringify({ data: {} }) },
  ])
  const client = createOpenRouterClient({ fetchImpl: impl })
  assert.equal((await client.modelEndpoints('a/b')).length, 1)
  assert.deepEqual(await client.modelEndpoints('a/b'), [])
})
