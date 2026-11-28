/**
 * Automatic pipeline switching.
 *
 * The operator's requirement: the preset pipeline should change by itself, based on
 * the routing order this plugin computes from provider prices.
 *
 * Two hard constraints shape the design, and both are load-bearing:
 *
 * 1. THE CURRENT PIPELINE CANNOT BE READ. GET /presets omits config, and
 *    GET /presets/{id} returns 404 (verified 2026-11-28). So this module cannot
 *    check whether the account already matches the recommendation, and it cannot
 *    diff before/after. Every decision is therefore made from OUR computed order and
 *    a recorded version id, not from the remote config.
 *
 * 2. A PRESET WRITE HAS NO ROLLBACK. There is no PUT, no PATCH, no revert endpoint:
 *    updating appends a version, and DELETE only archives while keeping the slug
 *    taken. So an automatic write is only safe behind hysteresis that makes
 *    repeated flapping impossible, and behind an explicit opt-in.
 *
 * The result is a four-stage gate: compute, decide, guard, apply. Stages 1-3 are
 * pure and tested; stage 4 is the only part that touches the network and it
 * refuses unless every guard passes.
 */

/** Default cooldown between automatic pipeline changes. */
export const DEFAULT_COOLDOWN_MS = 6 * 60 * 60 * 1000

/**
 * Decide whether the routing order should change.
 *
 * Hysteresis, not a plain comparison: a provider that is 0.5% cheaper must not
 * cause a rewrite every poll. A change is proposed only when the improvement is
 * large enough AND the order has been stable across observations AND the cooldown
 * since the last change has elapsed. Each guard exists because preset version
 * history is append-only and unbounded flapping would make it unreadable.
 *
 * @param {object} args
 * @param {string[]} args.currentOrder - provider order in effect, as far as we know.
 * @param {string[]} args.proposedOrder - order this plugin computed as cheapest.
 * @param {number} args.lastChangedAt - epoch ms of the last applied change, or 0.
 * @param {number} [args.now] - current time.
 * @param {number} [args.cooldownMs] - minimum interval between changes.
 * @param {number} [args.minImprovement] - relative saving required to justify a rewrite.
 * @param {number} [args.proposedSaving] - the relative saving the new order achieves.
 * @param {number} [args.stablePolls] - consecutive polls the proposal has been identical.
 * @param {number} [args.minStablePolls] - how stable it must be before acting.
 * @returns {object} the decision, with a reason in every case.
 */
export function decideSwitch({
  currentOrder,
  proposedOrder,
  lastChangedAt = 0,
  now = Date.now(),
  cooldownMs = DEFAULT_COOLDOWN_MS,
  minImprovement = 0.05,
  proposedSaving = 0,
  stablePolls = 0,
  minStablePolls = 3,
}) {
  const same = Array.isArray(currentOrder) && Array.isArray(proposedOrder)
    && currentOrder.length === proposedOrder.length
    && currentOrder.every((entry, index) => entry === proposedOrder[index])

  if (!Array.isArray(proposedOrder) || proposedOrder.length === 0) {
    return { switch: false, reason: 'no proposal' }
  }
  if (same) return { switch: false, reason: 'already in the proposed order' }

  // Order matters: each rejection is more specific than the next, so the operator
  // sees the tightest reason rather than a generic "not now".
  if (stablePolls < minStablePolls) {
    return {
      switch: false,
      reason: `proposal has been stable for ${stablePolls} of ${minStablePolls} polls`,
      stablePolls,
    }
  }
  if (proposedSaving < minImprovement) {
    return {
      switch: false,
      reason: `saving ${(proposedSaving * 100).toFixed(1)}% is below the ${(minImprovement * 100).toFixed(0)}% threshold`,
      proposedSaving,
    }
  }
  const since = now - lastChangedAt
  if (lastChangedAt > 0 && since < cooldownMs) {
    return {
      switch: false,
      reason: `cooling down: ${Math.round((cooldownMs - since) / 60000)} min remaining`,
      cooldownRemainingMs: cooldownMs - since,
    }
  }

  return {
    switch: true,
    reason: `${(proposedSaving * 100).toFixed(1)}% cheaper, stable for ${stablePolls} polls, cooldown elapsed`,
    from: currentOrder,
    to: proposedOrder,
    saving: proposedSaving,
  }
}

