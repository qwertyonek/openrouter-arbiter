/**
 * History tests: provider price moves and preset pipeline transitions.
 *
 * The price side is fully observable and these tests pin the three ways a naive
 * diff goes wrong: comparing raw floats, missing a vanishing provider, and
 * reporting noise from a sub-threshold wobble as a change.
 *
 * The preset side is deliberately limited by the API, and the tests assert the
 * LIMIT rather than pretending it does not exist.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PRICE_THRESHOLD, endpointKey, priceFingerprint, buildPriceSnapshot,
  diffPriceSnapshots, diffPreset,
} from '../lib/core/history.js'

const endpoint = (provider, tag, prices) => ({
  provider_name: provider,
  tag,
  pricing: prices,
})

test('endpointKey separates variants of the same provider', () => {
  // fp4 and fp8 are genuinely different offerings at different prices; collapsing
  // them by provider name would hide one repricing the other.
  assert.notEqual(
    endpointKey(endpoint('DeepInfra', 'deepinfra/fp4', {})),
    endpointKey(endpoint('DeepInfra', 'deepinfra/fp8', {})),
  )
  assert.equal(endpointKey({ provider_name: 'X' }), 'X::')
})

test('priceFingerprint keeps prices as the exact strings the API sent', () => {
  const shot = priceFingerprint(endpoint('P', 't', {
    prompt: '0.00000015', completion: '0.0000006',
    input_cache_read: '0.000000003', input_cache_write: null,
  }))
  // Strings, not numbers: a float round-trip on a per-token price loses digits and
  // there is nothing to gain from parsing it here.
  assert.equal(shot.prices.prompt, '0.00000015')
  assert.equal(shot.prices.completion, '0.0000006')
  assert.equal(shot.prices.input_cache_write, null)
})

test('the first snapshot reports no changes, only a baseline', () => {
  const after = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '0.00000015' })], 1000)
  const diff = diffPriceSnapshots({ before: null, after })
  assert.equal(diff.firstObservation, true)
  assert.equal(diff.totalChanges, 0)
  assert.deepEqual(diff.changes, [])
})

test('a price increase is reported with both values exact', () => {
  const before = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '0.00000015' })], 1000)
  const after = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '0.00000045' })], 2000)
  const diff = diffPriceSnapshots({ before, after })

  assert.equal(diff.changes.length, 1)
  const change = diff.changes[0]
  assert.equal(change.fields.length, 1)
  // A 3x increase. The report keeps the strings so a reader sees what the API said.
  assert.equal(change.fields[0].from, '0.00000015')
  assert.equal(change.fields[0].to, '0.00000045')
  assert.equal(change.fields[0].relative, 2)
})

test('a triple on cache reads alone is still reported', () => {
  // The failure that costs money silently: prompt and completion unchanged, cache
  // reads tripled. A workload that is 90% cache reads just got 2.7x more expensive.
  const before = buildPriceSnapshot('m', [endpoint('P', 't', {
    prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000003',
  })], 1000)
  const after = buildPriceSnapshot('m', [endpoint('P', 't', {
    prompt: '0.00000015', completion: '0.0000006', input_cache_read: '0.000000009',
  })], 2000)
  const diff = diffPriceSnapshots({ before, after })
  assert.equal(diff.changes.length, 1)
  assert.equal(diff.changes[0].fields[0].field, 'input_cache_read')
})

test('a sub-threshold wobble is not reported', () => {
  const before = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '0.000001' })], 1000)
  // 0.01% up: below the default 0.1% threshold, so it is noise.
  const after = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '0.0000010001' })], 2000)
  assert.equal(diffPriceSnapshots({ before, after }).changes.length, 0)
})

test('a provider disappearing is reported, because it removes a fallback', () => {
  const before = buildPriceSnapshot('m', [
    endpoint('A', 'a', { prompt: '0.0000001' }),
    endpoint('B', 'b', { prompt: '0.0000002' }),
  ], 1000)
  const after = buildPriceSnapshot('m', [endpoint('A', 'a', { prompt: '0.0000001' })], 2000)
  const diff = diffPriceSnapshots({ before, after })
  assert.equal(diff.removed.length, 1)
  assert.equal(diff.removed[0].provider, 'B')
})

test('a provider appearing is reported', () => {
  const before = buildPriceSnapshot('m', [endpoint('A', 'a', { prompt: '0.0000001' })], 1000)
  const after = buildPriceSnapshot('m', [
    endpoint('A', 'a', { prompt: '0.0000001' }),
    endpoint('C', 'c', { prompt: '0.00000005' }),
  ], 2000)
  const diff = diffPriceSnapshots({ before, after })
  assert.equal(diff.added.length, 1)
  assert.equal(diff.added[0].provider, 'C')
})

test('an unparseable price is always reported, whatever the threshold', () => {
  // "-1" appearing means a dynamic router, and 0 -> -1 must never read as "freed".
  const before = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '0.00000015' })], 1000)
  const after = buildPriceSnapshot('m', [endpoint('P', 't', { prompt: '-1' })], 2000)
  const diff = diffPriceSnapshots({ before, after, threshold: 100 })
  assert.equal(diff.changes.length, 1, 'a sentinel must not be filtered out by the threshold')
})

test('comparing snapshots of different models is refused', () => {
  const before = buildPriceSnapshot('model-a', [endpoint('P', 't', { prompt: '1' })], 1000)
  const after = buildPriceSnapshot('model-b', [endpoint('P', 't', { prompt: '2' })], 2000)
  const diff = diffPriceSnapshots({ before, after })
  assert.match(diff.error, /different models/)
  assert.equal(diff.changes.length, 0)
})

test('the default threshold is small enough to catch a real repricing', () => {
  assert.ok(DEFAULT_PRICE_THRESHOLD > 0)
  assert.ok(DEFAULT_PRICE_THRESHOLD <= 0.01, 'a 1% price move must not be filtered out')
})

test('a preset transition is detected from the designated version', () => {
  const before = { slug: 'p', version: 'v1', status: 'active', updatedAt: '2026-11-20T00:00:00Z' }
  const after = { slug: 'p', version: 'v2', status: 'active', updatedAt: '2026-11-28T00:00:00Z' }
  const diff = diffPreset({ before, after })
  assert.equal(diff.changed, true)
  assert.match(diff.summary, /designated version changed/)
  assert.equal(diff.from.version, 'v1')
  assert.equal(diff.to.version, 'v2')
})

test('a preset transition points at the version configs instead of claiming ignorance', () => {
  // The API gives no config and /presets/{id} is 404. A panel that reported "the
  // pipeline changed" without this caveat would imply it knew what changed.
  const diff = diffPreset({
    before: { slug: 'p', version: 'v1', status: 'active' },
    after: { slug: 'p', version: 'v2', status: 'active' },
  })
  assert.equal(diff.contentKnown, false)
  assert.match(diff.note, /compare version configs/i)
})

test('an unchanged preset reports no change', () => {
  const same = { slug: 'p', version: 'v1', status: 'active' }
  assert.equal(diffPreset({ before: same, after: { ...same } }).changed, false)
})

test('a status change alone counts as a transition', () => {
  const diff = diffPreset({
    before: { slug: 'p', version: 'v1', status: 'active' },
    after: { slug: 'p', version: 'v1', status: 'archived' },
  })
  assert.equal(diff.changed, true)
  assert.match(diff.summary, /status/)
})

test('the first preset observation is a baseline, not a change', () => {
  const diff = diffPreset({ before: null, after: { slug: 'p', version: 'v1', status: 'active' } })
  assert.equal(diff.changed, false)
  assert.equal(diff.firstObservation, true)
})

test('an absent observation does not throw', () => {
  assert.equal(diffPreset({ before: null, after: null }).changed, false)
})
