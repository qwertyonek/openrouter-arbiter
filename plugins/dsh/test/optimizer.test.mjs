/**
 * Optimizer tests.
 *
 * The important cases here are the ones where a naive implementation gives the
 * wrong advice: a cache-heavy profile that flips the ranking, a missing price that
 * must not read as zero, and a cheap-but-unsuitable endpoint that must be excluded
 * before it can win.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildProfile, scenarioTokens, costForEndpoint, exclusionReason,
  rankEndpoints, buildFallbackChain, shouldSwitchProvider, requestFees,
} from '../lib/core/optimizer.js'
import { priceCard, parsePrice } from '../lib/core/pricing.js'

/** A record with the fields the aggregator reads. */
const rec = (input, cacheRead, output, extra = {}) => ({ input, cacheRead, output, ...extra })

test('buildProfile sums categories and keeps reasoning out of the billable total', () => {
  const profile = buildProfile([
    rec(1000, 9000, 500, { reasoning: 200 }),
    rec(1000, 9000, 500, { reasoning: 200 }),
  ])
  assert.equal(profile.requests, 2)
  assert.equal(profile.totals.input, 2000n)
  assert.equal(profile.totals.cacheRead, 18000n)
  assert.equal(profile.totals.output, 1000n)
  assert.equal(profile.totals.reasoning, 400n)
  // 2000 + 18000 + 1000; reasoning is inside output and never added.
  assert.equal(profile.billableTotal, 21000n)
  assert.equal(profile.cacheReadShare, 18000 / 20000)
  assert.equal(profile.reasoningShareOfOutput, 0.4)
})

test('buildProfile reports actual cost as null when any record lacks one', () => {
  const known = buildProfile([{ ...rec(1, 0, 1), costPico: 100n }])
  assert.equal(known.actual, 100n)
  const mixed = buildProfile([
    { ...rec(1, 0, 1), costPico: 100n },
    { ...rec(1, 0, 1), costPico: null },
  ])
  assert.equal(mixed.actual, null, 'a partial sum must not be presented as the total')
})

test('scenarios keep prompt volume constant and only change how it is billed', () => {
  const profile = buildProfile([rec(1000, 9000, 500, {})])
  const cold = scenarioTokens(profile, 'cold')
  const expected = scenarioTokens(profile, 'expected')
  const warm = scenarioTokens(profile, 'warm')
  const prompt = (tokens) => tokens.input + tokens.cacheRead + tokens.cacheWrite
  assert.equal(prompt(cold), 10000)
  assert.equal(prompt(expected), 10000)
  assert.equal(prompt(warm), 10000)
  // cold has no cache at all
  assert.equal(cold.cacheRead, 0)
  assert.equal(cold.cacheWrite, 0)
  // output is identical in all three
  assert.equal(cold.output, expected.output)
  assert.equal(warm.output, expected.output)
})

test('a cache-heavy profile flips the ranking against the list price', () => {
  // Provider A: cheap prompt, expensive cache reads.
  // Provider B: dearer prompt, much cheaper cache reads.
  // With 90% cache reads, B must win even though A looks cheaper at a glance.
  const endpointA = {
    provider_name: 'CheapPrompt',
    pricing: { prompt: '0.0000001', completion: '0.000001', input_cache_read: '0.000001' },
  }
  const endpointB = {
    provider_name: 'CheapCache',
    pricing: { prompt: '0.0000004', completion: '0.000001', input_cache_read: '0.00000005' },
  }
  const profile = buildProfile([rec(1000, 9000, 500)])
  const { ranked } = rankEndpoints(profile, [endpointA, endpointB], {})
  assert.equal(ranked[0].endpoint.provider_name, 'CheapCache')
  assert.ok(ranked[0].pico < ranked[1].pico)
})

test('costForEndpoint flags an incomplete figure when a used price is missing', () => {
  const profile = buildProfile([rec(1000, 5000, 100)])
  const noCachePrice = { provider_name: 'X', pricing: { prompt: '0.0000002', completion: '0.000001' } }
  const result = costForEndpoint(profile, noCachePrice)
  assert.equal(result.complete, false, 'cache reads are used but unpriced')
  const full = {
    provider_name: 'Y',
    pricing: { prompt: '0.0000002', completion: '0.000001', input_cache_read: '0.00000001' },
  }
  assert.equal(costForEndpoint(profile, full).complete, true)
})

test('request fees are added flatly and do not distort the per-token rate', () => {
  const card = priceCard({ prompt: '0.0000002', completion: '0.000001', request: '0.0005' })
  assert.equal(requestFees(card, 10), 10n * 500_000_000n)
  assert.equal(requestFees(card, 0), 0n)
  assert.equal(requestFees(priceCard({ prompt: '0.0000002' }), 10), 0n)
})

