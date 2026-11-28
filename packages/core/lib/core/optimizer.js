/**
 * Usage profile analysis and cache-aware cost comparison.
 *
 * The purpose of this module is the question the owner actually asks: "for the way
 * I use this model, which provider would have cost me less?" That is not answered
 * by comparing list prices. A provider with a cheap prompt price and an expensive
 * cache-read price loses to a pricier one for a workload that is 90% cache reads.
 *
 * So the comparison works on a PROFILE - the observed token mix - not on a single
 * number. Everything here is pure: token counts in, picodollars out, no I/O, so
 * the ranking is reproducible and testable.
 */
import { estimateCost, priceCard } from './pricing.js'

/**
 * Aggregate token counts into a usage profile.
 *
 * The profile is the share of each token category, which is what makes a cost
 * comparison portable across providers: it says "of my prompt tokens, 70% came
 * from cache", and that ratio is what a different provider would be billed on.
 *
 * Reasoning tokens are tracked for reporting only. They are already inside
 * `output` per OpenRouter's accounting, so they are never added to any sum.
 *
 * @param {object[]} records - usage records with token counts.
 * @returns {object} the profile.
 */
export function buildProfile(records) {
  const totals = { input: 0n, cacheRead: 0n, cacheWrite: 0n, output: 0n, reasoning: 0n }
  let requests = 0
  let costPico = 0n
  let costKnown = true
  let contextMax = 0
  let contextSum = 0
  let contextKnown = 0

  for (const record of records) {
    requests += 1
    for (const field of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) {
      const value = record?.[field]
      if (value === null || value === undefined) continue
      const count = BigInt(Math.max(0, Math.trunc(Number(value))))
      totals[field] += count
    }
    if (typeof record?.costPico === 'bigint') costPico += record.costPico
    else if (record?.costPico === null) costKnown = false
    if (Number.isFinite(record?.contextTokens)) {
      const value = Number(record.contextTokens)
      contextMax = Math.max(contextMax, value)
      contextSum += value
      contextKnown += 1
    }
  }

  const promptTotal = totals.input + totals.cacheRead + totals.cacheWrite
  const billable = promptTotal + totals.output
  const cacheReadShare = promptTotal === 0n ? 0 : Number(totals.cacheRead) / Number(promptTotal)

  return {
    requests,
    totals,
    promptTotal,
    billableTotal: billable,
    cacheReadShare,
    // Reported, never added: reasoning is a subset of output.
    reasoningShareOfOutput: totals.output === 0n ? 0 : Number(totals.reasoning) / Number(totals.output),
    context: {
      max: contextKnown === 0 ? null : contextMax,
      mean: contextKnown === 0 ? null : Math.round(contextSum / contextKnown),
      samples: contextKnown,
    },
    actual: costKnown ? costPico : null,
  }
}

/**
 * The three cache scenarios the optimiser reports.
 *
 * Why three: a provider switch usually loses the warm cache, so quoting the
 * observed (hot) number alone overstates the saving. Cold is the pessimistic
 * bound, expected is the observed mix, warm is the optimistic bound. Presenting
 * all three is the difference between advice and a sales pitch.
 */
export const CACHE_SCENARIOS = Object.freeze(['cold', 'expected', 'warm'])

/**
 * Rescale a profile's prompt tokens for a cache scenario.
 *
 * cold:     every prompt token is uncached input, nothing reads or writes cache.
 * expected: the observed mix.
 * warm:     observed cache reads kept, but cache writes are dropped, on the
 *           grounds that a warm cache does not need re-priming.
 *
 * The total prompt volume is preserved in every scenario, so the three results
 * are comparable: they differ in how those tokens are billed, not in how many
 * there are.
 *
 * @param {object} profile - from {@link buildProfile}.
 * @param {'cold'|'expected'|'warm'} scenario - which scenario.
 * @returns {object} token counts ready for {@link estimateCost}.
 */
export function scenarioTokens(profile, scenario) {
  const totals = profile.totals
  const promptTotal = profile.promptTotal
  const output = Number(totals.output)
  if (scenario === 'cold') {
    return { input: Number(promptTotal), cacheRead: 0, cacheWrite: 0, output }
  }
  if (scenario === 'warm') {
    // Keep the observed reads, and treat what was written as plain input.
    return {
      input: Number(totals.input) + Number(totals.cacheWrite),
      cacheRead: Number(totals.cacheRead),
      cacheWrite: 0,
      output,
    }
  }
  return {
    input: Number(totals.input),
    cacheRead: Number(totals.cacheRead),
    cacheWrite: Number(totals.cacheWrite),
    output,
  }
}

