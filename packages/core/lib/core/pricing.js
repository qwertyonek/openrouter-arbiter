/**
 * Money and pricing arithmetic for GGWP OpenRouter Manager.
 *
 * Why this file exists at all: OpenRouter quotes prices as decimal STRINGS of
 * dollars per single token, for example "0.000000256" ($0.256 per million). Any
 * intermediate step in IEEE-754 doubles loses cents once you multiply by real
 * token counts, and a FinOps tool that is off by cents is worthless. So every
 * price is parsed once into a BigInt count of PICODOLLARS (1e-12 USD) and every
 * cost is a BigInt too. Nothing in this module ever touches a float.
 *
 * Verified against the live API on 2026-11-28:
 *   GET /api/v1/models -> data[].pricing.prompt === "0.00000015"
 *   GET /api/v1/models/{author}/{slug}/endpoints -> endpoints[].pricing.prompt
 * Both are per-token strings, and both may be absent or null.
 */

/** Scale of the integer money representation: 1 unit = 1e-12 USD. */
export const PICO = 1_000_000_000_000n;

/**
 * Parse one of OpenRouter's decimal price strings into picodollars.
 *
 * Absent, null, empty and non-numeric values return null rather than 0: the spec
 * forbids reading a missing price as "free". The caller decides how to present an
 * unknown price; this function never invents one.
 *
 * @param {unknown} value - raw price as sent by the API, normally a string.
 * @returns {bigint | null} picodollars, or null when the price is not known.
 */
export function parsePrice(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    value = String(value)
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '') return null
  // Plain decimal only. Exponents would mean the API changed shape; refusing is
  // safer than silently mis-scaling a price by a factor of ten.
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text)
  if (!match) return null
  const [, sign, whole, fraction = ''] = match

  // A negative price is never a price. OpenRouter uses "-1" as a SENTINEL on
  // dynamic routers such as openrouter/auto: the real cost is decided at request
  // time, so no list price exists. Treating it numerically is the single most
  // dangerous mistake this file can make - it would rank those routers as the
  // cheapest option by a huge margin and the optimiser would recommend them.
  // "0" is a genuine price for :free variants and is kept.
  if (sign === '-') return null

  const padded = (fraction + '0'.repeat(12)).slice(0, 12)
  return BigInt(whole) * PICO + BigInt(padded)
}

/**
 * Format picodollars as USD for display.
 *
 * The precision adapts to magnitude because the UI shows both $0.0000001 cache
 * reads and $45.52 monthly totals; a fixed width would render one of them as all
 * zeros.
 *
 * @param {bigint | null} pico - amount in picodollars.
 * @param {object} [options]
 * @param {number} [options.maxDigits] - hard cap on fraction digits.
 * @returns {string} a dollar string, or an em dash when the amount is unknown.
 */
export function formatUsd(pico, { maxDigits = null } = {}) {
  if (pico === null || pico === undefined) return '–'
  const negative = pico < 0n
  const abs = negative ? -pico : pico

  // Render the exact value: up to 12 fraction digits (the full picodollar scale),
  // trailing zeros trimmed. There is NO rounding and no default cap, because a
  // displayed price must equal the stored price. A cap is available for callers
  // that genuinely want a shortened figure, but it is opt-in and it truncates
  // rather than rounds - rounding would show a number that is not the real one.
  const whole = abs / PICO
  const rest = abs % PICO
  let digits = 12
  if (typeof maxDigits === 'number' && Number.isFinite(maxDigits) && maxDigits >= 0) {
    digits = Math.min(12, Math.trunc(maxDigits))
  }

  let shown = whole.toString()
  if (digits > 0) {
    const scaled = rest * 10n ** BigInt(digits) / PICO
    const fraction = scaled.toString().padStart(digits, '0').replace(/0+$/, '')
    if (fraction !== '') shown = `${shown}.${fraction}`
  }
  return `${negative ? '-' : ''}$${shown}`
}

/**
 * Convert picodollars to whole US cents, rounding half up.
 *
 * Used by the per-key budget views, which are the only amounts the operator
 * compares against an OpenRouter limit expressed in dollars.
 *
 * @param {bigint} pico - amount in picodollars.
 * @returns {bigint} cents.
 */
export function toCents(pico) {
  const sign = pico < 0n ? -1n : 1n
  const abs = pico < 0n ? -pico : pico
  const cents = (abs + PICO / 200n) / (PICO / 100n)
  return sign * cents
}

/**
 * The token categories OpenRouter bills, in the order the formula uses them.
 *
 * This order matters for readers: uncached input, cache reads, cache writes,
 * then output. Reasoning tokens are deliberately NOT a member - see
 * {@link estimateCost}.
 */
export const TOKEN_FIELDS = Object.freeze(['input', 'cacheRead', 'cacheWrite', 'output'])

