import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The presets route computed autoSwitch and then never put it in the response, so
// the panel could not answer "did anything propose a reroute". This guards the
// contract at the source level because the response object is built inline.
const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

test('the presets response carries the autoSwitch decision', () => {
  // Anchor on the route’s own closing marker rather than on the first mention.
  const routeEnd = source.indexOf("}, 'presets')")
  assert.ok(routeEnd > 0, 'the presets route must exist')
  const routeStart = source.lastIndexOf('route(ROUTES.presets', routeEnd)
  assert.ok(routeStart > 0, 'the presets route start must be found')

  const body = source.slice(routeStart, routeEnd)
  assert.match(
    body,
    /\bautoSwitch,/,
    'autoSwitch must be returned; computing it and dropping it hides every decision from the panel',
  )
})

test('the presets response no longer claims writes are unimplemented', () => {
  // The note said "Writes are not implemented" while allowApply was true and
  // writePreset existed. A stale note is worse than no note: it told the operator
  // the opposite of what the code does.
  assert.doesNotMatch(source, /Writes are not implemented/)
})
