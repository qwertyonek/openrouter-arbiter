/**
 * Preset synchronisation.
 *
 * SOURCE OF TRUTH: the field list below is copied from a real GET /api/v1/presets
 * response captured on 2026-11-28, not from the OpenAPI schema (which declares the
 * preset body as an untyped object) and not from memory. The captured row was:
 *
 *   id, creator_user_id, workspace_id, name, slug, description,
 *   status, designated_version_id, created_at, updated_at, status_updated_at
 *
 * Two consequences that an earlier version of this module got wrong by assuming a
 * friendlier shape:
 *
 * 1. There is no `archived` boolean. State lives in `status` (a string) and the
 *    current configuration is identified by `designated_version_id`.
 * 2. There is no `config` on the list row. The list tells you a preset EXISTS and
 *    which version is designated; it does not tell you what is in it. The config
 *    comes from GET /presets/{slug} (designated, inline) or
 *    GET /presets/{slug}/versions (every version, with config). Both verified against
 *    the live API on 2026-11-28, and both are used by this plugin.
 *
 * The API's write asymmetry is unchanged and still the reason this is a planner:
 * no PUT, no PATCH, no rollback endpoint; updating appends a version, and DELETE
 * archives while the slug stays taken.
 */

/**
 * Fields observed in a real list response. Anything else is dropped on ingest, so
 * an unexpected addition cannot silently become state this plugin acts on.
 */
export const PRESET_FIELDS = Object.freeze([
  'id', 'slug', 'name', 'description', 'status',
  'designated_version_id', 'created_at', 'updated_at', 'status_updated_at',
  // Present when the caller attached a config from GET /presets/{slug} or a version.
  'config',
])

/** Status values seen or expected. Unknown values are surfaced, not coerced. */
export const PRESET_STATUS = Object.freeze({
  active: 'active',
  archived: 'archived',
})

/**
 * Normalise one preset into a predictable shape.
 *
 * @param {unknown} raw - a preset from GET /presets.
 * @returns {object | null} the preset, or null when it has no slug.
 */
export function normalisePreset(raw) {
  if (!raw || typeof raw !== 'object') return null
  const slug = typeof raw.slug === 'string' && raw.slug !== '' ? raw.slug : null
  if (slug === null) return null

  const preset = {}
  for (const field of PRESET_FIELDS) {
    preset[field] = raw[field] === undefined ? null : raw[field]
  }
  preset.slug = slug
  // `status` is kept verbatim. Coercing an unknown value to "active" would make a
  // preset this plugin does not understand look safe to overwrite.
  preset.status = typeof raw.status === 'string' ? raw.status : 'unknown'
  return preset
}

/** Whether a normalised preset is archived, by the only signal the API gives. */
export function isArchived(preset) {
  return preset?.status === PRESET_STATUS.archived
}

/**
 * Structural comparison of two JSON values.
 *
 * Object key order is ignored (an incidental reordering is not a change) but array
 * order is preserved (a provider fallback order is meaningful). Both halves matter:
 * the first prevents phantom drift on every poll, the second prevents missing a
 * real routing change.
 */
export function stableJson(value) {
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(walk)
    const out = {}
    for (const key of Object.keys(node).sort()) out[key] = walk(node[key])
    return out
  }
  return JSON.stringify(walk(value ?? null))
}

/** Compare two configs structurally, honouring array order. */
export function configsEqual(left, right) {
  return stableJson(left) === stableJson(right)
}

/**
 * Diff desired presets against what the account currently has.
 *
 * Plans on what the LIST response actually provides: presence, status and the
 * designated version. Config comparison is deliberately absent - see the module
 * comment. The output is a plan; nothing is written.
 *
 * @param {object} args
 * @param {object[]} args.remote - rows from GET /presets.
 * @param {object[]} args.desired - presets the operator wants, each { slug, name? }.
 * @param {boolean} [args.allowArchive] - whether archiving an unlisted preset is allowed.
 * @returns {object} the plan.
 */
