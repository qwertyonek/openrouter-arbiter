/**
 * Auto-switch tests.
 *
 * A preset write has no rollback: each one appends a version and there is no revert
 * endpoint. So the guards in this module are not politeness, they are what stops an
 * append-only version history from filling up with flapping. Every rejection path is
 * tested, because a guard that silently passes is worse than no guard.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_COOLDOWN_MS, decideSwitch, trackStability, autoApplyBlockedReason,
  buildPresetConfig, describeAutoSwitch,
} from '../lib/core/autoswitch.js'

const base = {
  currentOrder: ['deepinfra', 'together'],
  proposedOrder: ['together', 'deepinfra'],
  lastChangedAt: 0,
  now: 10_000_000,
  proposedSaving: 0.20,
  stablePolls: 5,
}

test('a stable, significant, non-cooling proposal is allowed', () => {
  const decision = decideSwitch(base)
  assert.equal(decision.switch, true)
  assert.deepEqual(decision.to, ['together', 'deepinfra'])
  assert.match(decision.reason, /20\.0% cheaper/)
})

test('an identical order is never a switch', () => {
  const decision = decideSwitch({ ...base, proposedOrder: ['deepinfra', 'together'] })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /already in the proposed order/)
})

test('an empty proposal is refused rather than treated as a switch to nothing', () => {
  assert.equal(decideSwitch({ ...base, proposedOrder: [] }).switch, false)
  assert.equal(decideSwitch({ ...base, proposedOrder: null }).switch, false)
})

test('a proposal must be stable across several polls', () => {
  // One poll seeing a cheaper provider can be a provider having a bad minute. Acting
  // on it would append a version that is reverted two minutes later by another.
  const decision = decideSwitch({ ...base, stablePolls: 1, minStablePolls: 3 })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /stable for 1 of 3 polls/)
})

test('a small saving does not justify a rewrite', () => {
  const decision = decideSwitch({ ...base, proposedSaving: 0.01, minImprovement: 0.05 })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /1\.0% is below the 5% threshold/)
})

test('the cooldown blocks a second change too soon', () => {
  const decision = decideSwitch({
    ...base,
    lastChangedAt: base.now - 60_000,
    cooldownMs: DEFAULT_COOLDOWN_MS,
  })
  assert.equal(decision.switch, false)
  assert.match(decision.reason, /cooling down/)
  assert.ok(decision.cooldownRemainingMs > 0)
})

test('the cooldown expires and the switch becomes allowed again', () => {
  const decision = decideSwitch({
    ...base,
    lastChangedAt: base.now - DEFAULT_COOLDOWN_MS - 1000,
  })
  assert.equal(decision.switch, true)
})

test('trackStability counts consecutive identical proposals', () => {
  let state = trackStability({ proposal: null, polls: 0 }, ['a', 'b'])
  assert.equal(state.polls, 1)
  state = trackStability(state, ['a', 'b'])
  assert.equal(state.polls, 2)
  state = trackStability(state, ['a', 'b'])
  assert.equal(state.polls, 3)
  // A different proposal restarts the count rather than continuing it.
  state = trackStability(state, ['b', 'a'])
  assert.equal(state.polls, 1)
  assert.deepEqual(state.proposal, ['b', 'a'])
})

test('trackStability resets on an empty proposal', () => {
  let state = trackStability({ proposal: null, polls: 0 }, ['a'])
  state = trackStability(state, [])
  assert.equal(state.polls, 0)
  assert.equal(state.proposal, null)
})

test('apply is blocked without a key, without permission, or without a decision', () => {
  const decision = decideSwitch(base)
  assert.match(autoApplyBlockedReason({ allowApply: true, hasManagementKey: false, decision, presetSlug: 'p', hasConfigTemplate: true }), /management key/)
  assert.match(autoApplyBlockedReason({ allowApply: false, hasManagementKey: true, decision, presetSlug: 'p', hasConfigTemplate: true }), /automatic apply is disabled/)
  assert.match(autoApplyBlockedReason({ allowApply: true, hasManagementKey: true, decision: null }), /no decision/)
  assert.match(autoApplyBlockedReason({ allowApply: true, hasManagementKey: true, decision: { switch: false, reason: 'nothing' } }), /nothing/)
})

test('apply is blocked when no preset is configured', () => {
  const decision = decideSwitch(base)
  const reason = autoApplyBlockedReason({ allowApply: true, hasManagementKey: true, decision, presetSlug: '', hasConfigTemplate: true })
  assert.match(reason, /no target preset/)
})

test('apply is blocked without a config template, and names the failed read', () => {
  // A missing template now means the detail read failed. GET /presets/{slug}
  // body to write has to come from configuration. Without it there is nothing to POST.
  const decision = decideSwitch(base)
  const reason = autoApplyBlockedReason({ allowApply: true, hasManagementKey: true, decision, presetSlug: 'p', hasConfigTemplate: false })
  assert.match(reason, /no config template/)
  assert.match(reason, /did not return a designated config/)
})

test('every guard passing yields null', () => {
  const decision = decideSwitch(base)
  assert.equal(autoApplyBlockedReason({ allowApply: true, hasManagementKey: true, decision, presetSlug: 'p', hasConfigTemplate: true }), null)
})

test('buildPresetConfig sets the order and preserves everything else', () => {
  const template = { provider: { order: ['old'], allow_fallbacks: true, sort: 'price' }, temperature: 0.7 }
  const config = buildPresetConfig({ template, providerOrder: ['a', 'b'] })
  assert.deepEqual(config.provider.order, ['a', 'b'])
  // Unrelated provider settings and unrelated top-level keys must survive, or the
  // write would silently drop configuration this plugin does not own.
  assert.equal(config.provider.sort, 'price')
  assert.equal(config.temperature, 0.7)
  // And the caller's template must not be mutated.
  assert.deepEqual(template.provider.order, ['old'])
})

test('buildPresetConfig refuses a missing template or an empty order', () => {
  assert.equal(buildPresetConfig({ template: null, providerOrder: ['a'] }), null)
  assert.equal(buildPresetConfig({ template: {}, providerOrder: [] }), null)
})

test('describeAutoSwitch explains a blocked proposal instead of hiding it', () => {
  const decision = decideSwitch(base)
  const blocked = describeAutoSwitch({ decision, blockedReason: 'a management key is required to modify presets' })
  assert.equal(blocked.pending, true)
  assert.equal(blocked.willApply, false)
  assert.match(blocked.text, /blocked/)
  // The operator must be able to see the proposal even when it cannot be applied.
  assert.deepEqual(blocked.to, ['together', 'deepinfra'])
})

test('describeAutoSwitch reports an allowed proposal as would-apply', () => {
  const decision = decideSwitch(base)
  const ready = describeAutoSwitch({ decision, blockedReason: null })
  assert.equal(ready.willApply, true)
  assert.match(ready.text, /Would switch/)
})
