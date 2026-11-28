import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decidePriceSwitch } from '../lib/core/price-watch.js'

// A percentage floor used to gate every switch at 10%. It is gone, because the
// saving is computed in exact BigInt picodollars: "cheaper" is decided without
// rounding, so a share threshold can only ever reject a saving that is real. It
// blocked a 0.2% saving on this model, which stayed unclaimed indefinitely.
const comparison = (savingShare, savingPico) => ({
  comparable: true,
  savingShare,
  savingPico: BigInt(savingPico),
  current: { provider: 'A', pico: 1000n, exact: true },
  proposed: { provider: 'B', pico: 1000n - BigInt(savingPico), exact: true },
})

test('a saving below the old 10% floor now switches', () => {
  const decision = decidePriceSwitch({
    comparison: comparison(0.002, 2),
    identical: false,
    stablePolls: 3,
    lastChangedAt: 0,
    now: 1_000_000,
  })
  assert.equal(decision.switch, true, '0.2% is small but real, so it must be adopted')
})

test('the tiniest real saving switches', () => {
  const decision = decidePriceSwitch({
    comparison: comparison(0.0000001, 1),
    identical: false,
    stablePolls: 3,
    lastChangedAt: 0,
    now: 1_000_000,
  })
  assert.equal(decision.switch, true)
})

test('a price that is not cheaper still does not switch', () => {
  const decision = decidePriceSwitch({
    comparison: comparison(0, 0),
    identical: false,
    stablePolls: 3,
    lastChangedAt: 0,
    now: 1_000_000,
  })
  assert.equal(decision.switch, false, 'zero saving is not a reason to write a preset')
})

test('wobble protection survives the removal of the floor', () => {
  // Removing the floor must not remove the guards against a price that flickers.
  const unstable = decidePriceSwitch({
    comparison: comparison(0.5, 500),
    identical: false,
    stablePolls: 2,
    lastChangedAt: 0,
    now: 1_000_000,
  })
  assert.equal(unstable.switch, false)
  assert.match(unstable.reason, /2 of 3/)

  const cooling = decidePriceSwitch({
    comparison: comparison(0.5, 500),
    identical: false,
    stablePolls: 3,
    lastChangedAt: 1_000_000 - 60_000,
    now: 1_000_000,
  })
  assert.equal(cooling.switch, false)
  assert.match(cooling.reason, /cooldown/)
})

test('a configured floor still works when someone opts back in', () => {
  const decision = decidePriceSwitch({
    comparison: comparison(0.02, 20),
    identical: false,
    stablePolls: 3,
    lastChangedAt: 0,
    now: 1_000_000,
    options: { minSaving: 0.1 },
  })
  assert.equal(decision.switch, false, 'minSaving 0.1 must still gate when set explicitly')
  assert.match(decision.reason, /floor/)
})
