/**
 * An append-only event journal for the panel.
 *
 * The panel could show the CURRENT state of everything but not what happened: when a
 * price was read, when the pipeline was rewritten, and why a switch was declined.
 * An operator watching a preset change could not tell whether the plugin, another
 * session or a person caused it - the version list gave a timestamp but no cause.
 *
 * This records the moments worth remembering, in order, with the reason attached.
 * It is deliberately NOT a general log: a per-poll entry would bury the three events
 * that matter under thousands that do not.
 *
 * Persistence is bounded. The journal keeps the most recent JOURNAL_MAX events, so a
 * restart does not erase the history an operator is about to look at.
 */

export const JOURNAL_VERSION = 1

/** How many events are kept. Older events fall off; this is a journal, not an archive. */
export const JOURNAL_MAX = 300

/**
 * The kinds of event worth recording.
 *
 * price-read      a fresh set of prices was fetched and ranked
 * switch-written  a preset was actually rewritten (the irreversible one)
 * switch-declined a switch was considered and refused, with the reason
 * error           a read or write failed
 */
export const JOURNAL_KINDS = Object.freeze([
  'price-read',
  'switch-written',
  'switch-declined',
  'error',
])

export const ALL_JOURNAL_KINDS = Object.freeze([
  ...JOURNAL_KINDS,
  'cooldown',
  'key-created',
  'credential-updated',
  'omniroute-sync',
])

/**
 * Create a journal.
 *
 * @param {object} [options]
 * @param {number} [options.max] - how many events to keep.
 * @returns {object} record, list, clear, size, exportState, restore.
 */
export function createJournal({ max = JOURNAL_MAX } = {}) {
  const events = []
  let sequence = 0

  /**
   * Record one event.
   *
   * An unknown kind is dropped rather than stored: a journal whose vocabulary grows
   * by accident stops being scannable, and a typo would otherwise look like a new
   * event type forever.
   *
   * @param {string} kind - one of JOURNAL_KINDS.
   * @param {object} detail - facts about the event; values must be JSON-safe.
   * @param {number} [at] - event time in ms; defaults to now.
   * @returns {object|null} the stored event, or null when the kind was not accepted.
   */
  function record(kind, detail = {}, at = Date.now()) {
    if (!ALL_JOURNAL_KINDS.includes(kind)) return null
    sequence += 1
    const event = {
      id: sequence,
      kind,
      at: typeof at === 'number' && Number.isFinite(at) ? at : Date.now(),
      detail: detail ?? {},
    }
    events.push(event)
    // Trim from the front: the newest events are the ones an operator needs.
    if (events.length > max) events.splice(0, events.length - max)
    return event
  }

  /**
   * Newest first, optionally filtered.
   *
   * @param {object} [options]
   * @param {string[]} [options.kinds] - only these kinds.
   * @param {number} [options.limit] - at most this many.
   * @param {number} [options.since] - only events at or after this time.
   * @returns {object[]} events, newest first.
   */
  function list({ kinds = null, limit = null, since = null } = {}) {
    let rows = events
    if (Array.isArray(kinds) && kinds.length > 0) rows = rows.filter((row) => kinds.includes(row.kind))
    if (typeof since === 'number' && Number.isFinite(since)) rows = rows.filter((row) => row.at >= since)
    // The limit applies to the NEWEST events, so take the tail before reversing.
    const tail = typeof limit === 'number' && limit >= 0 ? rows.slice(-limit) : rows
    return tail.slice().reverse()
  }

  function clear() { events.length = 0 }

  function size() { return events.length }

  /**
   * Everything needed to restore this journal.
   *
   * @returns {object} the serialisable state.
   */
  function exportState() {
    return { version: JOURNAL_VERSION, sequence, events: events.map((row) => ({ ...row })) }
  }

  /**
   * Restore from exportState output.
   *
   * A malformed or foreign payload is ignored rather than thrown: a corrupt journal
   * must not stop the panel from loading.
   *
   * @param {unknown} state
   * @returns {number} how many events were restored.
   */
  function restore(state) {
    if (state === null || typeof state !== 'object') return 0
    if (state.version !== JOURNAL_VERSION) return 0
    if (!Array.isArray(state.events)) return 0
    const restored = []
    for (const row of state.events) {
      if (row === null || typeof row !== 'object') continue
      if (!ALL_JOURNAL_KINDS.includes(row.kind)) continue
      if (typeof row.at !== 'number' || !Number.isFinite(row.at)) continue
      restored.push({
        id: typeof row.id === 'number' ? row.id : restored.length + 1,
        kind: row.kind,
        at: row.at,
        detail: row.detail !== null && typeof row.detail === 'object' ? row.detail : {},
      })
    }
    const tail = restored.slice(-max)
    events.length = 0
    events.push(...tail)
    sequence = typeof state.sequence === 'number' && state.sequence >= tail.length
      ? state.sequence
      : tail.length
    return tail.length
  }

  return { record, list, clear, size, exportState, restore }
}
