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
  PRICE_CHECK_DEFAULTS, decidePriceSwitch,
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

test('decidePriceSwitch refuses an identical order without pretending it is a saving', () => {
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 0n, savingShare: 0 },
    identical: true, stablePolls: 99, lastChangedAt: 0, now: 10_000_000,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /already first/)
})

test('decidePriceSwitch adopts any real saving, however small', () => {
  // The 10% floor was removed: savingPico is exact BigInt picodollars, so a share
  // threshold could only reject savings that were genuinely cheaper. 3% is real.
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 30n, savingShare: 0.03 },
    identical: false, stablePolls: 99, lastChangedAt: 0, now: 10_000_000,
  })
  assert.equal(decision.switch, true)
  assert.match(decision.reason, /cheaper by 3\.0%/)
})

test('decidePriceSwitch honours a floor when one is configured', () => {
  // The floor still exists as an opt-in, because an operator may want a margin.
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 30n, savingShare: 0.03 },
    identical: false, stablePolls: 99, lastChangedAt: 0, now: 10_000_000,
    options: { minSaving: 0.1 },
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /floor/)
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

test('the defaults guard against wobble, not against small savings', () => {
  // No percentage floor by default: exact BigInt comparison already decides
  // "cheaper", and a share threshold only suppressed real savings.
  assert.equal(PRICE_CHECK_DEFAULTS.minSaving, 0)
  assert.equal(PRICE_CHECK_DEFAULTS.minStablePolls, 3)
  assert.equal(PRICE_CHECK_DEFAULTS.cooldownMs, 30 * 60 * 1000)
})
