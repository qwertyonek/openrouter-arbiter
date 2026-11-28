/**
 * Change history: provider prices and preset pipelines.
 *
 * Two separate questions, both answered by diffing successive observations:
 *
 * 1. DID A PROVIDER CHANGE ITS PRICE? Prices are public per-endpoint, so this is
 *    fully observable: snapshot them, compare with the previous snapshot, report
 *    every endpoint whose price moved. This is the one that costs money silently -
 *    a provider can triple a cache-read price overnight and nothing in the UI would
 *    say so.
 *
 * 2. DID THE PRESET PIPELINE CHANGE? Only partly observable. A real GET /presets
 *    row carries `designated_version_id` and `updated_at` but NO config, and
 *    GET /presets/{id} returns 404 (verified 2026-11-28). So this module records
 *    WHEN the designated version changed and WHICH version it moved to. It cannot
 *    say what changed inside, and it does not pretend to: `contentKnown` is false
 *    on every transition.
 *
 * Both are pure functions over two snapshots, so they are tested without network.
 */

/** A price change below this relative size is noise, not a signal. */
export const DEFAULT_PRICE_THRESHOLD = 0.001

/** Fields on an endpoint that carry money. Compared independently. */
export const PRICE_FIELDS = Object.freeze(['prompt', 'completion', 'input_cache_read', 'input_cache_write'])

/**
 * Extract a comparable price fingerprint from one endpoint.
 *
 * Prices are kept as the raw strings the API sent. Comparing them as strings is
 * exact and avoids a float round-trip; "0.00000015" and "0.00000016" differ
 * obviously and neither is ever parsed.
 *
 * @param {object} endpoint - an endpoint row.
 * @returns {object} { provider, tag, prices } with prices as strings or null.
 */
export function priceFingerprint(endpoint) {
  const pricing = endpoint?.pricing ?? {}
  const prices = {}
  for (const field of PRICE_FIELDS) {
    const raw = pricing[field]
    prices[field] = typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : null
  }
  return {
    provider: endpoint?.provider_name ?? null,
    tag: endpoint?.tag ?? null,
    prices,
  }
}

/**
 * Stable key for one endpoint across snapshots.
 *
 * The tag is the provider's own identifier for the variant (fp4, fp8, a service
 * tier); the provider name alone collapses genuinely different offerings.
 *
 * @param {object} endpoint - an endpoint row.
 * @returns {string} the key.
 */
export function endpointKey(endpoint) {
  const provider = endpoint?.provider_name ?? 'unknown'
  const tag = endpoint?.tag ?? ''
  return `${provider}::${tag}`
}

/**
 * Build a snapshot of every endpoint price for one model.
 *
 * @param {string} modelId - the model these endpoints belong to.
 * @param {object[]} endpoints - endpoint rows.
 * @param {number} [at] - observation time; defaults to now.
 * @returns {object} the snapshot.
 */
export function buildPriceSnapshot(modelId, endpoints, at = Date.now()) {
  const entries = {}
  for (const endpoint of endpoints ?? []) {
    const key = endpointKey(endpoint)
    entries[key] = priceFingerprint(endpoint)
  }
  return { model: modelId, at, entries }
}

/**
 * Convert a price string to picodollars for a numeric threshold test.
 *
 * Returns null for anything unparseable or negative, matching the rule elsewhere
 * in this plugin: a sentinel is not a price.
 */
function priceToPico(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (!match) return null
  const [, whole, fraction = ''] = match
  const padded = (fraction + '0'.repeat(12)).slice(0, 12)
  return BigInt(whole) * 1_000_000_000_000n + BigInt(padded)
}

/** Relative change between two picodollar amounts, as a float for thresholding. */
function relativeChange(before, after) {
  if (before === null || after === null) return null
  if (before === 0n) return after === 0n ? 0 : 1
  const delta = after - before
  // Scale to a float only for the comparison; the exact values stay in the report.
  return Number(delta * 1_000_000n / before) / 1_000_000
}

