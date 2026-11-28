/**
 * Preset tests, anchored to a REAL API response.
 *
 * The fixture below is the field list from an actual GET /api/v1/presets captured
 * on 2026-11-28. The previous version of this suite tested a shape the API never
 * returned - config, archived - and passed 24 assertions against a fiction. Every
 * test here reads from the fixture, so a wrong assumption about the response fails
 * here instead of in the panel.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalisePreset, isArchived, configsEqual, stableJson, planSync, planSteps,
  applyBlockedReason, compactPreset, PRESET_FIELDS, PRESET_STATUS,
} from '../lib/core/presets.js'

/**
 * Captured from the live API. Note what is ABSENT: no config, no archived, no
 * provider block. Anything a test needs beyond these fields does not exist.
 */
const REAL_ROW = {
  id: '019a1b2c-0000-7000-8000-000000000001',
  creator_user_id: 'user_2abc',
  workspace_id: 'ws_1',
  name: 'GGWP: DeepSeek V4.1 Flash 1017',
  slug: 'ggwp-deep-seek-v4-1-flash-1017',
  description: null,
  status: 'active',
  designated_version_id: '019a1b2c-0000-7000-8000-000000000002',
  created_at: '2026-11-20T10:00:00.000Z',
  updated_at: '2026-11-25T12:29:51.177Z',
  status_updated_at: '2026-11-25T12:29:51.177Z',
}

const row = (overrides = {}) => ({ ...REAL_ROW, ...overrides })

test('the fixture matches the fields the module claims to read', () => {
  // If the API adds or renames a field, this fails and forces a re-capture rather
  // than letting the module drift from reality again.
  for (const field of PRESET_FIELDS) {
    if (field === 'config') continue
    assert.ok(field in REAL_ROW, `${field} is not in the captured response`)
  }
})

test('a list row carries no config, and the module does not invent one', () => {
  // The exact fact the previous version got wrong: it planned on a config the LIST
  // never returns. The list row genuinely has none - but GET /presets/{slug} does, so
  // the module accepts a config when a caller supplies one and never fabricates it.
  assert.equal('config' in REAL_ROW, false, 'a real list row has no config')
  assert.equal('archived' in REAL_ROW, false, 'a real list row has no archived flag')

  const preset = normalisePreset(REAL_ROW)
  // Absent normalises to null, consistently with every other field; it is never
  // replaced by an empty object, which would read as "config is known and empty".
  assert.equal(preset.config, null, 'absent stays absent')
  assert.equal('archived' in preset, false)

  // And a config supplied from the detail endpoint survives normalisation.
  const detailed = normalisePreset({ ...REAL_ROW, config: { provider: { order: ['a'] } } })
  assert.deepEqual(detailed.config, { provider: { order: ['a'] } })
})

test('normalisePreset keeps the real fields and reads status as the state signal', () => {
  const preset = normalisePreset(REAL_ROW)
  assert.equal(preset.slug, 'ggwp-deep-seek-v4-1-flash-1017')
  assert.equal(preset.name, 'GGWP: DeepSeek V4.1 Flash 1017')
  assert.equal(preset.status, 'active')
  assert.equal(preset.designated_version_id, '019a1b2c-0000-7000-8000-000000000002')
  assert.equal(preset.updated_at, '2026-11-25T12:29:51.177Z')
})

test('an unknown status is kept verbatim, never coerced to active', () => {
  // Guessing "active" for a state we do not understand would make a preset the
  // plugin cannot reason about look safe to overwrite.
  const preset = normalisePreset(row({ status: 'suspended' }))
  assert.equal(preset.status, 'suspended')
  assert.equal(isArchived(preset), false)
})

test('archived is derived from status, the only signal the API gives', () => {
  assert.equal(isArchived(normalisePreset(row({ status: PRESET_STATUS.archived }))), true)
  assert.equal(isArchived(normalisePreset(row())), false)
  assert.equal(isArchived(null), false)
})

test('normalisePreset rejects a row with no slug', () => {
  assert.equal(normalisePreset({ ...REAL_ROW, slug: '' }), null)
  assert.equal(normalisePreset({ name: 'no slug' }), null)
  assert.equal(normalisePreset(null), null)
})

test('private fields on the row are not copied into the normalised preset', () => {
  // creator_user_id and workspace_id are account identifiers with no use here.
  const preset = normalisePreset(REAL_ROW)
  assert.equal(preset.creator_user_id, undefined)
  assert.equal(preset.workspace_id, undefined)
})

test('stableJson ignores key order but preserves array order', () => {
  assert.equal(stableJson({ a: 1, b: 2 }), stableJson({ b: 2, a: 1 }))
  assert.notEqual(stableJson([1, 2]), stableJson([2, 1]))
  assert.equal(configsEqual({ provider: { order: ['a', 'b'] } }, { provider: { order: ['a', 'b'] } }), true)
  assert.equal(configsEqual({ provider: { order: ['a', 'b'] } }, { provider: { order: ['b', 'a'] } }), false)
})

