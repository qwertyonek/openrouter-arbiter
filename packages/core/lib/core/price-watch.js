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

/** Defaults that make an automatic change rare, deliberate, and reversible in effect. */
export const PRICE_CHECK_DEFAULTS = Object.freeze({
  /** A switch must save at least this share of the estimated cost. */
  minSaving: 0.10,
  /** Consecutive polls the same winner must hold before anything is written. */
  minStablePolls: 3,
  /** Minimum time between automatic changes to one preset. */
  cooldownMs: 6 * 60 * 60 * 1000,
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
export function scoreEndpoints({ profile, endpoints, currentOrder }) {
  const trusted = Array.isArray(currentOrder) ? currentOrder : []
  const scored = []

  for (const endpoint of endpoints ?? []) {
    const provider = endpoint?.provider_name ?? null
    if (provider === null) continue
    const priced = priceForProfile(profile, endpoint)
    scored.push({
      provider,
      tag: endpoint?.tag ?? null,
      pico: priced.pico,
      priced: priced.pico !== null,
      exact: priced.complete,
      trusted: trusted.includes(provider),
      uptime: typeof endpoint?.uptime_last_30m === 'number' ? endpoint.uptime_last_30m : null,
    })
  }

  // Cheapest first among endpoints that could actually be priced. An unpriced endpoint
  // is not "free": it is unknown, and sorting it first would be the worst mistake
  // available here, so it goes last regardless of its position.
  // scored holds one row per ENDPOINT, and a provider can expose several endpoints
  // (Fireworks had three). Mapping rows straight to providers therefore repeated a
  // provider once per endpoint, and that duplicate travelled all the way into the
  // proposed order - which is written to the preset. Deduplicate by provider here,
  // keeping the cheapest position each provider earned.
  const cheapTrusted = [...new Set(scored
    .filter((row) => row.trusted && row.priced)
    .sort((left, right) => (left.pico === right.pico ? 0 : left.pico < right.pico ? -1 : 1))
    .map((row) => row.provider))]

  // Every trusted provider must stay in the proposed order, priced or not. Dropping one
  // would silently narrow the preset's fallback set as a side effect of a price change.
  const proposedOrder = [...cheapTrusted]
  for (const provider of trusted) {
    if (!proposedOrder.includes(provider)) proposedOrder.push(provider)
  }

  // A cheaper provider the preset never approved. Reported so an operator can decide;
  // never inserted automatically, because that would widen the trust boundary.
  const cheapestTrusted = scored
    .filter((row) => row.trusted && row.priced)
    .reduce((best, row) => (best === null || row.pico < best.pico ? row : best), null)

  const cheaperOutside = scored
    .filter((row) => !row.trusted && row.priced)
    .filter((row) => cheapestTrusted === null || row.pico < cheapestTrusted.pico)
    .sort((left, right) => (left.pico < right.pico ? -1 : 1))
    .slice(0, 5)

  return { scored, proposedOrder, cheaperOutside }
}

/**
 * Compare the price of the current order against the proposed one.
 *
 * @param {object} params
 * @param {object[]} params.scored - output of scoreEndpoints().scored.
 * @param {string[]} params.currentOrder - providers the preset trusts, in order.
 * @param {string[]} params.proposedOrder - the order a switch would write.
 * @returns {object} the comparison.
 */
export function compareOrderPrice({ scored, currentOrder, proposedOrder }) {
  const byProvider = new Map((scored ?? []).map((row) => [row.provider, row]))

  const priceOf = (order) => {
    for (const provider of order ?? []) {
      const row = byProvider.get(provider)
      if (row && row.priced) return { provider, pico: row.pico, exact: row.exact }
    }
    return null
  }

  const current = priceOf(currentOrder)
  const proposed = priceOf(proposedOrder)

  if (current === null || proposed === null) {
    return {
      comparable: false,
      current,
      proposed,
      savingPico: null,
      savingShare: null,
      reason: current === null
        ? 'the current order has no priced provider, so there is nothing to compare against'
        : 'the proposed order has no priced provider, so no switch is justified',
    }
  }

  const savingPico = current.pico - proposed.pico
  return {
    comparable: true,
    current,
    proposed,
    savingPico,
    savingShare: current.pico === 0n ? null : Number(savingPico) / Number(current.pico),
    exact: current.exact === true && proposed.exact === true,
  }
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
  if (share < config.minSaving) {
    const seen = (share * 100).toFixed(1)
    const needed = (config.minSaving * 100).toFixed(0)
    return {
      switch: false,
      reason: 'the saving is ' + seen + '%, below the ' + needed + '% threshold that justifies a change',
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
