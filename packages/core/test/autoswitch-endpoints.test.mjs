import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// modelEndpoints ALREADY unwraps data.endpoints and returns a plain array.
// The auto-switch block unwrapped it a second time, so targetEndpoints was always
// empty and the entire feature was dead code: it produced no proposal, no decision,
// and returned autoSwitch: null forever. Nothing failed, nothing logged - the
// panel simply never had anything to show.
const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

test('the auto-switch block does not unwrap modelEndpoints a second time', () => {
  assert.doesNotMatch(
    source,
    /Array\.isArray\(payload\?\.data\?\.endpoints\)/,
    'modelEndpoints returns the endpoint array itself; unwrapping payload.data.endpoints again always yields undefined',
  )
})

test('modelEndpoints is awaited directly into targetEndpoints', () => {
  assert.match(
    source,
    /targetEndpoints = await client\.modelEndpoints\(targetModel, \{ key \}\)/,
    'the endpoint list must come straight from the client call',
  )
})
