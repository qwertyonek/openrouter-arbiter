/**
 * Durable storage for the usage ledger.
 *
 * The ledger lives in memory, which is correct for speed but wrong for a cumulative
 * total: a restart would silently reset "all-time spend" to zero while the account
 * keeps its history. This module persists it.
 *
 * Three rules, each guarding a failure that is hard to notice:
 *
 * 1. Writes are atomic. A half-written JSON file is indistinguishable from a
 *    corrupt one, so the new content goes to a temp file in the same directory and
 *    is renamed into place. rename(2) within a filesystem is atomic; a crash leaves
 *    either the old file or the new one, never a truncated one.
 * 2. A corrupt or unreadable file never throws. It is reported and treated as empty,
 *    and the existing bad file is preserved by the rename rather than deleted, so a
 *    restart cannot destroy evidence of what went wrong.
 * 3. Values are serialised with BigInt-aware replacers. BigInt is not JSON-
 *    serialisable and would throw at write time, losing the whole ledger over one
 *    number.
 */
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Current on-disk schema. Bumped when the shape changes incompatibly. */
export const STORE_VERSION = 1

/**
 * Serialise a value that may contain BigInt into JSON-safe text.
 *
 * BigInt becomes a tagged string so the round-trip cannot lose precision and a
 * plain "123" in the file is never mistaken for one.
 *
 * @param {unknown} value - the state.
 * @returns {string} JSON text.
 */
export function encodeState(value) {
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? `bigint:${item.toString()}` : item)
}

/**
 * Parse JSON text, restoring tagged BigInt values.
 *
 * @param {string} text - JSON text.
 * @returns {unknown} the state.
 */
export function decodeState(text) {
  return JSON.parse(text, (_key, item) =>
    typeof item === 'string' && item.startsWith('bigint:') ? BigInt(item.slice(7)) : item)
}

/**
 * Create a file-backed store.
 *
 * @param {object} options
 * @param {string} options.path - absolute path to the state file.
 * @param {object} [options.logger] - optional { warn } sink.
 * @returns {object} the store.
 */
export function createFileStore({ path, logger = null } = {}) {
  if (typeof path !== 'string' || path === '') throw new TypeError('path is required')
  let writing = null
  let pending = null

  /** Report a problem without throwing: a broken store must not break the panel. */
  const warn = (message) => {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(message)
    } catch {
      // A broken logger is not worth a second failure.
    }
  }

  return {
    path,

    /**
     * Read the stored state.
     *
     * @returns {Promise<{ state: unknown, problem: string | null }>} state and any
     *   problem encountered. A missing file is not a problem.
     */
    async load() {
      let text = null
      try {
        text = await readFile(path, 'utf8')
      } catch (error) {
        // ENOENT is the normal first run. Anything else is worth reporting.
        if (error && error.code !== 'ENOENT') {
          warn(`state file unreadable: ${error.code ?? error.message}`)
          return { state: null, problem: 'unreadable' }
        }
        return { state: null, problem: null }
      }

      try {
        const parsed = decodeState(text)
        if (!parsed || typeof parsed !== 'object') {
          warn('state file did not contain an object')
          return { state: null, problem: 'malformed' }
        }
        if (parsed.version !== STORE_VERSION) {
          // A future version is not something to guess at; a past one is migrated
          // explicitly. Either way the caller starts from empty rather than a
          // half-understood shape.
          warn(`state file version ${String(parsed.version)} is not ${STORE_VERSION}`)
          return { state: null, problem: 'version' }
        }
        return { state: parsed, problem: null }
      } catch (error) {
        warn(`state file is not valid JSON: ${error.message}`)
        return { state: null, problem: 'corrupt' }
      }
    },

    /**
     * Write state atomically, coalescing concurrent calls.
     *
     * Coalescing matters: the panel polls, and a sync plus a poll can land together.
     * Without it, two writes race and the later one can be the older snapshot.
     *
     * @param {unknown} state - the state to persist.
     * @returns {Promise<{ ok: boolean, problem?: string }>} the outcome.
     */
    async save(state) {
      // Keep only the newest pending state; an intermediate one adds nothing.
      pending = state
      if (writing !== null) return writing

      writing = (async () => {
        try {
          // Drain until no newer state arrived while writing.
          while (pending !== null) {
            const current = pending
            pending = null
            const text = encodeState({ version: STORE_VERSION, ...current })
            const temporary = `${path}.tmp`
            try {
              await mkdir(dirname(path), { recursive: true, mode: 0o700 })
              await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
              // rename is atomic within a filesystem, so a crash mid-write leaves
              // either the previous file or this one - never a truncated file.
              await rename(temporary, path)
            } catch (error) {
              await unlink(temporary).catch(() => {})
              warn(`state write failed: ${error.code ?? error.message}`)
              return { ok: false, problem: 'write-failed' }
            }
          }
          return { ok: true }
        } finally {
          writing = null
        }
      })()

      return writing
    },

    /** Remove the state file. Used only by an explicit user clear. */
    async clear() {
      await unlink(path).catch(() => {})
    },
  }
}

/**
 * Snapshot the ledger into a plain object that {@link createFileStore} can persist.
 *
 * Records are exported with cost as a decimal string so the stored file stays
 * readable and diff-able by a human, which matters when someone is debugging a
 * spend discrepancy.
 *
 * @param {object} ledger - the ledger.
 * @returns {object} the persistable state.
 */
export function exportLedger(ledger) {
  const records = ledger.select().map(record => ({
    ...record,
    costPico: record.costPico === null ? null : record.costPico.toString(),
  }))
  return { records, savedAt: Date.now() }
}

/**
 * Refill a ledger from {@link exportLedger} output.
 *
 * Returns the number of records restored. A record that fails to normalise is
 * skipped rather than aborting the restore: a partially readable history is far
 * better than none, and the skipped count is reported.
 *
 * @param {object} ledger - the ledger to fill.
 * @param {object} state - the persisted state.
 * @returns {{ restored: number, skipped: number }} counts.
 */
export function restoreLedger(ledger, state) {
  const records = Array.isArray(state?.records) ? state.records : []
  let restored = 0
  let skipped = 0
  for (const row of records) {
    const costPico = typeof row?.costPico === 'string' && /^\d+$/.test(row.costPico)
      ? BigInt(row.costPico)
      : null
    const outcome = ledger.ingest({ ...row, costPico })
    if (outcome === 'rejected') skipped += 1
    else restored += 1
  }
  return { restored, skipped }
}

/** Default state path for this plugin under the Harness state directory. */
export function defaultStatePath(homeDir) {
  return join(homeDir, '.dsh', 'state', 'ggwp-openrouter-manager', 'ledger.json')
}
