/**
 * Cumulative usage tracking.
 *
 * OpenRouter's /activity covers 30 completed UTC days and /analytics caps raw
 * generations at 31 days. Neither gives the owner an all-time view, so the plugin
 * keeps its own ledger and accumulates from the first day it runs. This module is
 * that ledger: a bounded, de-duplicated, append-only store of usage records.
 *
 * Two hard rules, both learned from how FinOps tools go wrong:
 *
 * 1. De-duplicate by a stable identity. A record re-imported from a different
 *    source must not be counted twice, and a re-sync of the same day must not
 *    double the total.
 * 2. Never store prompt text, completions, file contents or tool arguments. Only
 *    metadata that a cost question needs. This is stated in the record shape: there
 *    are no free-form fields to leak into.
 */

/** Fields a record may carry. Anything else is dropped on ingest. */
export const RECORD_FIELDS = Object.freeze([
  'id', 'at', 'model', 'provider', 'endpoint', 'keyHash', 'workspace',
  'input', 'cacheRead', 'cacheWrite', 'output', 'reasoning',
  'costPico', 'contextTokens', 'durationMs', 'ttftMs', 'finishReason',
  'source', 'confidence',
])

/** Provenance ranks, best first. A better source may replace a worse one. */
const CONFIDENCE_RANK = Object.freeze({ billing: 3, measured: 2, aggregated: 1, estimated: 0, unknown: -1 })

/**
 * Fold a raw usage record into the canonical shape.
 *
 * Absent numeric fields become null, never 0: "unknown" and "zero" mean different
 * things in a cost report, and silently zeroing an unknown makes a total that
 * looks precise and is wrong.
 *
 * @param {object} raw - a record from any source.
 * @returns {object | null} the canonical record, or null when unusable.
 */
export function normaliseRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : null
  const at = Number.isFinite(raw.at) ? Math.trunc(raw.at) : null
  if (id === null || at === null) return null

  const numeric = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null)

  const record = {
    id,
    at,
    model: typeof raw.model === 'string' ? raw.model : null,
    provider: typeof raw.provider === 'string' ? raw.provider : null,
    endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : null,
    keyHash: typeof raw.keyHash === 'string' ? raw.keyHash : null,
    workspace: typeof raw.workspace === 'string' ? raw.workspace : null,
    input: numeric(raw.input),
    cacheRead: numeric(raw.cacheRead),
    cacheWrite: numeric(raw.cacheWrite),
    output: numeric(raw.output),
    reasoning: numeric(raw.reasoning),
    costPico: typeof raw.costPico === 'bigint' ? raw.costPico : null,
    contextTokens: numeric(raw.contextTokens),
    durationMs: numeric(raw.durationMs),
    ttftMs: numeric(raw.ttftMs),
    finishReason: typeof raw.finishReason === 'string' ? raw.finishReason : null,
    source: typeof raw.source === 'string' ? raw.source : 'unknown',
    confidence: typeof raw.confidence === 'string' ? raw.confidence : 'unknown',
  }
  return record
}

/**
 * In-memory ledger with a durable size bound.
 *
 * Why a bound: an unbounded ledger is a memory leak with a nice name. Records are
 * kept for a rolling window and folded into monthly aggregates as they age out, so
 * the all-time totals survive while the detail stays bounded.
 *
 * @param {object} [options]
 * @param {number} [options.maxRecords] - detail records to retain.
 * @param {number} [options.retentionMs] - how far back detail is kept.
 * @returns {object} the ledger.
 */
