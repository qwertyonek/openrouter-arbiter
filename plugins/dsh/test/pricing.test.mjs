/**
 * Reference-value tests for the money arithmetic.
 *
 * Every expected number below was computed by hand from the OpenRouter price
 * format (dollars per token as a decimal string), not by running the code and
 * pasting what came out. A FinOps tool whose rounding is only tested against
 * itself is not tested at all.
 *
 * Run: node --test plugins/ggwp-openrouter-manager/test/
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parsePrice, formatUsd, toCents, estimateCost, priceCard, perMillion, PICO,
} from '../lib/core/pricing.js'

test('parsePrice reads per-token decimal strings exactly', () => {
  // The live API sends exactly this for deepseek-chat input tokens.
  assert.equal(parsePrice('0.00000015'), 150_000n)
  assert.equal(parsePrice('0.0000006'), 600_000n)
  assert.equal(parsePrice('0.000000003'), 3_000n)
  assert.equal(parsePrice('1'), PICO)
  assert.equal(parsePrice('0.000000000001'), 1n)
})

test('parsePrice refuses to invent a price', () => {
  // A missing price must never read as free - that is the bug that makes an
  // optimiser recommend a provider whose cost is simply unknown.
  assert.equal(parsePrice(null), null)
  assert.equal(parsePrice(undefined), null)
  assert.equal(parsePrice(''), null)
  assert.equal(parsePrice('   '), null)
  assert.equal(parsePrice('free'), null)
  assert.equal(parsePrice('n/a'), null)
  // Exponents would mean the API changed units; refusing beats mis-scaling by 10x.
  assert.equal(parsePrice('1e-7'), null)
})

test('the "-1" sentinel on a dynamic router is NOT read as a price', () => {
  // OpenRouter publishes pricing.prompt = "-1" for openrouter/auto and the other
  // dynamic routers: the real cost is decided per request, so no list price
  // exists. Parsed numerically, -1e-6 per token would make those routers the
  // cheapest by an enormous margin, the optimiser would rank them first, and it
  // would recommend a router whose cost cannot be known in advance. This is the
  // most dangerous single mistake this file can make.
  assert.equal(parsePrice('-1'), null)
  assert.equal(parsePrice('-0.5'), null)
  assert.equal(parsePrice('-1.000000'), null)

  // A genuine zero is different and must survive: ":free" variants really are
  // free, and dropping them would hide a legitimately available option.
  assert.equal(parsePrice('0'), 0n)
  assert.equal(parsePrice('0.0'), 0n)

  // And the sentinel must poison a cost estimate rather than produce a credit.
  assert.equal(estimateCost({ input: 1000 }, priceCard({ prompt: '-1' })), null)
  assert.equal(priceCard({ prompt: '-1', completion: '-1' }), null)
})

test('parsePrice truncates beyond 12 decimals rather than rounding up a price', () => {
  // OpenRouter never sends more precision today. If it ever does, under-reporting
  // a price slightly is safer for a "can I afford this" decision than over-charging.
  assert.equal(parsePrice('0.0000000000009'), 0n)
})

test('formatUsd shows large and tiny amounts without collapsing to zeros', () => {
  assert.equal(formatUsd(null), '–')
  assert.equal(formatUsd(0n), '$0')
  assert.equal(formatUsd(PICO), '$1')
  assert.equal(formatUsd(45_521_000_000_000n), '$45.521')
  // $0.0034 cache-read total: must not print as $0.
  assert.equal(formatUsd(3_400_000_000n), '$0.0034')
  assert.equal(formatUsd(-PICO), '-$1')
})

test('toCents rounds half up', () => {
  // Scale anchor: 1 USD = 1e12 picodollars = 100 cents, so ONE CENT is 1e10
  // picodollars. Getting this wrong by 100x is the easiest mistake in this file,
  // which is why the anchor is asserted first.
  assert.equal(PICO / 100n, 10_000_000_000n)

  assert.equal(toCents(PICO), 100n)
  assert.equal(toCents(PICO / 2n), 50n)
  assert.equal(toCents(9_999_999_999n), 1n) //  $0.00999... -> 1 cent
  assert.equal(toCents(4_999_999_999n), 0n) //  $0.00499... -> 0 cents
  assert.equal(toCents(5_000_000_000n), 1n) //  $0.005      -> 1 cent (half up)
  assert.equal(toCents(-PICO), -100n)
})

test('estimateCost reproduces a hand-computed bill', () => {
  // Concrete case: 1,000,000 uncached input at $0.15/M, 500,000 output at
  // $0.60/M, 200,000 cache reads at $0.003/M, 100,000 cache writes at $0.375/M.
  //   input      1e6 x 0.00000015  = 0.15
  //   output   5e5 x 0.0000006     = 0.30
  //   cacheRead  2e5 x 0.000000003 = 0.0006
  //   cacheWrite 1e5 x 0.000000375 = 0.0375
  //                              total = 0.4881 USD
  const card = priceCard({
    prompt: '0.00000015',
    completion: '0.0000006',
    input_cache_read: '0.000000003',
    input_cache_write: '0.000000375',
  })
  const cost = estimateCost(
    { input: 1_000_000, output: 500_000, cacheRead: 200_000, cacheWrite: 100_000 },
    card,
  )
  assert.equal(cost, 488_100_000_000n)
  assert.equal(formatUsd(cost), '$0.4881')
})

test('estimateCost does not charge reasoning tokens twice', () => {
  // OpenRouter reports reasoning inside completion tokens. A profile that carries
  // both must bill only the output count.
  const card = priceCard({ prompt: '0.00000015', completion: '0.0000006' })
  const withReasoning = estimateCost({ output: 1000, reasoning: 400 }, card)
  const withoutReasoning = estimateCost({ output: 1000 }, card)
  assert.equal(withReasoning, withoutReasoning)
  assert.equal(withReasoning, 600_000_000n) // 1000 x 0.0000006 = 0.0006 USD
})

test('estimateCost returns null when a needed price is unknown', () => {
  const card = priceCard({ prompt: '0.00000015', completion: '0.0000006' })
  // Cache reads are used but unpriced: the answer is "cannot say", not 0.
  assert.equal(estimateCost({ input: 100, cacheRead: 50 }, card), null)
  // Opting into zero is possible but must be explicit, and is what the UI uses
  // for a clearly-labelled lower bound. 100 x 0.00000015 = $0.000015, which is
  // 15e6 picodollars - the scale check that caught a wrong hand figure here.
  assert.equal(estimateCost({ input: 100, cacheRead: 50 }, card, { assumeMissingZero: true }), 15_000_000n)
})

test('estimateCost ignores categories the profile never used', () => {
  const card = priceCard({ prompt: '0.00000015' })
  // cacheWrite is unpriced, but unused, so it must not poison the result.
  assert.equal(estimateCost({ input: 1000 }, card), 150_000_000n)
})

test('priceCard reports overrides and discount instead of silently picking one', () => {
  const card = priceCard({
    prompt: '0.00000015',
    completion: '0.0000006',
    discount: 0.1,
    overrides: [{ utc_days: ['monday'], utc_start: 100, utc_end: 400, prompt: '0.0000003' }],
  })
  assert.equal(card.discount, 0.1)
  assert.equal(card.overrides.length, 1)
  // The base price is still what the card reports for calculation.
  assert.equal(card.input, 150_000n)
})

test('priceCard returns null for an unusable object', () => {
  assert.equal(priceCard(null), null)
  assert.equal(priceCard({}), null)
  assert.equal(priceCard({ prompt: null, completion: null }), null)
})

test('perMillion converts a per-token price to the exact per-million string', () => {
  // A STRING, deliberately. Returning a Number invited callers to run toFixed(3)
  // on it, which printed $0.117 for a price that is really $0.11738 - a number the
  // operator would compare against OpenRouter's own page and find wrong.
  assert.equal(perMillion(150_000n), '0.15')
  assert.equal(perMillion(3_000n), '0.003')
  assert.equal(perMillion(null), null)
})

test('perMillion keeps five decimal places that rounding would destroy', () => {
  // The case that prompted this rule: $0.11738 per million. toFixed(3) gives
  // "0.117", losing 38 hundred-thousandths of a dollar per million tokens.
  assert.equal(perMillion(117_380n), '0.11738')
  // And one where the fifth digit is significant rather than trailing.
  assert.equal(perMillion(1_234n), '0.001234')
  // A fraction that would round UP under toFixed must not change value.
  assert.equal(perMillion(999_999n), '0.999999')
  assert.equal(perMillion(1n), '0.000001')
})

test('formatUsd renders the exact amount and never rounds it away', () => {
  // A real remaining balance from the account: $8.3686349. Every digit survives.
  assert.equal(formatUsd(8_368_634_900_000n), '$8.3686349')
  // The case the old default cap of 6 digits would have truncated.
  assert.equal(formatUsd(8_368_634_490_000n), '$8.36863449')
  // A per-million price with five significant decimals.
  assert.equal(formatUsd(117_380_000_000n), '$0.11738')
  assert.equal(formatUsd(0n), '$0')
  assert.equal(formatUsd(null), '–')
})

test('formatUsd does not round a value whose next digit would carry', () => {
  // 0.999999 must not become 1.00. Rounding here would report a different price
  // from the one stored, which is precisely the bug this suite guards.
  assert.equal(formatUsd(999_999_000_000n), '$0.999999')
  // And a value one picodollar below a cent stays below it.
  assert.equal(formatUsd(9_999_999_999n), '$0.009999999999')
})

test('cartesian check: six decimals never drift across a thousand additions', () => {
  // Guards the whole point of BigInt: summing 1000 small amounts must land exactly
  // on the single-shot result, which a double accumulator would not guarantee.
  const card = priceCard({ prompt: '0.00000015' })
  const one = estimateCost({ input: 1000 }, card)
  let sum = 0n
  for (let i = 0; i < 1000; i += 1) sum += one
  assert.equal(sum, estimateCost({ input: 1_000_000 }, card))
  assert.equal(sum, 150_000_000_000n)
})
