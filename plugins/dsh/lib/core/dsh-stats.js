/**
 * Token statistics from the Harness itself, not from OpenRouter.
 *
 * Why this exists: OpenRouter's /activity describes what was BILLED. It does not
 * describe what the Harness actually sent and received, and those differ in ways
 * that matter:
 *
 * - OpenRouter reports per-model-per-day aggregates, losing the per-request shape
 *   that tells you whether caching is working.
 * - OpenRouter only sees calls that reached it. A local model, a retry that failed
 *   before dispatch, or a compaction step is invisible there.
 * - OpenRouter cannot say how tokens split between uncached input, cache reads and
 *   cache writes for a given session.
 *
 * The Harness session log has all of it: every model call records a TokenUsage,
 * whose counts are DISJOINT by contract (llm/src/types.ts):
 *
 *   inputTokens       uncached input only
 *   outputTokens      completion tokens
 *   cacheReadTokens   cached input that HIT (optional)
 *   cacheWriteTokens  input written to cache (optional)
 *   reasoningTokens   reasoning share of output (optional)
 *   totalTokens       provider total when available
 *
 * Billed input = inputTokens + cacheReadTokens + cacheWriteTokens. Reading
 * totalTokens as the prompt count instead is the classic mistake: it double-counts
 * cache reads that the provider already folded in.
 */

/** Fields a Harness usage record may carry, in the order they are summed. */
export const USAGE_FIELDS = Object.freeze([
  'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens',
])

/**
 * Read one TokenUsage object defensively.
 *
 * A malformed or partial usage is common in practice: a provider omits the cache
 * fields, an aborted call has no output count. Each field is validated
 * independently, and an unknown field stays null rather than becoming 0, because
 * "no cache reads reported" and "zero cache reads" lead to different conclusions.
 *
 * @param {unknown} usage - a TokenUsage-shaped value from a session event.
 * @returns {object | null} the normalised usage, or null when it carries nothing.
 */
/**
 * Map a ledger record onto the TokenUsage names.
 *
 * The plugin ledger stores input/output/cacheRead/cacheWrite flat, while the
 * Harness names them inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens.
 * Both shapes reach this module. A missing translation is why the Tokens panel
 * first reported zero while the ledger plainly held numbers.
 *
 * @param {object} record - a flat ledger record.
 * @returns {object | null} a TokenUsage-shaped object, or null.
 */
export function usageFromRecord(record) {
  if (!record || typeof record !== 'object') return null
  const mapped = {
    inputTokens: record.input,
    outputTokens: record.output,
    cacheReadTokens: record.cacheRead,
    cacheWriteTokens: record.cacheWrite,
    reasoningTokens: record.reasoning,
  }
  const any = Object.values(mapped).some((value) => typeof value === 'number')
  return any ? mapped : null
}
export function readUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const out = {}
  let any = false
  for (const field of USAGE_FIELDS) {
    const value = usage[field]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[field] = Math.trunc(value)
      any = true
    } else {
      out[field] = null
    }
  }
  return any ? out : null
}

/**
 * Billed input for one call.
 *
 * The three input categories are disjoint, so this is a plain sum - never a
 * subtraction and never totalTokens.
 *
 * @param {object} usage - normalised usage.
 * @returns {number | null} billed input tokens, or null when nothing is known.
 */
export function billedInput(usage) {
  if (!usage) return null
  const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
  const known = parts.filter(part => part !== null && part !== undefined)
  if (known.length === 0) return null
  return known.reduce((total, part) => total + part, 0)
}

/**
 * Total tokens attributable to one call.
 *
 * Prompt plus completion. Reasoning is NOT added: reasoning tokens are reported
 * inside output by every provider that reports them at all, so adding them would
 * double-count.
 *
 * @param {object} usage - normalised usage.
 * @returns {number | null} the total, or null.
 */
export function totalTokens(usage) {
  const prompt = billedInput(usage)
  const completion = usage?.outputTokens ?? null
  if (prompt === null && completion === null) return null
  return (prompt ?? 0) + (completion ?? 0)
}

/**
 * Accumulate usage from a list of records.
 *
 * Returns a total per category plus a count of records that lacked each, so a
 * report can say "cache reads: unknown for 3 of 40 calls" instead of silently
 * under-reporting. That distinction is the whole reason this is not a plain reduce.
 *
 * @param {object[]} records - objects each carrying a `usage` field.
 * @returns {object} the aggregate.
 */
