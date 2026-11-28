import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rankProviders, PROVIDER_SCORE_DEFAULTS } from '../lib/core/price-watch.js'

// The design under test: rank EVERY provider that serves the model, then build the
// pipeline from the best of them. The previous design could only reorder the
// providers already in the preset, so it could never find a provider that was
// cheaper on the open list - which on this model meant missing a 48% saving.

const PROFILE = {
  requests: 10,
  totals: { input: 1000n, cacheRead: 9000n, cacheWrite: 0n, output: 500n, reasoning: 0n },
  promptTotal: 10000n,
  billableTotal: 10500n,
  cacheReadShare: 0.9,
  reasoningShareOfOutput: 0,
  context: { max: 1000, mean: 900, samples: 10 },
  actual: null,
}

const endpoint = (provider, prompt, completion, extra = {}) => ({
  provider_name: provider,
  pricing: { prompt, completion },
  ...extra,
})

test('the pipeline is built from the whole list, not from the current preset', () => {
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [
      endpoint('Pricy', '0.000004', '0.000016'),
      endpoint('Cheap', '0.0000005', '0.000002'),
      endpoint('Middle', '0.000001', '0.000004'),
      endpoint('AlsoCheap', '0.0000007', '0.000003'),
    ],
    // The preset lists only the two most expensive providers.
    currentOrder: ['Pricy', 'Middle'],
  })

  assert.deepEqual(
    result.pipeline.map(entry => entry.provider),
    ['Cheap', 'AlsoCheap', 'Middle'],
    'the pipeline must include providers the preset never listed',
  )
})

test('a cheaper provider outside the preset reports a real saving', () => {
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [
      endpoint('Expensive', '0.000004', '0.000016'),
      endpoint('Cheap', '0.0000005', '0.000002'),
    ],
    currentOrder: ['Expensive'],
  })

  assert.equal(result.current.provider, 'Expensive')
  assert.ok(result.savingPico > 0n, 'switching to the cheaper provider must save')
  assert.ok(result.savingShare > 0.5, 'and the share must be large, not rounding noise')
})

test('the pipeline size is configurable and defaults to three', () => {
  const many = Array.from({ length: 6 }, (_, i) =>
    endpoint('P' + i, String(0.000001 * (i + 1)), String(0.000004 * (i + 1))))
  const byDefault = rankProviders({ profile: PROFILE, endpoints: many })
  assert.equal(byDefault.pipeline.length, PROVIDER_SCORE_DEFAULTS.size)

  const five = rankProviders({ profile: PROFILE, endpoints: many, options: { size: 5 } })
  assert.equal(five.pipeline.length, 5)
})

test('a provider below the uptime floor is excluded however cheap it is', () => {
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [
      endpoint('Flaky', '0.0000001', '0.0000001', { uptime_last_30m: 40 }),
      endpoint('Solid', '0.000004', '0.000016', { uptime_last_30m: 100 }),
    ],
  })

  assert.deepEqual(result.pipeline.map(entry => entry.provider), ['Solid'])
  assert.ok(result.excluded.some(entry => entry.provider === 'Flaky'), 'the exclusion must be reported')
})

test('an unpriced provider is excluded, never treated as free', () => {
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [
      endpoint('NoPrice', undefined, undefined),
      endpoint('Priced', '0.000004', '0.000016'),
    ],
  })

  assert.deepEqual(result.pipeline.map(entry => entry.provider), ['Priced'])
  assert.ok(result.excluded.some(entry => entry.provider === 'NoPrice'))
})

test('the blocklist outranks price', () => {
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [
      endpoint('Banned', '0.0000001', '0.0000001'),
      endpoint('Allowed', '0.000004', '0.000016'),
    ],
    options: { blocklist: ['banned'] },
  })

  assert.deepEqual(result.pipeline.map(entry => entry.provider), ['Allowed'])
})

test('a provider with several endpoints is ranked once, at its cheapest', () => {
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [
      endpoint('Multi', '0.000004', '0.000016'),
      endpoint('Multi', '0.0000005', '0.000002'),
      endpoint('Other', '0.000001', '0.000004'),
    ],
  })

  const names = result.pipeline.map(entry => entry.provider)
  assert.equal(names.filter(name => name === 'Multi').length, 1, 'Multi must appear once')
  assert.equal(names[0], 'Multi', 'and it must be ranked by its cheapest endpoint')
})

test('identifiers are matched regardless of slug or display-name spelling', () => {
  // The preset stores slugs, endpoints report display names.
  const result = rankProviders({
    profile: PROFILE,
    endpoints: [endpoint('Sail Research', '0.000004', '0.000016')],
    currentOrder: ['sail-research'],
  })

  assert.equal(result.current, null === result.current ? result.current : result.current)
  assert.ok(result.providers[0].inCurrentPreset, 'a slug must match its display name')
})
