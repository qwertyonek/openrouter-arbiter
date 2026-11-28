import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJournal, JOURNAL_KINDS, JOURNAL_MAX } from '../lib/core/journal.js'

// The panel could show current state but never the sequence that produced it, so a
// preset rewrite had a timestamp and no cause. The journal records the moments worth
// remembering - not every poll, which would bury them.

test('events come back newest first', () => {
  const journal = createJournal()
  journal.record('price-read', {}, 1000)
  journal.record('switch-written', {}, 2000)
  journal.record('switch-declined', {}, 3000)

  assert.deepEqual(journal.list().map((row) => row.kind), [
    'switch-declined',
    'switch-written',
    'price-read',
  ])
})

test('a limit keeps the newest events, not the oldest', () => {
  const journal = createJournal()
  for (let index = 0; index < 10; index += 1) journal.record('price-read', { index }, 1000 + index)

  const latest = journal.list({ limit: 3 })
  assert.equal(latest.length, 3)
  assert.deepEqual(latest.map((row) => row.detail.index), [9, 8, 7])
})

test('kinds filter narrows the list', () => {
  const journal = createJournal()
  journal.record('price-read', {}, 1000)
  journal.record('switch-written', {}, 2000)
  journal.record('price-read', {}, 3000)

  assert.equal(journal.list({ kinds: ['switch-written'] }).length, 1)
  assert.equal(journal.list({ kinds: ['price-read'] }).length, 2)
  assert.equal(journal.list({ kinds: null }).length, 3)
})

test('an unknown kind is rejected rather than stored', () => {
  const journal = createJournal()
  // A vocabulary that grows by accident stops being scannable, so a typo must not
  // become a permanent event type.
  assert.equal(journal.record('not-a-kind', {}), null)
  assert.equal(journal.size(), 0)
})

test('the journal is bounded and drops the oldest', () => {
  const journal = createJournal({ max: 5 })
  for (let index = 0; index < 12; index += 1) journal.record('price-read', { index })

  assert.equal(journal.size(), 5)
  assert.equal(journal.list()[0].detail.index, 11, 'newest survivies')
  assert.equal(journal.list({ limit: 1 })[0].detail.index, 11)
})

test('state round-trips through export and restore', () => {
  const journal = createJournal()
  journal.record('switch-written', { from: ['a'], to: ['b'] }, 5000)
  journal.record('error', { scope: 'writePreset', message: 'HTTP 500' }, 6000)

  const restored = createJournal()
  assert.equal(restored.restore(journal.exportState()), 2)
  assert.deepEqual(restored.list().map((row) => row.kind), ['error', 'switch-written'])
})

test('a corrupt state is ignored instead of thrown', () => {
  // A broken journal file must not stop the panel from loading.
  const journal = createJournal()
  assert.equal(journal.restore(null), 0)
  assert.equal(journal.restore({ version: 999, events: [] }), 0)
  assert.equal(journal.restore({ version: 1, events: 'nope' }), 0)
  assert.equal(journal.restore({ version: 1, events: [{ kind: 'nope' }, { kind: 'price-read' }] }), 0)
  assert.equal(journal.size(), 0)
})

test('the declared kinds are the ones the panel renders', () => {
  assert.deepEqual([...JOURNAL_KINDS], ['price-read', 'switch-written', 'switch-declined', 'error'])
  assert.equal(JOURNAL_MAX, 300)
})
