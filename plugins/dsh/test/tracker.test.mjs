/**
 * Ledger tests.
 *
 * The failures worth guarding are the quiet ones: a re-sync that doubles a total,
 * a billing figure that arrives after an estimate and gets added instead of
 * replacing it, and an unknown cost that becomes zero in a sum. Each of those
 * produces a number that looks plausible and is wrong.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLedger, normaliseRecord, recordId, RECORD_FIELDS } from '../lib/core/tracker.js'

/** A minimal valid record. */
const rec = (overrides = {}) => ({
  id: 'gen:1',
  at: Date.parse('2026-11-20T10:00:00Z'),
  model: 'deepseek/deepseek-chat',
  provider: 'DeepInfra',
  input: 1000,
  output: 100,
  costPico: 1_000_000_000n,
  source: 'activity',
  confidence: 'measured',
  ...overrides,
})

test('normaliseRecord keeps the canonical fields and rejects the unusable', () => {
  const record = normaliseRecord(rec())
  assert.equal(record.id, 'gen:1')
  assert.equal(record.input, 1000)
  // Anything not on the allowlist is dropped, so a leaking source cannot smuggle
  // a prompt into the ledger.
  assert.equal(record.prompt, undefined)
  assert.equal(normaliseRecord({ id: 'x' }), null, 'no timestamp')
  assert.equal(normaliseRecord({ at: 1 }), null, 'no id')
  assert.equal(normaliseRecord(null), null)
  assert.equal(normaliseRecord('string'), null)
})

test('normaliseRecord turns an unknown count into null, never zero', () => {
  const record = normaliseRecord(rec({ input: undefined, cacheRead: null, output: -5 }))
  // "unknown" and "zero" differ in a cost report; zeroing an unknown makes a
  // precise-looking total that is wrong.
  assert.equal(record.input, null)
  assert.equal(record.cacheRead, null)
  assert.equal(record.output, null, 'a negative count is not a count')
})

test('the record shape has no free-form text field to leak into', () => {
  // Stated as a test so a future field cannot be added casually: there is no
  // prompt, completion, body, content or args here by design.
  for (const forbidden of ['prompt', 'completion', 'body', 'content', 'messages', 'args', 'result']) {
    assert.equal(RECORD_FIELDS.includes(forbidden), false, `${forbidden} must not be stored`)
  }
})

test('ingest is idempotent for the same id', () => {
  const ledger = createLedger()
  assert.equal(ledger.ingest(rec()), 'inserted')
  // A re-sync of the same generation must not double the request count.
  assert.equal(ledger.ingest(rec()), 'ignored')
  assert.equal(ledger.size(), 1)
  assert.equal(ledger.totals().requests, 1)
})

test('a billing figure upgrades an estimate instead of being added to it', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ confidence: 'estimated', costPico: 500_000_000n }))
  assert.equal(ledger.totals().costPico, 500_000_000n)

  // The real figure arrives later for the same generation.
  assert.equal(ledger.ingest(rec({ confidence: 'billing', costPico: 700_000_000n })), 'upgraded')
  assert.equal(ledger.totals().requests, 1, 'still one request, not two')
  assert.equal(ledger.totals().costPico, 700_000_000n, 'the better figure replaced it')
})

test('a downgrade does not overwrite a better source', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ confidence: 'billing', costPico: 700_000_000n }))
  assert.equal(ledger.ingest(rec({ confidence: 'estimated', costPico: 1n })), 'ignored')
  assert.equal(ledger.totals().costPico, 700_000_000n)
})

test('an unknown cost is counted as unknown, not as zero and not as a poisoned total', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ id: 'a', costPico: 1_000_000_000n }))
  ledger.ingest(rec({ id: 'b', costPico: null }))
  const totals = ledger.totals()

  assert.equal(totals.requests, 2)
  // The known sum is still reported: hiding 99 priced records behind one unpriced
  // one is as unhelpful as reporting a partial figure as the total.
  assert.equal(totals.costPico, 1_000_000_000n)
  // ...but it is never presented as complete, and the gap is quantified so the UI
  // can say "$0.001 across 1 of 2 requests".
  assert.equal(totals.costComplete, false)
  assert.equal(totals.unpricedRequests, 1)
})

test('a fully-priced ledger reports a complete cost', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ id: 'a', costPico: 1_000_000_000n }))
  ledger.ingest(rec({ id: 'b', costPico: 2_000_000_000n }))
  const totals = ledger.totals()
  assert.equal(totals.costPico, 3_000_000_000n)
  assert.equal(totals.costComplete, true)
  assert.equal(totals.unpricedRequests, 0)
})

