/**
 * Price-watch tests.
 *
 * The danger this module guards against is an automatic write that makes things worse.
 * So the tests are written around the failure modes: dropping a provider from the
 * fallback set, trusting an unpriced endpoint because it sorted first, switching on
 * noise, and switching twice in a row.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PRICE_CHECK_DEFAULTS, scoreEndpoints, compareOrderPrice, decidePriceSwitch,
  buildPriceSwitchBody, priceFreshness,
} from '../lib/core/price-watch.js'

/** A profile with a non-zero request count; cost needs requests to exist at all. */
/** A profile shaped exactly like buildProfile's output, with non-zero requests. */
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

/**
 * Prices are DECIMAL STRINGS, exactly as the API sends them. Building them from JS
 * numbers would be a bug in the fixture: 0.0000001 stringifies to "1e-7", and a price
 * parser is right to reject scientific notation.
 */
const endpoint = (provider, prompt, completion) => ({
  provider_name: provider,
  pricing: { prompt, completion },
})

test('scoreEndpoints orders trusted providers cheapest first', () => {
  const scored = scoreEndpoints({
    profile: PROFILE,
    endpoints: [endpoint('expensive', '0.000004', '0.000016'), endpoint('cheap', '0.0000005', '0.000002')],
    currentOrder: ['expensive', 'cheap'],
  })
  assert.deepEqual(scored.proposedOrder, ['cheap', 'expensive'])
})

test('an untrusted cheaper provider is REPORTED, never inserted', () => {
  // This is the trust boundary. Inserting a provider the preset never approved would
  // change what the operator agreed to, as a side effect of a price check.
  const scored = scoreEndpoints({
    profile: PROFILE,
    endpoints: [endpoint('trusted', '0.000004', '0.000016'), endpoint('outsider', '0.0000001', '0.0000001')],
    currentOrder: ['trusted'],
  })
  assert.deepEqual(scored.proposedOrder, ['trusted'], 'the order must not gain a provider')
  assert.equal(scored.cheaperOutside.length, 1)
  assert.equal(scored.cheaperOutside[0].provider, 'outsider')
})

test('every trusted provider survives, even an unpriced one', () => {
  // Dropping a provider narrows the fallback set - a real regression hiding inside a
  // cost optimisation.
  const unpriced = { provider_name: 'unknown-price', pricing: null }
  const scored = scoreEndpoints({
    profile: PROFILE,
    endpoints: [unpriced, endpoint('priced', '0.000001', '0.000002')],
    currentOrder: ['unknown-price', 'priced'],
  })
  assert.deepEqual(scored.proposedOrder, ['priced', 'unknown-price'])
  assert.equal(scored.scored.find(row => row.provider === 'unknown-price').priced, false)
})

test('an unpriced endpoint never sorts above a priced one', () => {
  // null is not zero. Treating a missing price as free would put the unknown first.
  const scored = scoreEndpoints({
    profile: PROFILE,
    endpoints: [{ provider_name: 'no-price', pricing: null }, endpoint('has-price', '0.000001', '0.000002')],
    currentOrder: ['no-price', 'has-price'],
  })
  assert.equal(scored.proposedOrder[0], 'has-price')
})

test('compareOrderPrice computes the saving as a share', () => {
  const scored = [
    { provider: 'a', pico: 1000n, priced: true, exact: true },
    { provider: 'b', pico: 500n, priced: true, exact: true },
  ]
  const comparison = compareOrderPrice({ scored, currentOrder: ['a'], proposedOrder: ['b'] })
  assert.equal(comparison.comparable, true)
  assert.equal(comparison.savingPico, 500n)
  assert.equal(comparison.savingShare, 0.5)
})

test('comparison is impossible without a priced provider on both sides', () => {
  const scored = [{ provider: 'a', pico: null, priced: false, exact: false }]
  const comparison = compareOrderPrice({ scored, currentOrder: ['a'], proposedOrder: ['b'] })
  assert.equal(comparison.comparable, false)
  assert.match(comparison.reason, /no priced provider/)
})

test('decidePriceSwitch refuses an identical order without pretending it is a saving', () => {
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 0n, savingShare: 0 },
    identical: true, stablePolls: 99, lastChangedAt: 0, now: 10_000_000,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /already first/)
})

test('decidePriceSwitch demands a real margin, not noise', () => {
  // 3% is inside the threshold: a price that wobbles must not move traffic.
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 30n, savingShare: 0.03 },
    identical: false, stablePolls: 99, lastChangedAt: 0, now: 10_000_000,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /below the 10%/)
})

test('decidePriceSwitch demands stability across polls', () => {
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 500n, savingShare: 0.5 },
    identical: false, stablePolls: 1, lastChangedAt: 0, now: 10_000_000,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /held for 1 of 3/)
})

test('decidePriceSwitch honours the cooldown', () => {
  const now = 10_000_000
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 500n, savingShare: 0.5 },
    identical: false, stablePolls: 5, lastChangedAt: now - 1000, now,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /cooldown/)
})

test('decidePriceSwitch switches when every guard passes', () => {
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 500n, savingShare: 0.5 },
    identical: false, stablePolls: 5, lastChangedAt: 0, now: 10_000_000,
  })
  assert.equal(decision.switch, true)
  assert.match(decision.reason, /cheaper by 50/)
})

test('buildPriceSwitchBody keeps the template and changes only the order', () => {
  const template = {
    model: 'deepseek/deepseek-v4.1-flash-1017',
    tools: [{ type: 'openrouter:subagent' }],
    reasoning: { effort: 'max', enabled: true },
    provider: { order: ['a', 'b'], allow_fallbacks: true, sort: { by: 'price', partition: 'model' } },
  }
  const body = buildPriceSwitchBody({ template, providerOrder: ['b', 'a'] })
  assert.equal(body.model, template.model)
  assert.deepEqual(body.tools, template.tools)
  assert.deepEqual(body.reasoning, template.reasoning)
  assert.deepEqual(body.provider.order, ['b', 'a'])
  // sort.by would re-rank inside the order and undo the switch.
  assert.equal(body.provider.sort.by, null)
  // The caller's template must not be mutated.
  assert.deepEqual(template.provider.order, ['a', 'b'])
})

test('buildPriceSwitchBody refuses what it cannot build', () => {
  assert.equal(buildPriceSwitchBody({ template: null, providerOrder: ['a'] }), null)
  assert.equal(buildPriceSwitchBody({ template: { model: 'x' }, providerOrder: [] }), null)
})

test('priceFreshness reports an unknown reading rather than a fresh one', () => {
  // An absent timestamp must not read as "just checked".
  const fresh = priceFreshness(null, 1_000_000)
  assert.equal(fresh.known, false)
  assert.equal(fresh.stale, true)
})

test('priceFreshness marks a reading stale past its ttl', () => {
  const now = 1_000_000
  assert.equal(priceFreshness(now - 1000, now, 15 * 60 * 1000).stale, false)
  assert.equal(priceFreshness(now - 16 * 60 * 1000, now, 15 * 60 * 1000).stale, true)
})

test('the defaults are conservative on purpose', () => {
  assert.equal(PRICE_CHECK_DEFAULTS.minSaving, 0.10)
  assert.equal(PRICE_CHECK_DEFAULTS.minStablePolls, 3)
  assert.equal(PRICE_CHECK_DEFAULTS.cooldownMs, 6 * 60 * 60 * 1000)
})
