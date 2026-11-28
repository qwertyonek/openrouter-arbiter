/**
 * Persistence tests.
 *
 * A cumulative total is only as good as its storage, and the storage failures that
 * matter are all silent: a BigInt that throws at write time, a truncated file after
 * a crash, a corrupt file that takes the plugin down with it. Each is covered here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLedger } from '../lib/core/tracker.js'
import {
  createFileStore, encodeState, decodeState, exportLedger, restoreLedger,
  defaultStatePath, STORE_VERSION,
} from '../lib/core/store.js'

/** A scratch directory per test. */
async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'ggwp-store-'))
  return { dir, path: join(dir, 'ledger.json') }
}

const rec = (overrides = {}) => ({
  id: 'gen:1',
  at: Date.parse('2026-11-20T10:00:00Z'),
  model: 'deepseek/deepseek-chat',
  provider: 'DeepInfra',
  input: 1000,
  output: 100,
  costPico: 1_000_000_000n,
  source: 'activity',
  confidence: 'aggregated',
  ...overrides,
})

test('BigInt survives a round trip through JSON', () => {
  // JSON.stringify throws on BigInt, so a naive store would lose the whole ledger
  // over a single cost value. The tag makes the round trip lossless.
  const state = { costPico: 123456789012345678901n, nested: { value: 42n } }
  const text = encodeState(state)
  const back = decodeState(text)
  assert.equal(back.costPico, 123456789012345678901n)
  assert.equal(back.nested.value, 42n)
  // No precision loss: the exact value is recoverable beyond Number.MAX_SAFE_INTEGER.
  assert.equal(back.costPico.toString(), '123456789012345678901')
})

test('a plain numeric string is not mistaken for a BigInt', () => {
  // "123" must stay a string; only the explicit tag is restored.
  const back = decodeState(JSON.stringify({ a: '123', b: 'bigint:123' }))
  assert.equal(back.a, '123')
  assert.equal(back.b, 123n)
})

test('save then load restores the ledger exactly', async () => {
  const { path } = await scratch()
  const store = createFileStore({ path })

  const ledger = createLedger()
  ledger.ingest(rec({ id: 'a', costPico: 1_000_000_000n }))
  ledger.ingest(rec({ id: 'b', costPico: 2_500_000_000n }))
  const before = ledger.totals()

  assert.deepEqual(await store.save(exportLedger(ledger)), { ok: true })

  const restored = createLedger()
  const { state, problem } = await store.load()
  assert.equal(problem, null)
  const counts = restoreLedger(restored, state)
  assert.equal(counts.restored, 2)
  assert.equal(counts.skipped, 0)

  const after = restored.totals()
  assert.equal(after.requests, before.requests)
  assert.equal(after.costPico, before.costPico)
  assert.equal(after.costComplete, before.costComplete)
})

test('a missing file is a normal first run, not an error', async () => {
  const { path } = await scratch()
  const { state, problem } = await createFileStore({ path }).load()
  assert.equal(state, null)
  assert.equal(problem, null, 'a first run must not be reported as a problem')
})

test('a corrupt file is reported and does not throw', async () => {
  const { path } = await scratch()
  await writeFile(path, '{ this is not json', 'utf8')
  const store = createFileStore({ path })

  const { state, problem } = await store.load()
  assert.equal(state, null)
  assert.equal(problem, 'corrupt')

  // The bad file must still be there: destroying the evidence of what went wrong
  // makes a data loss incident impossible to diagnose.
  const still = await readFile(path, 'utf8')
  assert.equal(still, '{ this is not json')
})

test('a version mismatch is refused rather than guessed at', async () => {
  const { path } = await scratch()
  await writeFile(path, JSON.stringify({ version: 99, records: [] }), 'utf8')
  const { state, problem } = await createFileStore({ path }).load()
  assert.equal(state, null)
  assert.equal(problem, 'version')
})

test('the saved file carries a version and is written 0600', async () => {
  const { path } = await scratch()
  await createFileStore({ path }).save({ records: [] })
  const parsed = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(parsed.version, STORE_VERSION)
  // Spend history is not secret in the way a key is, but it is still account data
  // and there is no reason to make it world-readable.
  const mode = (await stat(path)).mode & 0o777
  assert.equal(mode, 0o600, `expected 0600, got 0${mode.toString(8)}`)
})

test('no temp file survives a successful save', async () => {
  const { dir, path } = await scratch()
  await createFileStore({ path }).save({ records: [] })
  // A leftover .tmp next to the state file would be picked up by a backup and
  // restored as the real thing.
  const listing = await readFile(join(dir, 'ledger.json')).catch(() => null)
  assert.notEqual(listing, null)
  const temp = await stat(`${path}.tmp`).catch(() => null)
  assert.equal(temp, null, 'a temp file was left behind')
})

test('concurrent saves coalesce and the last state wins', async () => {
  const { path } = await scratch()
  const store = createFileStore({ path })
  // Simulates a poll landing at the same moment as a sync.
  await Promise.all([
    store.save({ marker: 'first' }),
    store.save({ marker: 'second' }),
    store.save({ marker: 'third' }),
  ])
  const parsed = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(parsed.marker, 'third', 'an older snapshot overwrote a newer one')
})

test('restore skips an unusable record instead of aborting the whole history', async () => {
  const ledger = createLedger()
  const counts = restoreLedger(ledger, {
    records: [
      { ...rec({ id: 'good' }), costPico: '500000000' },
      { id: 'no-timestamp' },
      { ...rec({ id: 'good2' }), costPico: null },
    ],
  })
  assert.equal(counts.restored, 2)
  assert.equal(counts.skipped, 1)
  assert.equal(ledger.totals().requests, 2)
})

test('export produces human-readable decimal costs, not opaque objects', () => {
  const ledger = createLedger()
  ledger.ingest(rec({ costPico: 1_234_000_000_000n }))
  const state = exportLedger(ledger)
  // Someone debugging a spend discrepancy needs to read this file.
  assert.equal(state.records[0].costPico, '1234000000000')
  assert.equal(typeof state.records[0].costPico, 'string')
})

test('clear removes the file so a deliberate reset survives a restart', async () => {
  const { path } = await scratch()
  const store = createFileStore({ path })
  await store.save({ records: [] })
  await store.clear()
  assert.equal(await stat(path).catch(() => null), null)
})

test('the default state path is under the Harness home directory', () => {
  const path = defaultStatePath('/root')
  assert.equal(path, '/root/.dsh/state/ggwp-openrouter-manager/ledger.json')
  // It must be inside .dsh, not the working directory: a plugin must not scatter
  // state into whatever repository happens to be open.
  assert.ok(path.includes('/.dsh/'))
})

test('cleanup scratch directories', async () => {
  // Leftover temp dirs are not a test failure, but proving rm works keeps the
  // helper honest.
  const { dir } = await scratch()
  await rm(dir, { recursive: true, force: true })
  assert.equal(await stat(dir).catch(() => null), null)
})