/**
 * Diff two price snapshots for one model.
 *
 * Reports a change when any money field differs by more than the threshold, plus
 * endpoints that appeared or disappeared - a provider leaving is as important as
 * one repricing, because it silently removes a fallback option.
 *
 * @param {object} args
 * @param {object} args.before - earlier snapshot, or null for the first observation.
 * @param {object} args.after - current snapshot.
 * @param {number} [args.threshold] - relative change below which it is ignored.
 * @returns {object} the diff.
 */
export function diffPriceSnapshots({ before, after, threshold = DEFAULT_PRICE_THRESHOLD }) {
  const result = {
    model: after?.model ?? before?.model ?? null,
    from: before?.at ?? null,
    to: after?.at ?? null,
    changes: [],
    added: [],
    removed: [],
    firstObservation: before === null || before === undefined,
  }
  if (!result.firstObservation && before.model !== after.model) {
    // Guard against comparing two different models, which would produce nonsense.
    return { ...result, error: 'snapshots describe different models' }
  }

  const beforeEntries = before?.entries ?? {}
  const afterEntries = after?.entries ?? {}

  for (const [key, now] of Object.entries(afterEntries)) {
    const then = beforeEntries[key]
    if (then === undefined) {
      if (!result.firstObservation) result.added.push({ key, provider: now.provider, tag: now.tag })
      continue
    }
    const fields = []
    for (const field of PRICE_FIELDS) {
      const from = then.prices[field]
      const to = now.prices[field]
      if (from === to) continue
      const beforePico = priceToPico(from)
      const afterPico = priceToPico(to)
      const relative = relativeChange(beforePico, afterPico)
      // An unparseable price on either side is always worth reporting: it means the
      // API changed shape or a sentinel appeared.
      const significant = relative === null || Math.abs(relative) >= threshold
      if (!significant) continue
      fields.push({ field, from, to, relative })
    }
    if (fields.length > 0) {
      result.changes.push({ key, provider: now.provider, tag: now.tag, fields })
    }
  }

  for (const [key, then] of Object.entries(beforeEntries)) {
    if (afterEntries[key] === undefined && !result.firstObservation) {
      result.removed.push({ key, provider: then.provider, tag: then.tag })
    }
  }

  result.totalChanges = result.changes.length + result.added.length + result.removed.length
  return result
}

/**
 * Record a preset pipeline transition.
 *
 * OpenRouter exposes no config on the list endpoint and no detail endpoint (404),
 * so the observable facts are: which version is designated, and when the row was
 * last updated. A transition here means "the designated version changed", which is
 * exactly when the pipeline changed - just not what changed.
 *
 * @param {object} args
 * @param {object|null} args.before - previous observation, or null.
 * @param {object} args.after - current observation { slug, version, updatedAt, status }.
 * @returns {object} the transition, with `changed` false when nothing moved.
 */
export function diffPreset({ before, after }) {
  if (!after) return { changed: false, reason: 'no current observation' }
  if (!before) {
    return {
      changed: false,
      firstObservation: true,
      slug: after.slug,
      version: after.version,
      contentKnown: false,
      note: 'First observation. Later polls will report when the designated version changes.',
    }
  }
  if (before.version === after.version && before.status === after.status) {
    return { changed: false, slug: after.slug, version: after.version }
  }
  const parts = []
  if (before.version !== after.version) parts.push('designated version changed')
  if (before.status !== after.status) parts.push(`status ${before.status} -> ${after.status}`)
  return {
    changed: true,
    slug: after.slug,
    from: { version: before.version, status: before.status, updatedAt: before.updatedAt },
    to: { version: after.version, status: after.status, updatedAt: after.updatedAt },
    summary: parts.join('; '),
    // Stated on every transition so a reader cannot assume the panel knows more.
    contentKnown: false,
    note: 'Version numbers moved. Compare version configs to see what changed.',
  }
}
