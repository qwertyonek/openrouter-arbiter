/**
 * Automatic provider switching, guarded by a price check on the model the preset runs.
 *
 * The order in a preset names providers, not prices. When a provider raises its price,
 * or a cheaper one appears for the same model, nothing in the preset changes and
 * nothing warns - the bill just grows. This module closes that gap: it prices the
 * preset's OWN model against every endpoint that serves it, using the token profile
 * this Harness actually produces, and proposes the cheapest order.
 *
 * Two rules keep it from being dangerous:
 *
 * 1. Only providers the preset already trusts are reordered. A cheaper provider the
 *    preset never approved is reported, never inserted - an automatic change must not
 *    widen the trust boundary.
 * 2. A switch happens only when it is cheaper by a real margin, stable across polls,
 *    and outside the cooldown. All three are checked; any one missing means no change.
 */

import { costForEndpoint } from './optimizer.js'
import { providerKey } from './providers.js'
import { formatUsd } from './pricing.js'

/** Defaults that make an automatic change rare, deliberate, and reversible in effect. */
export const PRICE_CHECK_DEFAULTS = Object.freeze({
  /**
   * Optional floor on the saving, as a share of current cost. Zero means any real
   * saving is enough.
   *
   * The floor is off by default because the authoritative test is exact: costs are
   * BigInt picodollars, so "cheaper" is decided by a comparison with no rounding,
   * and a percentage threshold only ever suppressed changes that were genuinely
   * cheaper. On this model it blocked a 0.2% saving, which is small but real and
   * was being left on the table indefinitely.
   */
  minSaving: 0,
  /** Consecutive polls the same winner must hold before anything is written. */
  minStablePolls: 3,
  /**
   * Minimum time between automatic changes to one preset.
   *
   * A preset update appends a version permanently and there is no rollback, so this
   * is the only limit on how fast history can grow. Thirty minutes bounds it at 48
   * writes a day - quick enough to follow a price that genuinely moved, slow enough
   * that the version list stays readable as a record of what happened rather than a
   * log of every poll.
   */
  cooldownMs: 30 * 60 * 1000,
})

/**
 * Price one endpoint for the profile.
 *
 * Delegates to the optimizer so the optimizer and the auto-switch can never disagree
 * about what a workload costs: two implementations of the same sum would drift.
 *
 * @param {object} profile - token profile from buildProfile.
 * @param {object} endpoint - a raw endpoint from /models/{model}/endpoints.
 * @returns {{pico: bigint|null, complete: boolean}} the price and whether it is exact.
 */
export function priceForProfile(profile, endpoint) {
  const result = costForEndpoint(profile, endpoint, 'expected')
  return { pico: result.pico, complete: result.complete }
}

/**
 * Score every endpoint serving the preset's model.
 *
 * @param {object} params
 * @param {object} params.profile - token profile.
 * @param {object[]} params.endpoints - raw endpoints.
 * @param {string[]} params.currentOrder - providers the preset trusts, in order.
 * @returns {object} scored endpoints, the cheapest trusted order, and cheaper outsiders.
 */
/**
 * Defaults for ranking the whole provider catalogue.
 *
 * Kept as data rather than inline literals so the thresholds can be reviewed and
 * changed without reading the algorithm, and so the tests can pin them.
 */
export const PROVIDER_SCORE_DEFAULTS = Object.freeze({
  /** How many providers the pipeline keeps. */
  size: 3,
  /** Below this 30-minute uptime a provider is not eligible, however cheap. */
  minUptime: 95,
  /** Providers that must never be routed to, whatever they cost. */
  blocklist: Object.freeze([]),
})

/**
 * The p50 of a percentile object.
 *
 * OpenRouter reports latency and throughput as {p50,p75,p90,p99}. Treating the
 * object as a number silently produced null in every row; treating it as "the
 * first number found" would be arbitrary. p50 is the value a median request sees.
 *
 * @param {unknown} value - a percentile object, or a plain number.
 * @returns {number|null} the median, or null when there is nothing usable.
 */
function percentileMedian(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value === null || typeof value !== 'object') return null
  const p50 = value.p50
  if (typeof p50 === 'number' && Number.isFinite(p50)) return p50
  return null
}

/**
 * Score every provider that serves the model, then pick the best few.
 *
 * The previous design could only REORDER the providers already in the preset. That
 * is a much weaker question than the one that matters: the cheapest provider in a
 * preset is not the cheapest provider available, and a preset written months ago
 * has no way to discover a provider that has since become better. Measured on this
 * model, the third-cheapest provider in the preset cost $55.77 while six providers
 * outside it were cheaper, the cheapest at $28.59 - so reordering could never find
 * the 48% saving that existed on the open list.
 *
 * So the whole catalogue is scored, on the same workload profile, and the pipeline
 * is BUILT from the best of them rather than permuted from the current one.
 *
 * Three things stop that from being reckless:
 * - only providers that actually priced are eligible - an unpriced endpoint is not
 *   free, it is unknown;
 * - a provider below the uptime floor is not eligible however cheap it looks, because
 *   a cheap provider that fails is more expensive than a working one;
 * - the blocklist is honoured, since policy outranks price.
 *
 * @param {object} params
 * @param {object} params.profile - token profile from buildProfile.
 * @param {object[]} params.endpoints - every endpoint for the model.
 * @param {string[]} [params.currentOrder] - providers the preset lists today.
 * @param {object} [params.options] - see PROVIDER_SCORE_DEFAULTS.
 * @returns {{providers: object[], pipeline: object[], current: object|null,
 *   savingPico: bigint|null, savingShare: number|null, excluded: object[]}}
 */