test('exclusions carry a reason and run before ranking', () => {
  const cheapButTiny = {
    provider_name: 'Tiny', context_length: 1000,
    pricing: { prompt: '0.000000001', completion: '0.000000001' },
  }
  const suitable = {
    provider_name: 'Big', context_length: 200_000,
    pricing: { prompt: '0.0000002', completion: '0.000001' },
  }
  const profile = buildProfile([rec(5000, 0, 100, { contextTokens: 50_000 })])
  const { ranked, excluded } = rankEndpoints(profile, [cheapButTiny, suitable], {
    contextTokens: 50_000, reserveTokens: 5_000,
  })
  assert.equal(ranked.length, 1)
  assert.equal(ranked[0].endpoint.provider_name, 'Big')
  assert.equal(excluded.length, 1)
  assert.match(excluded[0].reason, /context/)
})

test('allowlist and blocklist are applied to provider identifiers', () => {
  const endpoint = { provider_name: 'Wafer', tag: 'wafer/fp8', pricing: { prompt: '0.0000001' } }
  assert.match(exclusionReason(endpoint, { blocklist: ['wafer'] }), /blocked/)
  assert.match(exclusionReason(endpoint, { allowlist: ['other'] }), /allowlist/)
  assert.equal(exclusionReason(endpoint, { allowlist: ['wafer'] }), null)
  // The tag must be matchable too, since names can repeat across endpoints.
  assert.match(exclusionReason(endpoint, { blocklist: ['wafer/fp8'] }), /blocked/)
})

test('a provider reporting a negative status is excluded regardless of price', () => {
  const endpoint = { provider_name: 'Down', status: -1, pricing: { prompt: '0.000000001' } }
  assert.match(exclusionReason(endpoint, {}), /status/)
})

test('missing required parameters exclude an endpoint', () => {
  const endpoint = {
    provider_name: 'NoTools', supported_parameters: ['temperature'],
    pricing: { prompt: '0.0000001' },
  }
  assert.match(exclusionReason(endpoint, { requiredParameters: ['tools'] }), /missing tools/)
  endpoint.supported_parameters.push('tools')
  assert.equal(exclusionReason(endpoint, { requiredParameters: ['tools'] }), null)
})

test('a price ceiling excludes an endpoint priced above it', () => {
  const endpoint = { provider_name: 'Pricey', pricing: { prompt: '0.000001' } }
  const ceiling = parsePrice('0.0000005')
  assert.match(exclusionReason(endpoint, { maxPromptPricePico: ceiling }), /ceiling/)
  assert.equal(exclusionReason(endpoint, { maxPromptPricePico: parsePrice('0.000002') }), null)
})

test('the fallback chain collapses duplicate providers', () => {
  const ranked = [
    { endpoint: { provider_name: 'A', tag: 'a/1' } },
    { endpoint: { provider_name: 'A', tag: 'a/2' } },
    { endpoint: { provider_name: 'B', tag: 'b/1' } },
    { endpoint: { provider_name: 'C', tag: 'c/1' } },
  ]
  const chain = buildFallbackChain(ranked, 3)
  assert.deepEqual(chain.map(entry => entry.endpoint.provider_name), ['A', 'B', 'C'])
})

test('the chain never substitutes a different model', () => {
  // Every entry passed in belongs to one model; the function must not invent one.
  const ranked = [{ endpoint: { provider_name: 'A', model_id: 'x/y' } }]
  const chain = buildFallbackChain(ranked, 3)
  assert.equal(chain.length, 1)
  assert.equal(chain[0].endpoint.model_id, 'x/y')
})

test('shouldSwitchProvider applies all three brakes', () => {
  // Too small a sample: refuse even a huge saving.
  assert.equal(shouldSwitchProvider({ currentPico: 1000n, proposedPico: 100n, sampleSize: 10 }).switch, false)
  // Not cheaper.
  assert.equal(shouldSwitchProvider({ currentPico: 1000n, proposedPico: 1000n, sampleSize: 100 }).switch, false)
  // Cheaper, but by less than the threshold.
  assert.equal(shouldSwitchProvider({ currentPico: 1000n, proposedPico: 970n, sampleSize: 100 }).switch, false)
  // Cheaper by more than the threshold, enough data: switch.
  const verdict = shouldSwitchProvider({ currentPico: 1000n, proposedPico: 800n, sampleSize: 100 })
  assert.equal(verdict.switch, true)
  assert.equal(verdict.savingShare, 0.2)
  // Unknown costs never justify a switch.
  assert.equal(shouldSwitchProvider({ currentPico: null, proposedPico: 1n, sampleSize: 100 }).switch, false)
})

test('the 5% default threshold is honoured at its boundary', () => {
  // Exactly 5% cheaper must switch; 4.9% must not.
  assert.equal(shouldSwitchProvider({ currentPico: 1000n, proposedPico: 950n, sampleSize: 100 }).switch, true)
  assert.equal(shouldSwitchProvider({ currentPico: 1000n, proposedPico: 951n, sampleSize: 100 }).switch, false)
})