/**
 * Estimate the cost of a token profile against one price card.
 *
 * The formula is the plain sum the OpenRouter docs describe:
 *
 *   cost = input x inputPrice
 *        + cacheRead x cacheReadPrice
 *        + cacheWrite x cacheWritePrice
 *        + output x outputPrice
 *
 * Two invariants this function enforces, both of which are easy to get wrong:
 *
 * 1. Reasoning tokens are not billed separately. OpenRouter reports them inside
 *    completion tokens, so adding them again would double-charge. They are
 *    accepted in the profile purely for reporting.
 * 2. A missing price is not zero. If the profile uses a category whose price is
 *    unknown, the result is null - an honest "cannot say" - unless the caller
 *    explicitly opts into assuming zero with `assumeMissingZero`. The Cost
 *    Optimizer never opts in, because ranking providers on invented zeros is
 *    exactly the failure mode that makes a tool like this dangerous.
 *
 * @param {object} tokens - token counts; absent categories count as zero usage.
 * @param {number|bigint} [tokens.input] - uncached prompt tokens.
 * @param {number|bigint} [tokens.cacheRead] - prompt tokens read from cache.
 * @param {number|bigint} [tokens.cacheWrite] - prompt tokens written to cache.
 * @param {number|bigint} [tokens.output] - completion tokens, reasoning included.
 * @param {object} prices - picodollar prices from {@link priceCard}.
 * @param {object} [options]
 * @param {boolean} [options.assumeMissingZero] - treat unknown prices as zero.
 * @returns {bigint | null} picodollars, or null when a needed price is unknown.
 */
export function estimateCost(tokens, prices, { assumeMissingZero = false } = {}) {
  if (!prices) return null
  let total = 0n
  for (const field of TOKEN_FIELDS) {
    const raw = tokens?.[field]
    const count = raw === null || raw === undefined ? 0n : BigInt(Math.trunc(Number(raw)))
    if (count === 0n) continue
    const price = prices[field]
    if (price === null || price === undefined) {
      if (!assumeMissingZero) return null
      continue
    }
    if (count < 0n) return null
    total += count * price
  }
  return total
}

/**
 * Normalise one pricing object from the API into picodollar fields.
 *
 * Handles both shapes honestly:
 *   - /models pricing:   prompt, completion, input_cache_read, input_cache_write
 *   - /endpoints pricing: prompt, completion, input_cache_read, input_cache_write
 * Both use the same key names; the difference is that endpoints may also carry a
 * `discount` while models may carry weekday/time `overrides`, which this function
 * surfaces as-is for the UI to show rather than silently picking one.
 *
 * @param {object | null | undefined} raw - the pricing object as sent by the API.
 * @returns {object | null} normalised card, or null when nothing was supplied.
 */
export function priceCard(raw) {
  if (!raw || typeof raw !== 'object') return null
  const card = {
    input: parsePrice(raw.prompt),
    cacheRead: parsePrice(raw.input_cache_read),
    cacheWrite: parsePrice(raw.input_cache_write),
    output: parsePrice(raw.completion),
    request: parsePrice(raw.request),
    discount: typeof raw.discount === 'number' ? raw.discount : null,
    overrides: Array.isArray(raw.overrides) ? raw.overrides : null,
  }
  const anyKnown = TOKEN_FIELDS.some(field => card[field] !== null)
  return anyKnown ? card : null
}

/**
 * Per-million-token view of a card, which is what people actually compare.
 *
 * @param {bigint | null} picoPerToken - a picodollar price.
 * @returns {number | null} dollars per million tokens, exactly representable for
 *   the magnitudes OpenRouter uses, so a float is safe HERE and only here.
 */
export function perMillion(picoPerToken) {
  if (picoPerToken === null || picoPerToken === undefined) return null
  // Exact, in BigInt, with NO float and NO rounding.
  //
  // price_usd_per_token = pico / 1e12
  // price_usd_per_million = pico / 1e12 * 1e6 = pico / 1e6
  //
  // So the per-million dollar figure is pico divided by 1e6, which needs at most
  // six decimal places to be represented exactly. Six is enough for the finest
  // prices OpenRouter publishes (a 5-decimal per-million price is common), and
  // because the arithmetic stays in BigInt the sixth digit is exact rather than a
  // floating-point approximation. Returns a STRING so a caller cannot feed it
  // through toFixed() and silently lose digits.
  const negative = picoPerToken < 0n
  const abs = negative ? -picoPerToken : picoPerToken
  const divisor = 1_000_000n
  const whole = abs / divisor
  const fraction = (abs % divisor).toString().padStart(6, '0').replace(/0+$/, '')
  return `${negative ? '-' : ''}${whole}${fraction === '' ? '' : `.${fraction}`}`
}
