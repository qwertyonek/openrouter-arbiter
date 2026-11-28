/**
 * Guards that money precision cannot regress.
 *
 * The bug this file exists for: the UI formatted prices with toFixed(3) and totals
 * with toFixed(4), so $0.11738 rendered as $0.117 and $8.36863449 as $8.3686. Both
 * looked authoritative and both contradicted the stored value - the one failure a
 * spend tool cannot have.
 *
 * These tests read the SOURCE, not the behaviour, because the next regression will
 * not be a changed expectation - it will be a new toFixed() call added by someone
 * formatting a table cell.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

async function sourceFiles() {
  const out = []
  for (const sub of ['lib', join('lib', 'core')]) {
    let names = []
    try {
      names = await readdir(join(root, sub))
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.js')) continue
      out.push({ path: join(sub, name), lines: (await readFile(join(root, sub, name), 'utf8')).split('\n') })
    }
  }
  return out
}

/** Strip comments so prose about a bug is not mistaken for the bug. */
function codeOf(line) {
  const trimmed = line.trim()
  if (trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) return ''
  return line.replace(/\/\/.*$/, '')
}

test('no shipped source rounds money with toFixed', async () => {
  const offenders = []
  for (const file of await sourceFiles()) {
    file.lines.forEach((line, index) => {
      const code = codeOf(line)
      if (!/\btoFixed\s*\(/.test(code)) return
      // A PERCENTAGE is not money: rounding "12.5%" loses nothing an operator acts
      // on. The rule targets dollar values, where a rounded digit contradicts the
      // stored amount.
      if (/%|\*\s*100/.test(code)) return
      offenders.push(`${file.path}:${index + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(offenders, [], `toFixed rounds money; format exactly instead:\n${offenders.join('\n')}`)
})

test('the money path never scales a float by 1e12', async () => {
  // BigInt(Math.round(x * 1e12)) was the original conversion. It is a picodollar off
  // in edge cases and, worse, it teaches the next reader that floats belong in the
  // money path. parsePrice converts the decimal string exactly instead.
  const offenders = []
  for (const file of await sourceFiles()) {
    file.lines.forEach((line, index) => {
      const code = codeOf(line)
      if (/Math\.round\([^)]*\*\s*1e12/.test(code)) {
        offenders.push(`${file.path}:${index + 1}: ${line.trim()}`)
      }
    })
  }
  assert.deepEqual(offenders, [], `scale through parsePrice(String(x)) instead:\n${offenders.join('\n')}`)
})

test('perMillion returns a string, never a Number', async () => {
  const { perMillion } = await import('../lib/core/pricing.js')
  const value = perMillion(117_380n)
  assert.equal(typeof value, 'string', 'a Number would be rounded by any later toFixed or JSON step')
  assert.equal(value, '0.11738')
})

test('a five-decimal price survives the full round trip', async () => {
  const { parsePrice, perMillion, formatUsd } = await import('../lib/core/pricing.js')
  const pico = parsePrice('0.00000011738')
  assert.equal(perMillion(pico), '0.11738', 'per-million must keep all five decimals')
  assert.equal(formatUsd(pico), '$0.00000011738', 'the per-token amount must stay exact too')
  // The two representations must agree exactly, not approximately.
  assert.equal(pico * 1_000_000n, parsePrice('0.11738'))
})

test('a real balance keeps every digit through the subtraction', async () => {
  const { deriveRemaining } = await import('../lib/index.js')
  // The live account figures: $65 purchased, $56.63136551 used.
  const remaining = deriveRemaining({ total_credits: 65, total_usage: 56.63136551 })
  assert.equal(remaining.display, '$8.36863449', 'the balance must not be rounded')
  assert.equal(remaining.pico, '8368634490000', 'and the integer must be exact too')
})
