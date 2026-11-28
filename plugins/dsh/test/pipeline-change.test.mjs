import test from 'node:test'
import assert from 'node:assert/strict'
import { describePipelineChange } from '../lib/index.js'

const v = (version, order, createdAt) => ({
  version,
  createdAt,
  config: { provider: { order } },
})

test('a reordered pipeline is reported with both orders and the versions', () => {
  const change = describePipelineChange([
    v(13, ['Ambient', 'Particle AI', 'Ant Digital'], '2026-11-25T10:05:32.011Z'),
    v(14, ['Particle AI', 'Ambient', 'Ant Digital'], '2026-11-25T12:24:15.897Z'),
    v(15, ['Pareto Inference', 'Particle AI', 'Ant Digital'], '2026-11-25T12:29:51.005Z'),
  ])
  assert.equal(change.changed, true)
  assert.equal(change.fromVersion, 14)
  assert.equal(change.toVersion, 15)
  assert.deepEqual(change.previousOrder, ['Particle AI', 'Ambient', 'Ant Digital'])
  assert.deepEqual(change.currentOrder, ['Pareto Inference', 'Particle AI', 'Ant Digital'])
})

test('case-only differences are not a pipeline change', () => {
  // The live history really does contain Tenstorrent and tenstorrent for the same
  // provider. Reporting that as a reroute would be a false alarm.
  const change = describePipelineChange([
    v(11, ['Tenstorrent', 'Pareto Inference', 'Alibaba'], '2026-11-24T23:21:09.649Z'),
    v(12, ['tenstorrent', 'pareto-inference', 'alibaba'], '2026-11-24T23:31:52.506Z'),
  ])
  assert.equal(change, null)
})

test('an unchanged order across many versions reports nothing', () => {
  const change = describePipelineChange([
    v(1, ['A', 'B'], '2026-01-01T00:00:00Z'),
    v(2, ['A', 'B'], '2026-01-02T00:00:00Z'),
    v(3, ['A', 'B'], '2026-01-03T00:00:00Z'),
  ])
  assert.equal(change, null)
})

test('one version is not a change, and no versions is not a crash', () => {
  assert.equal(describePipelineChange([v(1, ['A'], '2026-01-01T00:00:00Z')]), null)
  assert.equal(describePipelineChange([]), null)
  assert.equal(describePipelineChange(null), null)
})

test('versions without a provider order are skipped, not treated as empty', () => {
  const change = describePipelineChange([
    { version: 1, createdAt: '2026-01-01T00:00:00Z', config: { model: 'x' } },
    v(2, ['A', 'B'], '2026-01-02T00:00:00Z'),
    { version: 3, createdAt: '2026-01-03T00:00:00Z', config: { model: 'y' } },
    v(4, ['B', 'A'], '2026-01-04T00:00:00Z'),
  ])
  assert.equal(change.fromVersion, 2)
  assert.equal(change.toVersion, 4)
})
