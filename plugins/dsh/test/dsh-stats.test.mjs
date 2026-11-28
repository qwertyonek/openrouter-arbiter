/**
 * DSH token statistics tests.
 *
 * The whole point of this module is that the Harness's own token counts are
 * DISJOINT (uncached input, cache reads, cache writes, output). Getting that wrong
 * produces a plausible number that is wrong by the size of the cache - which on a
 * real workload is most of it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  USAGE_FIELDS, readUsage, billedInput, totalTokens, accumulateUsage,
  cacheHitShare, providerUsefulness, modelUsefulness, groupUsage,
} from '../lib/core/dsh-stats.js'

test('readUsage keeps the disjoint fields and rejects nonsense', () => {
  const usage = readUsage({
    inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 500,
    outputTokens: 300, reasoningTokens: 100,
  })
  assert.equal(usage.inputTokens, 1000)
  assert.equal(usage.cacheReadTokens, 9000)
  assert.equal(usage.outputTokens, 300)

  // Absent stays null, never 0: "no cache reads reported" differs from "zero".
  const partial = readUsage({ inputTokens: 10 })
  assert.equal(partial.cacheReadTokens, null)
  assert.equal(partial.outputTokens, null)

  assert.equal(readUsage(null), null)
  assert.equal(readUsage({}), null, 'an empty usage carries nothing')
  assert.equal(readUsage({ inputTokens: -5 }), null, 'a negative count is not a count')
})

test('billedInput sums the three DISJOINT input categories', () => {
  // This is the contract from llm/src/types.ts: inputTokens is UNCACHED input
  // only, and cache reads/writes are reported separately. Billed input is the sum.
  const usage = readUsage({ inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 500, outputTokens: 300 })
  assert.equal(billedInput(usage), 10500)
  // Not totalTokens, and not a subtraction.
})

test('billedInput tolerates a missing cache field without dropping the rest', () => {
  const usage = readUsage({ inputTokens: 1000, outputTokens: 100 })
  assert.equal(billedInput(usage), 1000, 'unknown cache must not erase the known input')
  assert.equal(billedInput(null), null)
})

test('totalTokens is prompt plus completion, and reasoning is NOT added', () => {
  // Reasoning tokens sit inside output on every provider that reports them, so
  // adding them would double-count the reasoning share.
  const usage = readUsage({
    inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0,
    outputTokens: 50, reasoningTokens: 30,
  })
  assert.equal(totalTokens(usage), 150)
  assert.equal(totalTokens(null), null)
})

test('accumulateUsage reports both totals and how many records lacked a field', () => {
  const records = [
    { usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 } },
    { usage: { inputTokens: 2000, outputTokens: 300 } },
  ]
  const totals = accumulateUsage(records)
  assert.equal(totals.calls, 2)
  assert.equal(totals.inputTokens, 3000)
  assert.equal(totals.cacheReadTokens, 9000)
  assert.equal(totals.outputTokens, 800)
  assert.equal(totals.total, 12800)
  // The second record had no cache read. Reporting 1 here lets the UI say
  // "unknown for 1 of 2 calls" instead of implying the cache was cold.
  assert.equal(totals.missing.cacheReadTokens, 1)
})

test('accumulateUsage skips records with no usage at all', () => {
  const totals = accumulateUsage([{ usage: null }, { usage: { inputTokens: 5 } }, {}])
  assert.equal(totals.calls, 1)
  assert.equal(totals.inputTokens, 5)
})

test('cacheHitShare is the number that explains a cheap workload', () => {
  // 9000 cache reads against 1000 uncached input is 90% - the reason a workload can
  // cost a fraction of its list price.
  const totals = accumulateUsage([{ usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 } }])
  assert.equal(cacheHitShare(totals), 0.9)
})

test('cacheHitShare is null, not zero, when nothing is known', () => {
  // Zero would read as "caching is useless", which is a different statement from
  // "we have no data".
  assert.equal(cacheHitShare({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null)
  assert.equal(cacheHitShare(null), null)
})

test('providerUsefulness ranks by tokens and never mentions price', () => {
  const rows = [
    { provider: 'A', totals: { calls: 1, total: 10000, billedInput: 9000, outputTokens: 1000, inputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0 } },
    { provider: 'B', totals: { calls: 1, total: 5000, billedInput: 4500, outputTokens: 500, inputTokens: 4500, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  ]
  const ranked = providerUsefulness(rows)
  assert.equal(ranked[0].provider, 'A', 'more total tokens first')
  // A has an 8000/9000 cache hit; B has none. A is more cache-efficient even though
  // it moved more tokens.
  assert.ok(ranked[0].cacheHitShare > 0.8)
  assert.equal(ranked[1].cacheHitShare, 0)
  // Price must not appear: it belongs to the optimizer, not to provider quality.
  assert.equal('cost' in ranked[0], false)
  assert.equal('price' in ranked[0], false)
})

test('groupUsage buckets by any key and keeps unknown separate', () => {
  const records = [
    { provider: 'A', usage: { inputTokens: 10 } },
    { provider: 'A', usage: { inputTokens: 20 } },
    { provider: null, usage: { inputTokens: 5 } },
  ]
  const groups = groupUsage(records, record => record.provider)
  assert.equal(groups.get('A').inputTokens, 30)
  assert.equal(groups.get('(unknown)').inputTokens, 5)
})

test('the field list matches the Harness contract exactly', () => {
  // Named after llm/src/types.ts TokenUsage. If DSH renames one, this fails rather
  // than silently reporting zero.
  assert.deepEqual([...USAGE_FIELDS], [
    'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens',
  ])
})

test('modelUsefulness reports tokens per call, not just totals', () => {
  // The distinction that matters: a model used once for a huge job has a big total
  // and a normal per-call cost, while a model used 27 times has a big total that IS
  // its per-call cost. Only the second number compares models.
  const rows = [
    { model: 'used-once', totals: { calls: 1, total: 40_000_000, billedInput: 39_000_000, outputTokens: 1_000_000, inputTokens: 39_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    { model: 'used-many', totals: { calls: 27, total: 11_779_295_108, billedInput: 11_700_000_000, outputTokens: 79_295_108, inputTokens: 5_900_000_000, cacheReadTokens: 5_800_000_000, cacheWriteTokens: 0 } },
  ]
  const ranked = modelUsefulness(rows)
  assert.equal(ranked[0].model, 'used-many', 'more total tokens first')
  assert.ok(ranked[0].tokensPerCall > 400_000_000, 'per-call figure is derived, not the total')
  assert.equal(ranked[1].tokensPerCall, 40_000_000, 'a single call means per-call equals total')
})

test('modelUsefulness carries the cache and output shares that explain cost', () => {
  const rows = [
    { model: 'cache-heavy', totals: { calls: 2, total: 1000, billedInput: 900, outputTokens: 100, inputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0 } },
  ]
  const [row] = modelUsefulness(rows)
  // 800 of 900 input tokens came from cache: the reason this model can be cheap.
  assert.ok(row.cacheHitShare > 0.88)
  assert.equal(row.outputShare, 0.1)
})

test('modelUsefulness never divides by zero calls', () => {
  const [row] = modelUsefulness([{ model: 'x', totals: { calls: 0, total: 0 } }])
  assert.equal(row.tokensPerCall, null, 'no calls means no per-call figure')
  assert.equal(row.outputShare, null)
})