test('upgrading an unpriced record to a priced one clears the gap', () => {
  // This is the real lifecycle: an estimate lands unpriced, then billing arrives.
  const ledger = createLedger()
  ledger.ingest(rec({ id: 'a', costPico: null, confidence: 'estimated' }))
  assert.equal(ledger.totals().unpricedRequests, 1)

  ledger.ingest(rec({ id: 'a', costPico: 500_000_000n, confidence: 'billing' }))
  const totals = ledger.totals()
  assert.equal(totals.unpricedRequests, 0, 'the gap must close when the price arrives')
  assert.equal(totals.costComplete, true)
  assert.equal(totals.costPico, 500_000_000n)
})

test('monthly aggregates survive eviction of the detail', () => {
  // Small retention so the detail is evicted while the months must survive: this
  // is what makes an all-time view possible on a bounded ledger.
  const ledger = createLedger({ maxRecords: 2, retentionMs: 0 })
  const base = Date.parse('2026-09-15T00:00:00Z')
  for (let index = 0; index < 5; index += 1) {
    ledger.ingest(rec({
      id: `gen:${index}`,
      at: base + index * 1000,
      costPico: 100_000_000n,
      confidence: 'measured',
    }))
  }
  // Detail is bounded, but the month keeps all five.
  assert.ok(ledger.size() <= 2, `detail was not bounded: ${ledger.size()}`)
  assert.equal(ledger.totals().requests, 5)
  assert.equal(ledger.totals().costPico, 500_000_000n)
  assert.equal(ledger.totals().months, 1)
})

test('months are bucketed in UTC so a month boundary is not a timezone accident', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ id: 'a', at: Date.parse('2026-10-31T23:30:00Z') }))
  ledger.ingest(rec({ id: 'b', at: Date.parse('2026-11-01T00:30:00Z') }))
  assert.equal(ledger.totals().months, 2)
  const coverage = ledger.coverage()
  assert.equal(coverage.firstMonth, '2026-10')
  assert.equal(coverage.lastMonth, '2026-11')
})

test('select filters by time, model and provider', () => {
  const ledger = createLedger()
  const early = Date.parse('2026-11-01T00:00:00Z')
  const late = Date.parse('2026-11-20T00:00:00Z')
  ledger.ingest(rec({ id: 'a', at: early, model: 'x/y', provider: 'P1' }))
  ledger.ingest(rec({ id: 'b', at: late, model: 'x/y', provider: 'P2' }))
  ledger.ingest(rec({ id: 'c', at: late, model: 'z/w', provider: 'P1' }))

  assert.equal(ledger.select().length, 3)
  assert.equal(ledger.select({ since: late }).length, 2)
  assert.equal(ledger.select({ model: 'x/y' }).length, 2)
  assert.equal(ledger.select({ provider: 'P1' }).length, 2)
  assert.equal(ledger.select({ model: 'x/y', provider: 'P2' }).length, 1)
  // Results are chronological, which a chart needs.
  const times = ledger.select().map(record => record.at)
  assert.deepEqual(times, [...times].sort((left, right) => left - right))
})

test('breakdown sorts by cost and puts unknown cost last', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ id: 'a', model: 'cheap/model', costPico: 100n }))
  ledger.ingest(rec({ id: 'b', model: 'dear/model', costPico: 900n }))
  ledger.ingest(rec({ id: 'c', model: 'unknown/model', costPico: null }))
  const { byModel } = ledger.breakdown()
  assert.equal(byModel[0].name, 'dear/model')
  assert.equal(byModel[1].name, 'cheap/model')
  // An unknown-cost row must not masquerade as the cheapest.
  assert.equal(byModel.at(-1).name, 'unknown/model')
  assert.equal(byModel.at(-1).costPico, null)
})

test('recordId prefers a generation id and is otherwise deterministic', () => {
  assert.equal(recordId({ source: 'activity', generationId: 'abc', at: 1, model: 'm', provider: 'p' }), 'gen:abc')
  const a = recordId({ source: 'activity', at: 100, model: 'm', provider: 'p' })
  const b = recordId({ source: 'activity', at: 100, model: 'm', provider: 'p' })
  assert.equal(a, b, 'the same row must produce the same id on every import')
  assert.notEqual(a, recordId({ source: 'activity', at: 101, model: 'm', provider: 'p' }))
})

test('clear empties both the detail and the aggregates', () => {
  const ledger = createLedger()
  ledger.ingest(rec())
  ledger.clear()
  assert.equal(ledger.size(), 0)
  assert.equal(ledger.totals().requests, 0)
  assert.equal(ledger.totals().months, 0)
})
