import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PRICE_CHECK_DEFAULTS, decidePriceSwitch } from '../lib/core/price-watch.js'
import { createJournal, JOURNAL_KINDS } from '../lib/core/journal.js'
import { providerKey, buildProviderIndex, toSlugOrder, toNameOrder } from '../lib/core/providers.js'

// Coverage for behaviour added after the audit: the 30-minute write cooldown, the
// journal that records when prices were read and pipelines rewritten, and the
// slug/name translation that keeps a written preset readable on the next poll.

test('the write cooldown is 30 minutes, not the old 6 hours', () => {
  assert.equal(PRICE_CHECK_DEFAULTS.cooldownMs, 30 * 60 * 1000)
})

test('a switch inside 30 minutes is refused with the remaining wait', () => {
  const now = 10_000_000
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 500n, savingShare: 0.5 },
    identical: false,
    stablePolls: 3,
    // 10 minutes ago: still inside a 30-minute cooldown.
    lastChangedAt: now - 10 * 60 * 1000,
    now,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /cooldown/)
  // The message must say how long is left, or an operator cannot plan around it.
  assert.match(decision.reason, /20 more minute/)
})

test('a switch just past 30 minutes is allowed', () => {
  const now = 10_000_000
  const decision = decidePriceSwitch({
    comparison: { comparable: true, savingPico: 500n, savingShare: 0.5 },
    identical: false,
    stablePolls: 3,
    lastChangedAt: now - 31 * 60 * 1000,
    now,
  })
  assert.equal(decision.switch, true)
})

test('the journal keeps the event kinds the panel can filter by', () => {
  // The UI builds its filter buttons from this list, so it must stay in sync.
  assert.deepEqual([...JOURNAL_KINDS], ['price-read', 'switch-written', 'switch-declined', 'error'])
})

test('a rewrite records both orders and the saving', () => {
  const journal = createJournal()
  journal.record('switch-written', {
    preset: 'my-preset',
    from: ['sail-research', 'antdigital'],
    to: ['pareto-inference', 'ambient'],
    savingShare: 0.486,
  }, 1000)

  const [event] = journal.list()
  assert.equal(event.kind, 'switch-written')
  assert.deepEqual(event.detail.from, ['sail-research', 'antdigital'])
  assert.deepEqual(event.detail.to, ['pareto-inference', 'ambient'])
  assert.equal(event.detail.savingShare, 0.486)
})

test('slugs and display names resolve to one identity', () => {
  // A preset stores slugs, endpoints report names. Comparing them literally matched
  // nothing and made the switch blind after its own first write.
  assert.equal(providerKey('Sail Research'), providerKey('sail-research'))
  assert.equal(providerKey('Ant Digital'), providerKey('antdigital'))
  assert.equal(providerKey('  Ambient '), providerKey('ambient'))
  assert.equal(providerKey(''), null)
  assert.equal(providerKey(null), null)
})

test('a provider order converts to slugs for writing and names for showing', () => {
  const index = buildProviderIndex([
    { slug: 'ambient', name: 'Ambient' },
    { slug: 'sail-research', name: 'Sail Research' },
    { slug: 'antdigital', name: 'Ant Digital' },
  ])

  const mixed = ['Ambient', 'sail-research', 'Ant Digital', 'Ambient']
  assert.deepEqual(toSlugOrder(mixed, index), ['ambient', 'sail-research', 'antdigital'])
  assert.deepEqual(toNameOrder(toSlugOrder(mixed, index), index), ['Ambient', 'Sail Research', 'Ant Digital'])
})

test('an unknown provider survives translation instead of vanishing', () => {
  // Dropping it would silently narrow the preset's fallback set.
  const index = buildProviderIndex([{ slug: 'ambient', name: 'Ambient' }])
  assert.deepEqual(toSlugOrder(['Ambient', 'Some New Provider'], index), ['ambient', 'Some New Provider'])
})