/**
 * Per-request price, when the provider charges one.
 *
 * Separated because it is a flat fee, not a token rate, so folding it into the
 * per-token arithmetic would make the "cost per million" figure meaningless.
 *
 * @param {object} card - from priceCard.
 * @param {number} requests - request count.
 * @returns {bigint} picodollars from request fees.
 */
export function requestFees(card, requests) {
  if (!card || card.request === null || requests <= 0) return 0n
  return card.request * BigInt(requests)
}

/**
 * Cost a profile against one endpoint under one cache scenario.
 *
 * @param {object} profile - from {@link buildProfile}.
 * @param {object} endpoint - an endpoint from /models/{a}/{b}/endpoints.
 * @param {'cold'|'expected'|'warm'} [scenario] - cache assumption.
 * @returns {{ pico: bigint | null, complete: boolean }} cost and whether every
 *   needed price was known.
 */
export function costForEndpoint(profile, endpoint, scenario = 'expected') {
  const card = priceCard(endpoint?.pricing)
  if (!card || profile.requests === 0) return { pico: null, complete: false }
  const tokens = scenarioTokens(profile, scenario)
  const tokenCost = estimateCost(tokens, card, { assumeMissingZero: true })
  if (tokenCost === null) return { pico: null, complete: false }
  // A used category with no price makes the figure a lower bound, and the caller
  // must be able to say so rather than present it as exact.
  const complete = ['input', 'cacheRead', 'cacheWrite', 'output'].every(field => {
    if (Number(tokens[field] ?? 0) === 0) return true
    return card[field] !== null
  })
  return { pico: tokenCost + requestFees(card, profile.requests), complete }
}

/**
 * Hard filters that must run BEFORE ranking.
 *
 * A cheap endpoint that cannot serve the workload is not a saving; it is an
 * outage. Each filter returns a reason string so the UI can explain an exclusion
 * instead of silently hiding a provider.
 *
 * @param {object} endpoint - candidate endpoint.
 * @param {object} requirements - what the workload needs.
 * @param {number} requirements.contextTokens - peak observed context.
 * @param {number} [requirements.reserveTokens] - headroom for the reply.
 * @param {string[]} [requirements.requiredParameters] - e.g. ["tools"].
 * @param {string[]} [requirements.blocklist] - provider names or slugs to drop.
 * @param {string[]} [requirements.allowlist] - when set, only these are kept.
 * @param {number} [requirements.maxPromptPricePico] - price ceiling per token.
 * @returns {string | null} a reason for exclusion, or null when acceptable.
 */
export function exclusionReason(endpoint, requirements) {
  const name = endpoint?.provider_name ?? endpoint?.name ?? '(unnamed)'
  const contextNeeded = (requirements.contextTokens ?? 0) + (requirements.reserveTokens ?? 0)

  if (Number.isFinite(endpoint?.context_length) && contextNeeded > endpoint.context_length) {
    return `${name}: context ${endpoint.context_length} < needed ${contextNeeded}`
  }

  const required = requirements.requiredParameters ?? []
  if (required.length > 0) {
    const supported = new Set(endpoint?.supported_parameters ?? [])
    const missing = required.filter(parameter => !supported.has(parameter))
    if (missing.length > 0) return `${name}: missing ${missing.join(', ')}`
  }

  // status 0 is healthy in the API's own encoding; a negative status means the
  // provider is reporting a problem, which no price should override.
  if (typeof endpoint?.status === 'number' && endpoint.status < 0) {
    return `${name}: provider reports status ${endpoint.status}`
  }

  const identifiers = [endpoint?.provider_name, endpoint?.tag]
    .filter(value => typeof value === 'string')
    .map(value => value.toLowerCase())
  const blocked = (requirements.blocklist ?? []).map(value => String(value).toLowerCase())
  if (identifiers.some(id => blocked.includes(id))) return `${name}: blocked by policy`

  const allowed = (requirements.allowlist ?? []).map(value => String(value).toLowerCase())
  if (allowed.length > 0 && !identifiers.some(id => allowed.includes(id))) {
    return `${name}: not in allowlist`
  }

  const ceiling = requirements.maxPromptPricePico
  if (typeof ceiling === 'bigint') {
    const card = priceCard(endpoint?.pricing)
    if (card?.input !== null && card !== null && card.input > ceiling) {
      return `${name}: prompt price above ceiling`
    }
  }

  return null
}

