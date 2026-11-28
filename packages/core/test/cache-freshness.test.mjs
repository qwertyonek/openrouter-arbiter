import test from 'node:test'
import assert from 'node:assert/strict'
import { createCache } from '../lib/index.js'
import { priceFreshness } from '../lib/core/price-watch.js'

test('a cache hit reports the LOADED time, not the moment of the read', async () => {
  // The bug: compare() stamped Date.now() before awaiting the cache, so every
  // cache hit claimed the prices had just been checked. With a 15 minute TTL the
  // panel could present 15-minute-old prices as freshly verified.
  let loads = 0
  const cache = createCache(async () => {
    loads += 1
    return { price: '0.075' }
  }, 15 * 60 * 1000)

  await cache.get()
  const loadedAt = cache.state().loadedAt
  assert.equal(loads, 1)
  assert.equal(typeof loadedAt, 'number')

  // A second read is served from cache and must expose the same timestamp.
  await new Promise((resolve) => setTimeout(resolve, 25))
  await cache.get()
  assert.equal(loads, 1, 'the loader must not run again inside the TTL')
  assert.equal(cache.state().loadedAt, loadedAt, 'loadedAt must not move on a cache hit')
})

test('a stale cache is reported stale, and a fresh one is not', async () => {
  const cache = createCache(async () => ({ price: '0.075' }), 50)
  await cache.get()
  const loadedAt = cache.state().loadedAt

  const rightAway = priceFreshness(loadedAt, Date.now(), 50)
  assert.equal(rightAway.stale, false)

  await new Promise((resolve) => setTimeout(resolve, 90))
  const later = priceFreshness(cache.state().loadedAt, Date.now(), 50)
  assert.equal(later.stale, true, 'past the TTL the report must say so')
  assert.ok(later.ageMs >= 80, 'and it must expose how old the data actually is')
})

test('a force read moves loadedAt forward', async () => {
  let loads = 0
  const cache = createCache(async () => {
    loads += 1
    return loads
  }, 60_000)
  await cache.get()
  const first = cache.state().loadedAt
  await new Promise((resolve) => setTimeout(resolve, 20))
  await cache.get({ force: true })
  assert.equal(loads, 2)
  assert.ok(cache.state().loadedAt > first, 'a real fetch must update the timestamp')
})
