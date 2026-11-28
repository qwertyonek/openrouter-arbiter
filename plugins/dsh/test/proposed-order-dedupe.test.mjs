import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreEndpoints } from '../lib/core/price-watch.js'

// scored holds one row per ENDPOINT. A provider exposing three endpoints therefore
// appeared three times, and the duplicate travelled into the proposed order - which
// is what gets written to the preset. Fireworks made this concrete: it serves the
// same model through fireworks/flex, fireworks and fireworks/us.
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

const endpoint = (provider, tag, prompt, completion) => ({
  provider_name: provider,
  tag,
  pricing: { prompt, completion },
})

function assertNoDuplicates(order) {
  const seen = new Set()
  for (const provider of order) {
    assert.equal(seen.has(provider), false, provider + ' repeated in ' + JSON.stringify(order))
    seen.add(provider)
  }
}

test('a provider serving several endpoints appears once in the proposed order', () => {
  const scored = scoreEndpoints({
    profile: PROFILE,
    endpoints: [
      endpoint('Fireworks', 'fireworks/flex', '0.00000015', '0.0000006'),
      endpoint('Fireworks', 'fireworks', '0.0000003', '0.0000012'),
      endpoint('Fireworks', 'fireworks/us', '0.00000045', '0.0000018'),
      endpoint('Pareto Inference', 'pareto', '0.000000075', '0.0000003'),
    ],
    currentOrder: ['Pareto Inference', 'Fireworks'],
  })

  assertNoDuplicates(scored.proposedOrder)
  assert.deepEqual([...scored.proposedOrder].sort(), ['Fireworks', 'Pareto Inference'])
})

test('the cheapest endpoint decides where a provider lands', () => {
  const scored = scoreEndpoints({
    profile: PROFILE,
    endpoints: [
      endpoint('Fireworks', 'fireworks/us', '0.00000045', '0.0000018'),
      endpoint('Fireworks', 'fireworks/flex', '0.00000015', '0.0000006'),
      endpoint('Other', 'other', '0.0000003', '0.0000012'),
    ],
    currentOrder: ['Fireworks', 'Other'],
  })

  assertNoDuplicates(scored.proposedOrder)
  // fireworks/flex at 0.00000015 undercuts Other at 0.0000003, so Fireworks goes first.
  assert.equal(scored.proposedOrder[0], 'Fireworks', 'got ' + JSON.stringify(scored.proposedOrder))
})
