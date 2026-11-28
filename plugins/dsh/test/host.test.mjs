/**
 * Host-side unit tests: secret masking, caching, error redaction, derivation.
 *
 * These are the parts of the Host that can be wrong in a way that costs money or
 * leaks a secret, so they are tested without a plugin context.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  maskSecret, createCache, compactModel, compactEndpoint, deriveRemaining,
  summarizeKey, describeError, redact, resolveCredential, ROUTES,
} from '../lib/index.js'
import { OpenRouterError, CODES } from '../lib/core/openrouter-client.js'

test('maskSecret shows a recognisable stub and nothing more', () => {
  const secret = 'sk-or-v1-' + 'a'.repeat(64)
  const masked = maskSecret(secret)
  assert.equal(masked.includes('a'.repeat(20)), false, 'must not echo a run of the secret')
  assert.ok(masked.startsWith('sk-or-'), 'keeps a prefix so a human can tell which key it is')
  assert.ok(masked.endsWith(secret.slice(-4)), 'keeps the last four to disambiguate keys')
  assert.equal(maskSecret(null), null)
  assert.equal(maskSecret(''), null)
  assert.equal(maskSecret('short'), '•••••')
})

test('redact strips key-shaped strings from any message', () => {
  const secret = 'sk-or-v1-' + 'b'.repeat(64)
  assert.equal(redact(`failed for ${secret}`), 'failed for sk-or-v1-***')
  assert.equal(redact('no key here'), 'no key here')
})

test('describeError never carries a secret and classifies the cause', () => {
  const secret = 'sk-or-v1-' + 'c'.repeat(64)
  const error = new OpenRouterError(`upstream rejected ${secret}`, { code: CODES.UNAUTHORIZED, status: 401 })
  const described = describeError('account', error)
  assert.equal(described.description ?? described.message.includes(secret), false)
  assert.equal(described.code, CODES.UNAUTHORIZED)
  assert.equal(described.scope, 'account')
  // A plain Error is classified as unexpected rather than crashing the shaper.
  assert.equal(describeError('x', new Error('boom')).code, 'unexpected')
})

test('resolveCredential treats a missing service as "not configured"', async () => {
  // A monitoring plugin must not take the GUI down because credentials are absent.
  assert.equal(await resolveCredential({}, 'OPENROUTER_API_KEY'), null)
  assert.equal(await resolveCredential({ credentials: {} }, 'X'), null)
  assert.equal(await resolveCredential({ credentials: { resolve: () => null } }, 'X'), null)
  assert.equal(await resolveCredential({ credentials: { resolve: () => '  ' } }, 'X'), null)
  assert.equal(await resolveCredential({ credentials: { resolve: () => 'value' } }, 'X'), 'value')
  // A resolver that throws must not propagate.
  assert.equal(await resolveCredential({ credentials: { resolve: () => { throw new Error('x') } } }, 'X'), null)
})

test('createCache collapses concurrent misses into one load', async () => {
  let loads = 0
  const cache = createCache(async () => {
    loads += 1
    await new Promise(resolve => setTimeout(resolve, 5))
    return { value: loads }
  }, 1000)

  // Single-flight: three simultaneous opens must produce ONE upstream fetch.
  const [a, b, c] = await Promise.all([cache.get(), cache.get(), cache.get()])
  assert.equal(loads, 1)
  assert.equal(a.value, 1)
  assert.equal(b.value, 1)
  assert.equal(c.value, 1)

  // Fresh within TTL: still one load.
  await cache.get()
  assert.equal(loads, 1)

  // force bypasses freshness.
  await cache.get({ force: true })
  assert.equal(loads, 2)
})

test('createCache serves the last good value when a refresh fails', async () => {
  let mode = 'ok'
  const cache = createCache(async () => {
    if (mode === 'fail') throw new Error('upstream down')
    return { value: 'good' }
  }, 1)

  assert.deepEqual(await cache.get(), { value: 'good' })
  await new Promise(resolve => setTimeout(resolve, 5))
  mode = 'fail'
  // A rate limit must not blank the panel: the stale value is returned.
  assert.deepEqual(await cache.get(), { value: 'good' })
  assert.equal(cache.state().error, 'error')
})

test('createCache rethrows when it has never succeeded', async () => {
  const cache = createCache(async () => { throw new Error('first load failed') }, 1000)
  await assert.rejects(() => cache.get(), /first load failed/)
})

test('compactModel reports priced:false for a dynamic router', () => {
  const dynamic = compactModel({ id: 'openrouter/auto', pricing: { prompt: '-1', completion: '-1' } })
  assert.equal(dynamic.priced, false)
  assert.equal(dynamic.inputPerM, null)

  const free = compactModel({ id: 'x/y:free', pricing: { prompt: '0', completion: '0' } })
  assert.equal(free.priced, true)
  assert.equal(free.inputPerM, '0')
})

test('compactModel converts per-token prices to per-million for display', () => {
  const model = compactModel({
    id: 'deepseek/deepseek-chat',
    name: 'DeepSeek Chat',
    context_length: 65536,
    pricing: { prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000003' },
    supported_parameters: ['tools'],
    top_provider: { max_completion_tokens: 8192 },
  })
  assert.equal(model.inputPerM, '0.15')
  assert.equal(model.outputPerM, '0.6')
  assert.equal(model.cacheReadPerM, '0.003')
  assert.equal(model.contextLength, 65536)
  assert.equal(model.maxCompletion, 8192)
  assert.deepEqual(model.supportedParameters, ['tools'])
})

test('compactEndpoint reads the p50 out of the latency percentiles', () => {
  // The API sends latency_last_30m and throughput_last_30m as percentile objects,
  // and only for an authenticated caller. The median is the honest single figure.
  const card = compactEndpoint({
    provider_name: 'p',
    pricing: { prompt: '0.000001', completion: '0.000002' },
    latency_last_30m: { p50: 1027.5, p75: 1462, p90: 2166.9, p99: 3915.63 },
    throughput_last_30m: { p50: 117, p75: 78, p90: 54, p99: 29 },
  })
  assert.equal(card.latencyLast30m, 1027.5)
  assert.equal(card.throughputLast30m, 117)
})

test('a null percentile becomes null, never zero', () => {
  // An anonymous read returns null for every endpoint. Reporting that as 0 ms
  // would look like the fastest provider in the table.
  const card = compactEndpoint({
    provider_name: 'p',
    pricing: { prompt: '0.000001', completion: '0.000002' },
    latency_last_30m: null,
    throughput_last_30m: null,
  })
  assert.equal(card.latencyLast30m, null)
  assert.equal(card.throughputLast30m, null)
})

test('deriveRemaining subtracts usage from credits and stays null when unknown', () => {
  const derived = deriveRemaining({ total_credits: 50, total_usage: 16.3863 })
  assert.equal(derived.display, '$33.6137')
  assert.equal(derived.cents, '3361')
  // Half-known is unknown: never present a partial figure as the balance.
  assert.equal(deriveRemaining({ total_credits: 50 }), null)
  assert.equal(deriveRemaining({ total_usage: 1 }), null)
  assert.equal(deriveRemaining(undefined), null)
})

test('summarizeKey keeps the fields the panel shows and drops the rest', () => {
  const summary = summarizeKey({
    label: 'main',
    limit: 100, limit_remaining: 40, limit_reset: 'monthly',
    usage: 60, usage_daily: 1.5, usage_weekly: 9, usage_monthly: 60,
    is_free_tier: false,
    // A field shaped like a secret must not survive into the summary.
    key: 'sk-or-v1-' + 'd'.repeat(64),
  })
  assert.equal(summary.limit, '100')
  assert.equal(summary.usageMonthly, '60')
  assert.equal(summary.key, undefined, 'the key must never enter a summary object')
  assert.equal(summarizeKey(null), null)
})

test('routes are stable strings the client can hardcode', () => {
  for (const path of Object.values(ROUTES)) {
    assert.ok(path.startsWith('/api/ggwp-openrouter-manager/'), path)
  }
})