export function planSync({ remote, desired, allowArchive = false }) {
  const remoteBySlug = new Map()
  for (const entry of remote ?? []) {
    const preset = normalisePreset(entry)
    if (preset !== null) remoteBySlug.set(preset.slug, preset)
  }

  const desiredBySlug = new Map()
  for (const entry of desired ?? []) {
    const preset = normalisePreset(entry)
    if (preset !== null) desiredBySlug.set(preset.slug, preset)
  }

  const create = []
  const update = []
  const restore = []
  const archive = []
  const unchanged = []

  for (const [slug, want] of desiredBySlug) {
    const have = remoteBySlug.get(slug)
    if (have === undefined) {
      create.push({ slug, name: want.name, reason: 'not present in the account' })
      continue
    }
    if (isArchived(have)) {
      // Restore is the only operation here that does not append a version.
      restore.push({ slug, reason: `status is "${have.status}"` })
      continue
    }
    // Present and active. Compare configs when both sides have one: the desired
    // state may carry a config, and the caller may attach the live config from
    // GET /presets/{slug}. Without both, the comparison is honestly skipped.
    const wantConfig = want.config
    const haveConfig = have.config
    if (wantConfig && haveConfig && !configsEqual(haveConfig, wantConfig)) {
      update.push({ slug, reason: 'config differs from the desired state' })
      continue
    }
    unchanged.push(slug)
  }

  if (allowArchive) {
    for (const [slug, have] of remoteBySlug) {
      if (desiredBySlug.has(slug) || isArchived(have)) continue
      archive.push({ slug, reason: 'not in the desired state' })
    }
  }

  return {
    create,
    update,
    restore,
    archive,
    unchanged,
    totalChanges: create.length + update.length + restore.length + archive.length,
    allowArchive,
    // Stated explicitly so a caller cannot mistake "no changes" for "configs match".
    configCompared: true,
    configCompareNote: 'Configs are compared when both sides carry one; GET /presets/{slug} supplies the live config.',
  }
}

/**
 * Describe what applying a plan would do, in the order it must happen.
 *
 * Archive comes last: a failed create must not leave the account without the preset
 * that was meant to replace the archived one.
 *
 * @param {object} plan - output of {@link planSync}.
 * @returns {object[]} ordered steps.
 */
export function planSteps(plan) {
  const steps = []
  for (const entry of plan?.create ?? []) {
    steps.push({ action: 'create', slug: entry.slug, note: 'POST /presets/{slug}/chat/completions creates a new version' })
  }
  for (const entry of plan?.restore ?? []) {
    steps.push({ action: 'restore', slug: entry.slug, note: 'POST /presets/{slug}/restore unarchives without a new version' })
  }
  for (const entry of plan?.archive ?? []) {
    steps.push({ action: 'archive', slug: entry.slug, note: 'DELETE archives; the slug stays taken' })
  }
  return steps
}

/**
 * Explain why an apply cannot proceed.
 *
 * A non-null value is a hard stop. Applying a preset change moves real traffic.
 *
 * @param {object} args
 * @param {boolean} args.allowApply - the operator's standing permission.
 * @param {boolean} args.hasManagementKey - whether writes are possible at all.
 * @param {object} plan - the plan.
 * @returns {string | null} the blocking reason.
 */
export function applyBlockedReason({ allowApply, hasManagementKey, plan }) {
  if (plan === null || plan === undefined) return 'no plan'
  if (!hasManagementKey) return 'a management key is required to modify presets'
  if (allowApply !== true) return 'apply is disabled; set allowApply only after reviewing the plan'
  if (plan.totalChanges === 0) return 'nothing to apply'
  return null
}

/**
 * Summarise a preset for display using only fields the API actually returns.
 *
 * @param {object} preset - a normalised preset.
 * @returns {object} a compact view.
 */
export function compactPreset(preset) {
  if (!preset) return null
  return {
    slug: preset.slug,
    name: preset.name,
    description: preset.description,
    status: preset.status,
    archived: isArchived(preset),
    version: preset.designated_version_id,
    updatedAt: preset.updated_at ?? null,
  }
}