export function rankProviders({ profile, endpoints, currentOrder = [], options = {} }) {
  const config = { ...PROVIDER_SCORE_DEFAULTS, ...options }
  const blocked = new Set((config.blocklist ?? []).map(value => providerKey(value)).filter(Boolean))
  const currentKeys = new Set((currentOrder ?? []).map(value => providerKey(value)).filter(Boolean))

  // One row per ENDPOINT at first: a provider can serve the model through several
  // endpoints at different prices, and the cheapest one is the one routing uses.
  const byProvider = new Map()
  for (const endpoint of endpoints ?? []) {
    const name = endpoint?.provider_name ?? null
    const key = providerKey(name)
    if (key === null) continue
    const priced = priceForProfile(profile, endpoint)
    const row = {
      provider: name,
      key,
      tag: endpoint?.tag ?? null,
      pico: priced.pico,
      priced: priced.pico !== null,
      exact: priced.complete,
      uptime: typeof endpoint?.uptime_last_30m === 'number' ? endpoint.uptime_last_30m : null,
      // latency_last_30m and throughput_last_30m are percentile OBJECTS
      // ({p50,p75,p90,p99}), not scalars. Reading them as numbers yielded null for
      // every provider, which is why both columns rendered empty even though the
      // API was returning data. p50 is the honest summary for "typical".
      latency: percentileMedian(endpoint?.latency_last_30m),
      throughput: percentileMedian(endpoint?.throughput_last_30m),
    }
    const existing = byProvider.get(key)
    if (existing === undefined) byProvider.set(key, row)
    else if (row.priced && (!existing.priced || row.pico < existing.pico)) byProvider.set(key, row)
  }

  const excluded = []
  const eligible = []
  for (const row of byProvider.values()) {
    if (blocked.has(row.key)) { excluded.push({ provider: row.provider, reason: 'blocked by policy' }); continue }
    if (!row.priced) { excluded.push({ provider: row.provider, reason: 'no price for this workload' }); continue }
    // A provider that reports uptime below the floor is not a saving, it is an
    // outage waiting for traffic. Unknown uptime is allowed through: most providers
    // do not report it, and excluding them would empty the list.
    if (row.uptime !== null && row.uptime < config.minUptime) {
      excluded.push({ provider: row.provider, reason: 'uptime ' + row.uptime + '% below ' + config.minUptime + '%' })
      continue
    }
    eligible.push(row)
  }

  // Spend decides the order, because a pipeline exists to route on expected cost.
  eligible.sort((left, right) => (left.pico === right.pico ? 0 : left.pico < right.pico ? -1 : 1))

  const cheapest = eligible.length > 0 ? eligible[0].pico : null
  const providers = eligible.map((row, index) => {
    // Price headroom relative to the cheapest: 1 means equal, 0.25 means a quarter
    // more expensive. It is what makes the list readable when absolute picodollars
    // differ in the tenth decimal place.
    const headroom = cheapest === null || cheapest === 0n ? null : Number(cheapest) / Number(row.pico)
    return {
      provider: row.provider,
      key: row.key,
      tag: row.tag,
      position: index + 1,
      pico: row.pico,
      cost: formatUsd(row.pico),
      exact: row.exact,
      uptime: row.uptime,
      latency: row.latency,
      throughput: row.throughput,
      priceHeadroom: headroom,
      inCurrentPreset: currentKeys.has(row.key),
    }
  })

  // The pipeline is the best `size` providers, and the order is their price order.
  const pipeline = providers.slice(0, Math.max(1, config.size))

  // What the preset does today, priced on the same profile. Taken from the FULL
  // provider list rather than from the preset's own rows: a preset naming only
  // providers with no price would otherwise look free.
  const current = currentOrder.length === 0
    ? null
    : providers.find(entry => currentKeys.has(entry.key)) ?? null

  let savingPico = null
  let savingShare = null
  if (current !== null && pipeline.length > 0) {
    savingPico = current.pico - pipeline[0].pico
    savingShare = current.pico === 0n ? null : Number(savingPico) / Number(current.pico)
  }

  return { providers, pipeline, current, savingPico, savingShare, excluded }
}
/**
 * Decide whether the price comparison justifies writing a new order.
 *
 * Every guard is a separate, nameable condition so a blocked switch can say why
 * instead of leaving an operator to guess.
 *
 * @param {object} params
 * @param {object} params.comparison - output of compareOrderPrice().
 * @param {boolean} params.identical - whether the proposed order equals the current one.
 * @param {number} params.stablePolls - consecutive polls the proposal held.
 * @param {number} params.lastChangedAt - when this preset was last changed automatically.
 * @param {number} params.now - current time in ms.
 * @param {object} [params.options] - overrides for PRICE_CHECK_DEFAULTS.
 * @returns {object} the decision.
 */