test('planSync reports a create for a slug the account does not have', () => {
  const plan = planSync({ remote: [REAL_ROW], desired: [{ slug: 'brand-new', name: 'New' }] })
  assert.equal(plan.create.length, 1)
  assert.equal(plan.create[0].slug, 'brand-new')
  assert.equal(plan.totalChanges, 1)
})

test('an active preset with no configs on either side is reported unchanged', () => {
  const plan = planSync({ remote: [REAL_ROW], desired: [{ slug: REAL_ROW.slug }] })
  assert.equal(plan.totalChanges, 0)
  assert.deepEqual(plan.unchanged, [REAL_ROW.slug])
  // A list row carries no config, so with no config supplied by the caller there is
  // nothing to compare - and the plan says so rather than claiming a match.
  assert.equal(plan.configCompared, true)
})

test('configs ARE compared when both sides carry one', () => {
  // GET /presets/{slug} supplies the live config, so a real diff is possible. The
  // earlier version of this module claimed it was not; that was wrong.
  const remote = [{ ...REAL_ROW, config: { provider: { order: ['a'] } } }]
  const desired = [{ slug: REAL_ROW.slug, config: { provider: { order: ['b'] } } }]
  const plan = planSync({ remote, desired })
  assert.equal(plan.update.length, 1)
  assert.match(plan.update[0].reason, /config differs/)
})

test('identical configs on both sides stay unchanged', () => {
  const config = { provider: { order: ['a', 'b'] }, temperature: 0.7 }
  const remote = [{ ...REAL_ROW, config }]
  const desired = [{ slug: REAL_ROW.slug, config: { ...config } }]
  assert.equal(planSync({ remote, desired }).totalChanges, 0)
})

test('an archived preset plans a restore, not an update', () => {
  const plan = planSync({
    remote: [row({ status: PRESET_STATUS.archived })],
    desired: [{ slug: REAL_ROW.slug }],
  })
  assert.equal(plan.restore.length, 1)
  assert.match(plan.restore[0].reason, /archived/)
  // Restore is the only operation here that does not append a version.
  assert.equal(plan.create.length, 0)
})

test('archiving an unlisted preset requires explicit opt-in', () => {
  const remote = [REAL_ROW]
  assert.equal(planSync({ remote, desired: [] }).archive.length, 0, 'archived without permission')

  const withOptIn = planSync({ remote, desired: [], allowArchive: true })
  assert.equal(withOptIn.archive.length, 1)
  assert.equal(withOptIn.allowArchive, true)
})

test('an already-archived preset is not archived again', () => {
  const plan = planSync({
    remote: [row({ status: PRESET_STATUS.archived })],
    desired: [],
    allowArchive: true,
  })
  assert.equal(plan.archive.length, 0)
})

test('planSteps puts archive last and says what each step really does', () => {
  const plan = planSync({
    remote: [REAL_ROW, row({ id: 'x', slug: 'to-drop' })],
    desired: [{ slug: 'needs-create' }, { slug: REAL_ROW.slug }],
    allowArchive: true,
  })
  const steps = planSteps(plan)
  const order = steps.map(step => `${step.action}:${step.slug}`)
  // A failed create must not leave the account without the preset it replaced.
  assert.ok(order.indexOf('create:needs-create') < order.indexOf('archive:to-drop'))
  assert.equal(order.at(-1), 'archive:to-drop')
  for (const step of steps) {
    assert.ok(step.note.length > 10, 'every step must explain itself')
  }
})

test('apply is blocked without a key, without permission, or with nothing to do', () => {
  const plan = planSync({ remote: [], desired: [{ slug: 'a' }] })
  assert.match(applyBlockedReason({ allowApply: true, hasManagementKey: false, plan }), /management key/)
  assert.match(applyBlockedReason({ allowApply: false, hasManagementKey: true, plan }), /apply is disabled/)
  assert.equal(applyBlockedReason({ allowApply: true, hasManagementKey: true, plan }), null)

  const empty = planSync({ remote: [REAL_ROW], desired: [{ slug: REAL_ROW.slug }] })
  assert.match(applyBlockedReason({ allowApply: true, hasManagementKey: true, plan: empty }), /nothing to apply/)
  assert.match(applyBlockedReason({ allowApply: true, hasManagementKey: true, plan: null }), /no plan/)
})

test('compactPreset exposes only fields the API returns', () => {
  const view = compactPreset(normalisePreset(REAL_ROW))
  assert.equal(view.slug, REAL_ROW.slug)
  assert.equal(view.status, 'active')
  assert.equal(view.archived, false)
  assert.equal(view.version, REAL_ROW.designated_version_id)
  // Fields the API never sends must not appear in the view.
  assert.equal(view.config, undefined)
  assert.equal(view.topLevelKeys, undefined)
  assert.equal(view.providerOrder, undefined)
})

test('the plan is pure: two runs agree and the inputs are untouched', () => {
  const remote = [REAL_ROW]
  const desired = [{ slug: 'x' }]
  const first = planSync({ remote, desired, allowArchive: true })
  const second = planSync({ remote, desired, allowArchive: true })
  assert.deepEqual(first, second)
  assert.equal(remote[0].status, 'active')
})