/**
 * Rank endpoints by expected cost for this profile.
 *
 * Returns both the ranked list and the excluded one, because an optimiser that
 * hides its rejections cannot be audited by the person paying the bill.
 *
 * @param {object} profile - from {@link buildProfile}.
 * @param {object[]} endpoints - candidates.
 * @param {object} requirements - see {@link exclusionReason}.
 * @param {'cold'|'expected'|'warm'} [scenario] - cache assumption for ranking.
 * @returns {{ ranked: object[], excluded: object[] }} the comparison.
 */
export function rankEndpoints(profile, endpoints, requirements = {}, scenario = 'expected') {
  const ranked = []
  const excluded = []

  for (const endpoint of endpoints ?? []) {
    const reason = exclusionReason(endpoint, requirements)
    if (reason !== null) {
      excluded.push({ endpoint, reason })
      continue
    }
    const { pico, complete } = costForEndpoint(profile, endpoint, scenario)
    if (pico === null) {
      excluded.push({ endpoint, reason: 'no usable price' })
      continue
    }
    ranked.push({
      endpoint,
      pico,
      complete,
      // Savings are only meaningful against a known baseline.
      deltaPico: profile.actual === null ? null : pico - profile.actual,
      savingPico: profile.actual === null ? null : profile.actual - pico,
    })
  }

  ranked.sort((left, right) => (left.pico < right.pico ? -1 : left.pico > right.pico ? 1 : 0))
  return { ranked, excluded }
}

/**
 * Build an ordered fallback chain from a ranked list.
 *
 * Two deliberate rules:
 *   - the chain never leaves the model. Substituting a different model changes
 *     tokenisation and quality, which is a product decision, not a cost one.
 *   - duplicate provider names collapse, so a chain does not list four endpoints
 *     of one provider and call it redundancy.
 *
 * @param {object[]} ranked - output of {@link rankEndpoints}.
 * @param {number} [size] - how many entries to keep.
 * @returns {object[]} the chain, primary first.
 */
export function buildFallbackChain(ranked, size = 3) {
  const chain = []
  const seen = new Set()
  for (const entry of ranked) {
    const key = String(entry.endpoint?.provider_name ?? entry.endpoint?.tag ?? '').toLowerCase()
    if (key !== '' && seen.has(key)) continue
    if (key !== '') seen.add(key)
    chain.push(entry)
    if (chain.length >= Math.max(1, size)) break
  }
  return chain
}

/**
 * Decide whether a re-ranking is worth acting on.
 *
 * Without hysteresis a tool like this flaps: prices move by fractions of a percent
 * and it would rewrite a preset every scan, repeatedly throwing away a warm cache.
 * Three independent brakes are applied, and all must be satisfied.
 *
 * @param {object} args
 * @param {bigint | null} args.currentPico - cost with the provider in use now.
 * @param {bigint | null} args.proposedPico - cost with the best candidate.
 * @param {number} args.sampleSize - requests the profile is based on.
 * @param {number} [args.minSavingShare] - minimum relative saving, e.g. 0.05.
 * @param {number} [args.minSampleSize] - minimum requests before trusting a result.
 * @returns {{ switch: boolean, reason: string, savingShare: number | null }} the verdict.
 */
export function shouldSwitchProvider({
  currentPico, proposedPico, sampleSize,
  minSavingShare = 0.05, minSampleSize = 50,
}) {
  if (currentPico === null || proposedPico === null) {
    return { switch: false, reason: 'cost unknown for one side', savingShare: null }
  }
  if (currentPico === 0n) {
    return { switch: false, reason: 'current cost is zero', savingShare: null }
  }
  if (sampleSize < minSampleSize) {
    return { switch: false, reason: `only ${sampleSize} requests, need ${minSampleSize}`, savingShare: null }
  }
  if (proposedPico >= currentPico) {
    return { switch: false, reason: 'no cheaper candidate', savingShare: 0 }
  }
  // Integer ratio to avoid a float decision on money.
  const savingShare = Number(currentPico - proposedPico) / Number(currentPico)
  if (savingShare < minSavingShare) {
    return {
      switch: false,
      reason: `saving ${(savingShare * 100).toFixed(1)}% below ${(minSavingShare * 100).toFixed(0)}% threshold`,
      savingShare,
    }
  }
  return { switch: true, reason: `saving ${(savingShare * 100).toFixed(1)}%`, savingShare }
}