/**
 * Track proposal stability across polls.
 *
 * A proposal that survives several consecutive polls is a real price difference; one
 * that appears once and vanishes is noise from a provider having a bad minute.
 * Storing only the last proposal keeps this bounded.
 *
 * @param {object} state - { proposal: string[] | null, polls: number }
 * @param {string[]} proposal - the order proposed this poll.
 * @returns {object} the next state.
 */
export function trackStability(state, proposal) {
  const key = Array.isArray(proposal) ? proposal.join('>') : ''
  // An empty proposal is a RESET, not a new candidate. Otherwise a poll where no
  // cheaper order could be computed would count towards stability, and three empty
  // polls would "confirm" a proposal that was never made.
  if (key === '') return { proposal: null, polls: 0 }
  const previousKey = Array.isArray(state?.proposal) ? state.proposal.join('>') : ''
  if (key === previousKey) {
    return { proposal, polls: (state?.polls ?? 0) + 1 }
  }
  return { proposal: Array.isArray(proposal) ? proposal : null, polls: 1 }
}

/**
 * Explain why an automatic apply cannot run.
 *
 * Every condition here is a stop, not a warning. Returns null only when all pass.
 *
 * @param {object} args
 * @param {boolean} args.allowApply - the operator's standing permission.
 * @param {boolean} args.hasManagementKey - whether a write is even possible.
 * @param {object} args.decision - output of {@link decideSwitch}.
 * @param {string} [args.presetSlug] - which preset would be rewritten.
 * @param {boolean} [args.hasConfigTemplate] - whether we know what to write.
 * @returns {string | null} the blocking reason.
 */
export function autoApplyBlockedReason({ allowApply, hasManagementKey, decision, presetSlug, hasConfigTemplate }) {
  if (decision === null || decision === undefined) return 'no decision'
  if (decision.switch !== true) return decision.reason ?? 'not switching'
  if (!hasManagementKey) return 'a management key is required to modify presets'
  if (allowApply !== true) return 'automatic apply is disabled; set allowApply only after reviewing the proposals'
  if (typeof presetSlug !== 'string' || presetSlug === '') return 'no target preset configured'
  if (hasConfigTemplate !== true) {
    // GET /presets/{slug} supplies the designated config, so the template should
    // always be available for a real preset. Its absence means the detail read
    // failed, not that the platform hides the config.
    return 'no config template: GET /presets/{slug} did not return a designated config, so there is nothing to build a body from'
  }
  return null
}

/**
 * Build the request body for a preset write.
 *
 * Only the routing fields this plugin is responsible for are set; everything else in
 * the template is preserved. Returns null when the template is missing, because
 * fabricating a body would overwrite unrelated settings.
 *
 * @param {object} args
 * @param {object} args.template - the preset config to base the write on.
 * @param {string[]} args.providerOrder - the order to apply.
 * @param {boolean} [args.allowFallbacks] - whether provider fallbacks stay enabled.
 * @returns {object | null} the config to POST.
 */
export function buildPresetConfig({ template, providerOrder, allowFallbacks = true }) {
  if (!template || typeof template !== 'object') return null
  if (!Array.isArray(providerOrder) || providerOrder.length === 0) return null
  // Deep-ish copy of the provider block so the caller's template is not mutated.
  const provider = { ...(template.provider ?? {}) }
  provider.order = [...providerOrder]
  // Sticky routing and an explicit order are mutually exclusive; an explicit order
  // wins, which is the whole point of this feature.
  provider.allow_fallbacks = allowFallbacks !== false
  return { ...template, provider }
}

/**
 * Summarise a pending automatic change for display.
 *
 * @param {object} args
 * @param {object} args.decision - output of {@link decideSwitch}.
 * @param {string|null} args.blockedReason - output of {@link autoApplyBlockedReason}.
 * @returns {object} a display object.
 */
export function describeAutoSwitch({ decision, blockedReason }) {
  if (!decision) return { pending: false, text: 'No proposal yet.' }
  if (decision.switch !== true) {
    return { pending: false, text: decision.reason ?? 'No change proposed.' }
  }
  return {
    pending: true,
    from: decision.from,
    to: decision.to,
    saving: decision.saving,
    willApply: blockedReason === null,
    blockedReason,
    text: blockedReason === null
      ? `Would switch to ${decision.to.join(' -> ')} for a ${(decision.saving * 100).toFixed(1)}% saving.`
      : `Proposal ready but blocked: ${blockedReason}`,
  }
}