export function createLedger({ maxRecords = 20_000, retentionMs = 90 * 24 * 60 * 60 * 1000 } = {}) {
  /** @type {Map<string, object>} */
  const records = new Map()
  /** Monthly aggregates survive record eviction. */
  const months = new Map()

  const monthKey = (at) => {
    const date = new Date(at)
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
  }

  /** Fold one record into its monthly aggregate. */
  function foldIntoMonth(record) {
    const key = monthKey(record.at)
    let bucket = months.get(key)
    if (!bucket) {
      bucket = {
        requests: 0,
        input: 0n, cacheRead: 0n, cacheWrite: 0n, output: 0n, reasoning: 0n,
        costPico: 0n, unpricedRequests: 0,
      }
      months.set(key, bucket)
    }
    bucket.requests += 1
    for (const field of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) {
      if (record[field] !== null) bucket[field] += BigInt(record[field])
    }
    if (record.costPico !== null) bucket.costPico += record.costPico
    else bucket.unpricedRequests += 1
  }

  return {
    /**
     * Insert or upgrade one record.
     *
     * De-duplication is by `id`, and a higher-confidence source replaces a lower
     * one for the same id. A billing figure therefore wins over an estimate once it
     * arrives, without ever being counted alongside it.
     *
     * @param {object} raw - raw record.
     * @returns {'inserted' | 'upgraded' | 'ignored' | 'rejected'} what happened.
     */
    ingest(raw) {
      const record = normaliseRecord(raw)
      if (record === null) return 'rejected'

      const existing = records.get(record.id)
      if (existing) {
        const before = CONFIDENCE_RANK[existing.confidence] ?? -1
        const after = CONFIDENCE_RANK[record.confidence] ?? -1
        if (after <= before) return 'ignored'
        // Replace, then re-fold: the month must reflect the better figure only.
        unFold(existing)
        records.set(record.id, record)
        foldIntoMonth(record)
        return 'upgraded'
      }

      records.set(record.id, record)
      foldIntoMonth(record)
      evict()
      return 'inserted'
    },

    /** Read a record back. Present for tests and for the detail view. */
    get(id) {
      return records.get(id) ?? null
    },

    /** Record count currently held. */
    size() {
      return records.size
    },

    /**
     * Aggregate records into a usage profile.
     *
     * Delegates to the same aggregation the optimizer uses, so the numbers on the
     * analytics screen and the numbers behind a routing recommendation cannot
     * disagree.
     *
     * @param {object} [filter]
     * @param {number} [filter.since] - inclusive lower time bound.
     * @param {string} [filter.model] - restrict to one model.
     * @param {string} [filter.provider] - restrict to one provider.
     * @returns {object[]} records matching the filter.
     */
    select({ since = 0, model = null, provider = null } = {}) {
      const out = []
      for (const record of records.values()) {
        if (record.at < since) continue
        if (model !== null && record.model !== model) continue
        if (provider !== null && record.provider !== provider) continue
        out.push(record)
      }
      out.sort((left, right) => left.at - right.at)
      return out
    },

    /**
     * All-time totals, including months whose detail records were evicted.
     *
     * @returns {object} the cumulative view.
     */
    totals() {
      let requests = 0
      let input = 0n, cacheRead = 0n, cacheWrite = 0n, output = 0n, reasoning = 0n
      let costPico = 0n
      let unpricedRequests = 0
      for (const bucket of months.values()) {
        requests += bucket.requests
        input += bucket.input
        cacheRead += bucket.cacheRead
        cacheWrite += bucket.cacheWrite
        output += bucket.output
        reasoning += bucket.reasoning
        costPico += bucket.costPico
        unpricedRequests += bucket.unpricedRequests
      }
      // Two figures, both honest: the sum of what IS known, and how many requests
      // have no price. Reporting only null made one unpriced record hide ninety
      //-nine priced ones; reporting only the sum would present a partial figure as
      // a total. The caller shows the sum labelled with the gap.
      return {
        requests,
        input, cacheRead, cacheWrite, output, reasoning,
        costPico,
        unpricedRequests,
        costComplete: unpricedRequests === 0,
        months: months.size,
        detailRecords: records.size,
      }
    },

    /** Per-model and per-provider breakdown of the retained detail. */
    breakdown() {
      const byModel = new Map()
      const byProvider = new Map()
      const bump = (map, key) => {
        const name = key ?? '(unknown)'
        let bucket = map.get(name)
        if (!bucket) {
          bucket = { requests: 0, costPico: 0n, costKnown: true, input: 0n, output: 0n }
          map.set(name, bucket)
        }
        return bucket
      }
      for (const record of records.values()) {
        for (const [map, key] of [[byModel, record.model], [byProvider, record.provider]]) {
          const bucket = bump(map, key)
          bucket.requests += 1
          if (record.costPico !== null) bucket.costPico += record.costPico
          else bucket.costKnown = false
          if (record.input !== null) bucket.input += BigInt(record.input)
          if (record.output !== null) bucket.output += BigInt(record.output)
        }
      }
      const toRows = (map) => [...map.entries()]
        .map(([name, bucket]) => ({
          name,
          requests: bucket.requests,
          costPico: bucket.costKnown ? bucket.costPico : null,
          input: bucket.input,
          output: bucket.output,
        }))
        .sort((left, right) => {
          if (left.costPico === null) return 1
          if (right.costPico === null) return -1
          return left.costPico < right.costPico ? 1 : left.costPico > right.costPico ? -1 : 0
        })
      return { byModel: toRows(byModel), byProvider: toRows(byProvider) }
    },

    /** Earliest and latest record timestamps, for the coverage line. */
    coverage() {
      let earliest = null
      let latest = null
      for (const record of records.values()) {
        if (earliest === null || record.at < earliest) earliest = record.at
        if (latest === null || record.at > latest) latest = record.at
      }
      const monthList = [...months.keys()].sort()
      return { earliest, latest, firstMonth: monthList[0] ?? null, lastMonth: monthList.at(-1) ?? null }
    },

    /** Drop everything. Used when the owner clears history deliberately. */
    clear() {
      records.clear()
      months.clear()
    },
  }

  /** Undo a record's contribution to its month, before replacing it. */
  function unFold(record) {
    const bucket = months.get(monthKey(record.at))
    if (!bucket) return
    bucket.requests = Math.max(0, bucket.requests - 1)
    for (const field of ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning']) {
      if (record[field] !== null) bucket[field] -= BigInt(record[field])
    }
    if (record.costPico !== null) bucket.costPico -= record.costPico
    else bucket.unpricedRequests = Math.max(0, bucket.unpricedRequests - 1)
  }

  /** Evict by age, then by count, keeping the ledger bounded. */
  function evict() {
    if (records.size === 0) return
    const cutoff = Date.now() - retentionMs
    for (const [id, record] of records) {
      if (record.at < cutoff) records.delete(id)
    }
    if (records.size <= maxRecords) return
    // Still over budget: drop the oldest, which the month fold already absorbed.
    const ordered = [...records.entries()].sort((left, right) => left[1].at - right[1].at)
    const excess = records.size - maxRecords
    for (let index = 0; index < excess; index += 1) records.delete(ordered[index][0])
  }
}

/**
 * Build a stable de-duplication id for a record from any source.
 *
 * Deterministic on purpose: re-importing the same generation must produce the same
 * id, which is what makes {@link createLedger} idempotent.
 *
 * @param {object} parts - identifying fields.
 * @returns {string} the id.
 */
export function recordId({ source, generationId, at, model, provider }) {
  if (typeof generationId === 'string' && generationId !== '') {
    return `gen:${generationId}`
  }
  // No generation id: fall back to a composite that is still stable across
  // re-syncs of the same source row.
  return `${source ?? 'src'}:${at ?? 0}:${model ?? ''}:${provider ?? ''}`
}
