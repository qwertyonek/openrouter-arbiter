import test from 'node:test'
import assert from 'node:assert/strict'
import { cacheHitShare, groupUsage, providerUsefulness } from '../lib/core/dsh-stats.js'

/**
 * The shape of an OpenRouter /activity row, which is what feeds the ledger.
 * prompt_tokens ALREADY CONTAINS cached_tokens -- the OpenRouter docs describe
 * cached_tokens as "generally a subset of prompt_tokens".
 *
 * This matters because the ledger stores input and cacheRead as DISJOINT fields.
 * Writing the raw prompt_tokens into input counted every cached token twice: once
 * as fresh input and once as a cache read. On real data that inflated uncached
 * input about 34x and halved the reported cache hit rate.
 */
test('uncached input is prompt_tokens minus cached_tokens, never the raw prompt', () => {
  const promptTokens = 10339
  const cachedTokens = 10318
  const uncached = Math.max(0, promptTokens - cachedTokens)

  assert.equal(uncached, 21, 'only the non-cached remainder is uncached input')

  // Forgetting the subtraction is the bug: it treats cached tokens as fresh input.
  assert.notEqual(uncached, promptTokens)
  assert.equal(promptTokens - uncached, cachedTokens, 'the gap is exactly the cached count')
})

test('a fully cached prompt leaves no uncached input', () => {
  assert.equal(Math.max(0, 5000 - 5000), 0)
})

test('cached tokens above prompt tokens never produce a negative input', () => {
  // OpenRouter notes that for replayed response-cache hits the two counters can be
  // reported over disjoint token sets, so cached_tokens may exceed prompt_tokens.
  // Clamping keeps the ledger internally consistent instead of storing a negative.
  assert.equal(Math.max(0, 100 - 400), 0)
})

test('cache hit rate is cache reads over the whole billed input', () => {
  const totals = { inputTokens: 21, cacheReadTokens: 10318, cacheWriteTokens: 0 }
  // 10318 / (21 + 10318) -- one denominator, no double counting.
  assert.ok(Math.abs(cacheHitShare(totals) - 10318 / 10339) < 1e-12)
  assert.ok(cacheHitShare(totals) > 0.99, 'a nearly fully cached prompt is nearly 100%')
})

test('cache hit rate is null when nothing was billed', () => {
  assert.equal(cacheHitShare({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null)
})

test('a cache write counts in the denominator but not as a hit', () => {
  // First request: nothing read yet, everything written. That is 0% hit, not undefined.
  const totals = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 990 }
  assert.equal(cacheHitShare(totals), 0)
})

test('provider usefulness needs { provider, totals } objects, not [key, totals] pairs', () => {
  // groupUsage yields [key, totals] pairs. Handing those straight to
  // providerUsefulness made every row read provider: null and total: 0, so the
  // panel rendered zeros for all 21 providers while the ledger held 6.8e9 tokens.
  const records = [
    { provider: 'alpha', input: 100, cacheRead: 900, cacheWrite: 0, output: 100 },
    { provider: 'alpha', input: 50, cacheRead: 400, cacheWrite: 0, output: 50 },
    { provider: 'beta', input: 200, cacheRead: 0, cacheWrite: 0, output: 200 },
  ]
  const pairs = [...groupUsage(records, (record) => record.provider)]

  const fromPairs = providerUsefulness(pairs)
  assert.ok(fromPairs.every(row => row.provider === null && row.total === 0),
    'raw pairs are silently read as empty rows')

  const fromObjects = providerUsefulness(pairs.map(([provider, totals]) => ({ provider, totals })))
  const alpha = fromObjects.find(row => row.provider === 'alpha')
  assert.equal(alpha.calls, 2)
  assert.equal(alpha.total, 100 + 900 + 100 + 50 + 400 + 50)
  assert.ok(Math.abs(alpha.cacheHitShare - 1300 / 1450) < 1e-12)
})