export function accumulateUsage(records) {
  const totals = {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  }
  const missing = {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  }

  for (const record of records ?? []) {
    const usage = readUsage(record?.usage) ?? readUsage(usageFromRecord(record))
    if (usage === null) continue
    totals.calls += 1
    for (const field of USAGE_FIELDS) {
      if (usage[field] === null) missing[field] += 1
      else totals[field] += usage[field]
    }
  }

  return {
    ...totals,
    missing,
    billedInput: totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens,
    total: totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.outputTokens,
  }
}

/**
 * Cache effectiveness for an accumulated usage.
 *
 * A cache hit rate is the single most useful number for judging whether the token
 * mix is healthy: a workload at 95% cache reads costs a fraction of the same
 * workload at 0%, and no list price shows that.
 *
 * Returns null rather than 0 when nothing is known, so a report cannot read
 * "cache is useless" from missing data.
 *
 * @param {object} totals - output of {@link accumulateUsage}.
 * @returns {number | null} cache reads as a share of all input.
 */
export function cacheHitShare(totals) {
  const input = totals?.inputTokens ?? 0
  const read = totals?.cacheReadTokens ?? 0
  const write = totals?.cacheWriteTokens ?? 0
  const all = input + read + write
  if (all === 0) return null
  return read / all
}

/**
 * Provider usefulness from Harness token data.
 *
 * "Useful" here is deliberately about TOKENS, not price: a provider that answers
 * with fewer completion tokens for the same work is doing better, and one that
 * forces full re-reads because it never caches is doing worse. Price is applied
 * afterwards, separately, by the optimizer - mixing the two here would make this
 * figure change whenever a price moved, which is not a property of the provider.
 *
 * @param {object[]} rows - one row per provider: { provider, totals }.
 * @returns {object[]} rows annotated with cacheHitShare and outputShare.
 */
export function providerUsefulness(rows) {
  return (rows ?? []).map((row) => {
    const totals = row?.totals ?? row
    const total = totals?.total ?? 0
    return {
      provider: row?.provider ?? null,
      calls: totals?.calls ?? 0,
      total,
      billedInput: totals?.billedInput ?? 0,
      cacheHitShare: cacheHitShare(totals),
      // Share of tokens that were output. A high value means the provider is
      // spending tokens on generation rather than re-reading context.
      outputShare: total === 0 ? null : (totals?.outputTokens ?? 0) / total,
    }
  }).sort((left, right) => right.total - left.total)
}

/**
 * Model usefulness from Harness token data.
 *
 * The question this answers: for the work this Harness actually does, which model
 * moves the fewest tokens to get it done? Two things make a model expensive in
 * tokens, and neither is visible in a price list:
 *
 * - It never caches, so every turn re-reads the whole context.
 * - It generates long completions, so output dominates.
 *
 * Both are properties of the model-on-this-workload, measured from our own records,
 * not of the model in the abstract. A model that is efficient here may be wasteful
 * on a different mix, which is why this is computed from the ledger rather than
 * published as a constant.
 *
 * @param {object[]} rows - { model, totals } per model.
 * @returns {object[]} rows with cache and output shares, most tokens first.
 */
export function modelUsefulness(rows) {
  return (rows ?? []).map((row) => {
    const totals = row?.totals ?? row
    const total = totals?.total ?? 0
    const calls = totals?.calls ?? 0
    return {
      model: row?.model ?? null,
      calls,
      total,
      billedInput: totals?.billedInput ?? 0,
      outputTokens: totals?.outputTokens ?? 0,
      cacheHitShare: cacheHitShare(totals),
      outputShare: total === 0 ? null : (totals?.outputTokens ?? 0) / total,
      // Tokens per call: the figure to compare across models with different
      // call counts. A model used once for a huge job looks expensive in total
      // and cheap per call, and only the second number is a property of the model.
      tokensPerCall: calls === 0 ? null : total / calls,
    }
  }).sort((left, right) => right.total - left.total)
}
/**
 * Group records by a field and accumulate each group.
 *
 * @param {object[]} records - records with a usage and a grouping field.
 * @param {(record: object) => string | null} keyOf - grouping key.
 * @returns {Map<string, object>} totals per key, with the key '(unknown)' for nulls.
 */
export function groupUsage(records, keyOf) {
  const groups = new Map()
  for (const record of records ?? []) {
    const key = keyOf(record) ?? '(unknown)'
    let bucket = groups.get(key)
    if (!bucket) {
      bucket = []
      groups.set(key, bucket)
    }
    bucket.push(record)
  }
  const out = new Map()
  for (const [key, bucket] of groups) out.set(key, accumulateUsage(bucket))
  return out
}