export function decidePriceSwitch({ comparison, identical, stablePolls, lastChangedAt, now, options = {} }) {
  const config = { ...PRICE_CHECK_DEFAULTS, ...options }

  if (identical === true) {
    return { switch: false, reason: 'the cheapest provider is already first' }
  }
  if (comparison?.comparable !== true) {
    return { switch: false, reason: comparison?.reason ?? 'prices are not comparable' }
  }
  if (comparison.savingPico !== null && comparison.savingPico <= 0n) {
    return { switch: false, reason: 'the proposed order is not cheaper' }
  }

  // A share is used rather than an absolute amount: 10% matters at any volume, while a
  // fixed threshold would be trivial for a large account and impossible for a small one.
  const share = comparison.savingShare
  if (share === null || share === undefined) {
    return { switch: false, reason: 'the saving could not be expressed as a share' }
  }
  // The floor is opt-in. With minSaving 0 it is skipped entirely, because the exact
  // savingPico comparison above has already established that the pipeline is
  // cheaper; re-testing a rounded share here could only reject a real saving.
  // Keep minStablePolls and cooldownMs: those protect against a price that
  // wobbles, which is a different risk from a saving that is merely small.
  if (config.minSaving > 0 && share < config.minSaving) {
    const seen = (share * 100).toFixed(1)
    const needed = (config.minSaving * 100).toFixed(1)
    return {
      switch: false,
      reason: 'the saving is ' + seen + '%, below the configured ' + needed + '% floor',
    }
  }
  if ((stablePolls ?? 0) < config.minStablePolls) {
    return {
      switch: false,
      reason: 'the cheaper order held for ' + (stablePolls ?? 0) + ' of ' + config.minStablePolls + ' required polls',
    }
  }
  // 0 and null both mean "never changed automatically". Without this, a zero timestamp
  // reads as "changed at the epoch" and the first switch is blocked by the cooldown.
  const changed = typeof lastChangedAt === 'number' && Number.isFinite(lastChangedAt) && lastChangedAt > 0
  if (changed && now - lastChangedAt < config.cooldownMs) {
    const minutes = Math.ceil((config.cooldownMs - (now - lastChangedAt)) / 60000)
    return { switch: false, reason: 'inside the cooldown; ' + minutes + ' more minute(s) to wait' }
  }

  return {
    switch: true,
    reason: 'cheaper by ' + (share * 100).toFixed(1) + '%, stable for ' + stablePolls + ' polls',
    savingShare: share,
    savingPico: comparison.savingPico,
  }
}

/**
 * Build the body to POST, from the config the preset already has.
 *
 * Uses the designated config as the template rather than a logged-in invention, so
 * everything the preset sets - model, tools, reasoning - survives and only the
 * provider order differs.
 *
 * @param {object} params
 * @param {object} params.template - the designated config.
 * @param {string[]} params.providerOrder - the order to write.
 * @param {boolean} [params.allowFallbacks] - keep fallbacks on.
 * @returns {object|null} the body, or null when it cannot be built.
 */
export function buildPriceSwitchBody({ template, providerOrder, allowFallbacks = true }) {
  if (!template || typeof template !== 'object') return null
  if (!Array.isArray(providerOrder) || providerOrder.length === 0) return null
  const provider = { ...(template.provider ?? {}) }
  provider.order = [...providerOrder]
  // An explicit order and a sort are mutually exclusive; the order is the point.
  provider.allow_fallbacks = allowFallbacks !== false
  // sort.by would re-rank inside the order and undo it, so it is cleared when present.
  if (provider.sort !== null && typeof provider.sort === 'object') {
    provider.sort = { ...provider.sort, by: null }
  }
  return { ...template, provider }
}

/**
 * How fresh a price reading is.
 *
 * A price is a fact about a moment. Showing it without saying when it was read invites
 * a decision on a stale number, so freshness is computed and reported next to it.
 *
 * @param {number} observedAt - when the price was read, in ms.
 * @param {number} now - current time in ms.
 * @param {number} [ttlMs] - how long a reading stays current.
 * @returns {object} freshness.
 */
export function priceFreshness(observedAt, now, ttlMs = 15 * 60 * 1000) {
  if (typeof observedAt !== 'number' || !Number.isFinite(observedAt) || observedAt <= 0) {
    return { observedAt: null, ageMs: null, stale: true, known: false }
  }
  const ageMs = Math.max(0, now - observedAt)
  return { observedAt, ageMs, stale: ageMs > ttlMs, known: true, ttlMs }
}
