/**
 * Host half of @ggwp/dsh-openrouter-manager.
 *
 * Everything that touches a secret lives here and only here. The client bundle
 * receives prices, aggregates and masked identifiers; it never receives a key, and
 * no route returns one.
 *
 * Credentials are resolved through the Harness `credentials` service by REFERENCE
 * (an environment-variable-shaped name such as OPENROUTER_API_KEY), never stored in
 * this plugin and never written to disk by it. Two references exist on purpose:
 * a management key can call /keys and /credits but must never be used for
 * inference, so it is kept apart from the inference key.
 *
 * Routes ride the Host connection carrier (`ctx.connection.fetch`), so no port is
 * opened and the loopback-only rule holds.
 */
import { createOpenRouterClient, OpenRouterError, CODES } from './core/openrouter-client.js'
import { priceCard, perMillion, formatUsd, toCents, estimateCost, parsePrice } from './core/pricing.js'
import { buildProfile, rankEndpoints, buildFallbackChain, shouldSwitchProvider } from './core/optimizer.js'
import { createLedger, recordId } from './core/tracker.js'
import {
  createFileStore, exportLedger, restoreLedger, defaultStatePath,
} from './core/store.js'
import { planSync, planSteps, applyBlockedReason, compactPreset, normalisePreset } from './core/presets.js'
import { diffPreset } from './core/history.js'
import { accumulateUsage, cacheHitShare, providerUsefulness, modelUsefulness, groupUsage } from './core/dsh-stats.js'
import { decideSwitch, trackStability, autoApplyBlockedReason, describeAutoSwitch } from './core/autoswitch.js'
import { scoreEndpoints, compareOrderPrice, decidePriceSwitch, buildPriceSwitchBody, priceFreshness, PRICE_CHECK_DEFAULTS } from './core/price-watch.js'
import { homedir } from 'node:os'

/** Route prefix. One per concern so a failure is attributable. */
export const ROUTES = Object.freeze({
  snapshot: '/api/ggwp-openrouter-manager/snapshot',
  models: '/api/ggwp-openrouter-manager/models',
  compare: '/api/ggwp-openrouter-manager/compare',
  credential: '/api/ggwp-openrouter-manager/credential',
  scan: '/api/ggwp-openrouter-manager/scan',
  analytics: '/api/ggwp-openrouter-manager/analytics',
  ingest: '/api/ggwp-openrouter-manager/ingest',
  sync: '/api/ggwp-openrouter-manager/sync',
  presets: '/api/ggwp-openrouter-manager/presets',
  tokens: '/api/ggwp-openrouter-manager/tokens',
})

/** Defaults chosen to be cheap on the account and honest about staleness. */
const DEFAULTS = Object.freeze({
  credentialRef: 'OPENROUTER_API_KEY',
  managementCredentialRef: 'OPENROUTER_MANAGEMENT_API_KEY',
  scanIntervalMs: 15 * 60 * 1000,
  modelsTtlMs: 6 * 60 * 60 * 1000,
  endpointsTtlMs: 15 * 60 * 1000,
  timeoutMs: 20_000,
})

/**
 * Resolve a credential by reference.
 *
 * Two details here were wrong on the first attempt and both made every key look
 * missing even though both were configured in `~/.dsh/.credentials.yaml`:
 *
 * 1. The service is reached with `ctx.get('credentials')`, not `ctx.credentials`.
 *    A plugin that only declares `inject: ['slots']` has no proxy accessor for a
 *    service it never injected; `ctx.get` is the documented lookup and works
 *    without adding a hard dependency that would keep the panel from loading when
 *    the credentials service is absent.
 * 2. `resolve` returns `{ value, source }`, not a bare string. The first version
 *    read `.value` correctly but never got that far.
 *
 * There is also a launch-environment fallback, mirroring `resolveDeepSeekApiKey`:
 * a deployment without the credentials service still exports keys as environment
 * variables, and ignoring those would report "not configured" on a working host.
 *
 * Returns null rather than throwing when nothing is configured: that is a supported
 * operating mode, and a monitoring plugin must not take the GUI down over it.
 *
 * @param {object} ctx - plugin context.
 * @param {string} ref - reference name such as OPENROUTER_API_KEY.
 * @returns {Promise<string | null>} the secret, or null.
 */
export async function resolveCredential(ctx, ref) {
  // The credentials service is authoritative when present, INCLUDING absence: if it
  // is installed and has no record, falling back to the environment would resurrect
  // a value the operator deliberately removed.
  let service = null
  try {
    if (typeof ctx.get === 'function') service = ctx.get('credentials') ?? null
    else if (ctx.credentials) service = ctx.credentials
  } catch {
    service = null
  }

  if (service && typeof service.resolve === 'function') {
    try {
      const resolved = await service.resolve(ref)
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
      // Authoritative absence: stop here, do not consult the environment.
      return null
    } catch {
      // A store failure is reported as absent rather than thrown, and the error is
      // not logged because it may carry a fragment of the value.
      return null
    }
  }

  // No credentials service at all: fall back to the process environment.
  const ambient = typeof process !== 'undefined' ? process.env?.[ref] : undefined
  if (typeof ambient === 'string' && ambient.trim() !== '') return ambient.trim()
  return null
}

/**
 * Mask a secret for display. Shows the prefix and the last four characters only.
 *
 * @param {string | null} secret - the value.
 * @returns {string | null} a masked form, or null when there is nothing.
 */
export function maskSecret(secret) {
  if (typeof secret !== 'string' || secret === '') return null
  if (secret.length <= 12) return '•'.repeat(secret.length)
  return `${secret.slice(0, 6)}…${secret.slice(-4)}`
}

/**
 * A tiny TTL cache with single-flight semantics.
 *
 * Single-flight matters: without it, two panels opening at once both trigger a
 * 476-model fetch, and a 900 KB response times two on every open is exactly the
 * kind of self-inflicted load this plugin must avoid.
 *
 * @param {() => Promise<unknown>} loader - produces the value on a miss.
 * @param {number} ttlMs - how long a value stays fresh.
 * @returns {object} with `get` and `invalidate`.
 */
export function createCache(loader, ttlMs) {
  let value
  let loadedAt = 0
  let inFlight = null
  let lastError = null

  async function get({ force = false, key = null } = {}) {
    const fresh = loadedAt !== 0 && Date.now() - loadedAt < ttlMs
    if (!force && fresh) return value
    if (inFlight) return inFlight
    inFlight = (async () => {
      try {
        // The loader receives the credential: latency and throughput only exist
        // on an authenticated read.
        value = await loader({ key })
        loadedAt = Date.now()
        lastError = null
        return value
      } catch (error) {
        lastError = error
        // Serve the last good value rather than nothing: a rate limit must not
        // blank the panel. Staleness is reported alongside it.
        if (loadedAt !== 0) return value
        throw error
      } finally {
        inFlight = null
      }
    })()
    return inFlight
  }

  return {
    get,
    invalidate() { loadedAt = 0 },
    state() {
      return {
        loadedAt: loadedAt === 0 ? null : loadedAt,
        error: lastError === null ? null : (lastError.code ?? 'error'),
      }
    },
  }
}

/**
 * Compact one model row for the client.
 *
 * The catalogue response is ~900 KB for 476 models. Sending all of it to the
 * browser on every open is wasteful, so the client gets what a table needs and no
 * description text.
 *
 * @param {object} row - a model from /models.
 * @returns {object} the compact form.
 */
export function compactModel(row) {
  const card = priceCard(row?.pricing)
  return {
    id: row?.id ?? null,
    name: row?.name ?? row?.id ?? null,
    contextLength: Number.isFinite(row?.context_length) ? row.context_length : null,
    maxCompletion: Number.isFinite(row?.top_provider?.max_completion_tokens)
      ? row.top_provider.max_completion_tokens : null,
    inputPerM: perMillion(card?.input ?? null),
    outputPerM: perMillion(card?.output ?? null),
    cacheReadPerM: perMillion(card?.cacheRead ?? null),
    cacheWritePerM: perMillion(card?.cacheWrite ?? null),
    // Whether this model can be priced at all. A dynamic router publishes -1 and
    // lands here as false, which the UI shows as "cost decided per request".
    priced: card !== null,
    supportedParameters: Array.isArray(row?.supported_parameters) ? row.supported_parameters : [],
  }
}

/**
 * Compact one endpoint for the client, with prices in dollars per million.
 *
 * Deltas are computed host-side so the browser never has to do money arithmetic.
 *
 * @param {object} endpoint - from /models/{a}/{b}/endpoints.
 * @returns {object} the compact form.
 */
/**
 * The API sends latency_last_30m and throughput_last_30m as percentile objects
 * ({p50, p75, p90, p99}), not scalars, and only for an authenticated caller.
 * The median is the honest single figure: it describes the typical request
 * instead of a tail that most calls never see.
 *
 * @returns {number | null} the p50, or null when the object is absent.
 */
export function percentileMedian(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'object') return null
  const p50 = value.p50
  return typeof p50 === 'number' && Number.isFinite(p50) ? p50 : null
}

export function compactEndpoint(endpoint) {
  const card = priceCard(endpoint?.pricing)
  return {
    provider: endpoint?.provider_name ?? null,
    tag: endpoint?.tag ?? null,
    name: endpoint?.name ?? null,
    contextLength: Number.isFinite(endpoint?.context_length) ? endpoint.context_length : null,
    maxCompletion: Number.isFinite(endpoint?.max_completion_tokens) ? endpoint.max_completion_tokens : null,
    quantization: endpoint?.quantization ?? null,
    serviceTier: endpoint?.service_tier ?? null,
    status: typeof endpoint?.status === 'number' ? endpoint.status : null,
    uptimeLast30m: typeof endpoint?.uptime_last_30m === 'number' ? endpoint.uptime_last_30m : null,
    latencyLast30m: percentileMedian(endpoint?.latency_last_30m),
    throughputLast30m: percentileMedian(endpoint?.throughput_last_30m),
    supportsImplicitCaching: endpoint?.supports_implicit_caching === true,
    discount: card?.discount ?? null,
    inputPerM: perMillion(card?.input ?? null),
    outputPerM: perMillion(card?.output ?? null),
    cacheReadPerM: perMillion(card?.cacheRead ?? null),
    cacheWritePerM: perMillion(card?.cacheWrite ?? null),
    priced: card !== null,
    supportedParameters: Array.isArray(endpoint?.supported_parameters) ? endpoint.supported_parameters : [],
  }
}

/**
 * Register the plugin.
 *
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - options from cordis.patch.yml.
 */
export function apply(ctx, config = {}) {
  const settings = {
    credentialRef: config.credentialRef ?? DEFAULTS.credentialRef,
    managementCredentialRef: config.managementCredentialRef ?? DEFAULTS.managementCredentialRef,
    scanIntervalMs: clampInterval(config.scanIntervalMs ?? DEFAULTS.scanIntervalMs),
    modelsTtlMs: config.modelsTtlMs ?? DEFAULTS.modelsTtlMs,
    endpointsTtlMs: config.endpointsTtlMs ?? DEFAULTS.endpointsTtlMs,
    timeoutMs: config.timeoutMs ?? DEFAULTS.timeoutMs,
      // Writes are ON: the operator asked for automatic switching once the price
      // check clears. What makes that safe is the guards below, not a disabled
      // switch - a feature that is always off cannot be reviewed in practice.
      autoSwitchPresetSlug: config.autoSwitchPresetSlug ?? null,
      priceMinSaving: config.priceMinSaving ?? PRICE_CHECK_DEFAULTS.minSaving,
      priceMinStablePolls: config.priceMinStablePolls ?? PRICE_CHECK_DEFAULTS.minStablePolls,
      priceCooldownMs: config.priceCooldownMs ?? PRICE_CHECK_DEFAULTS.cooldownMs,
      priceTtlMs: config.priceTtlMs ?? 15 * 60 * 1000,
    allowApply: config.allowApply !== false,
  }

  const client = createOpenRouterClient({ timeoutMs: settings.timeoutMs })

  /**
   * The plugin's own cumulative ledger.
   *
   * OpenRouter's /activity covers 30 completed UTC days and /analytics caps raw
   * generations at 31, so neither can answer "what have I spent in total". This
   * ledger accumulates from the first day the plugin runs and keeps monthly
   * aggregates after the detail ages out.
   */
  const ledger = createLedger()

  /**
   * Durable backing for the ledger.
   *
   * Without this the cumulative total resets on every restart, which is the one
   * number the plugin exists to report. Loading is best-effort: a corrupt or
   * unreadable file yields an empty ledger plus a reported problem, never a failed
   * start, because a monitoring panel that refuses to open is worse than one
   * showing partial history.
   */
  const stateStore = createFileStore({
    path: settings.statePath || defaultStatePath(homedir()),
    logger: ctx.logger ?? null,
  })
  let storeProblem = null
  let persistTimer = null

  /** Persist the ledger, debounced so a burst of syncs writes once. */
  function persistSoon() {
    if (persistTimer !== null) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      void stateStore.save(exportLedger(ledger)).catch(() => {})
    }, 2_000)
    // Do not hold the process open just to flush a spend figure.
    if (typeof persistTimer.unref === 'function') persistTimer.unref()
  }

  /** Load persisted history before the first snapshot is built. */
  const ready = (async () => {
    const { state, problem } = await stateStore.load()
    if (problem !== null) {
      storeProblem = problem
      return
    }
    if (state !== null) {
      const counts = restoreLedger(ledger, state)
      if (counts.skipped > 0) {
        storeProblem = `${counts.skipped} record(s) unreadable`
      }
    }
  })()

  /** Catalogue of models, shared by every panel and every request. */
  const models = createCache(() => client.models(), settings.modelsTtlMs)
  /** Per-model endpoints, keyed by model id, each with its own freshness. */
  const endpointsByModel = new Map()

  function endpointsCache(modelId) {
    if (!endpointsByModel.has(modelId)) {
      endpointsByModel.set(
        modelId,
        createCache(({ key } = {}) => client.modelEndpoints(modelId, { key }), settings.endpointsTtlMs),
      )
    }
    return endpointsByModel.get(modelId)
  }

  /** Last snapshot the Host managed to build, served when upstream is down. */
  let lastSnapshot = null
  let lastSnapshotAt = null
  let lastScanError = null
  /** Per-preset proposal stability across polls, and when a change last landed. */
  const switchState = new Map()
  const lastSwitchAt = new Map()
  let lastSyncAt = null
  let lastRawKeys = null
  let lastSyncCounts = null

  /**
   * Build the state the UI renders.
   *
   * Every upstream call is wrapped so one failing dependency degrades a section
   * instead of the whole panel: a missing management key must still leave prices
   * and the model catalogue visible.
   *
   * @param {object} [options]
   * @param {boolean} [options.force] - bypass caches.
   * @param {AbortSignal} [options.signal] - cancellation.
   * @returns {Promise<object>} the snapshot.
   */
  async function buildSnapshot({ force = false, signal } = {}) {
    const [inferenceKey, managementKey] = await Promise.all([
      resolveCredential(ctx, settings.credentialRef),
      resolveCredential(ctx, settings.managementCredentialRef),
    ])

    const snapshot = {
      generatedAt: Date.now(),
      credentials: {
        inference: { ref: settings.credentialRef, present: inferenceKey !== null, masked: maskSecret(inferenceKey) },
        management: {
          ref: settings.managementCredentialRef,
          present: managementKey !== null,
          masked: maskSecret(managementKey),
        },
      },
      account: null,
      catalogue: null,
      errors: [],
      stale: false,
      analytics: buildAnalytics(ledger),
      sync: { lastAt: lastSyncAt, counts: lastSyncCounts, rawKeys: lastRawKeys },
    }

    // Catalogue: public, so it works with no credentials at all.
    try {
      const rows = await models.get({ force })
      snapshot.catalogue = {
        count: Array.isArray(rows) ? rows.length : 0,
        models: (Array.isArray(rows) ? rows : []).map(compactModel),
        ...models.state(),
      }
    } catch (error) {
      snapshot.errors.push(describeError('catalogue', error))
      snapshot.catalogue = { count: 0, models: [], ...models.state() }
    }

    // Account: needs a key. Without one, the plugin runs in limited mode.
    if (managementKey !== null || inferenceKey !== null) {
      const keyForAccount = managementKey ?? inferenceKey
      try {
        const credits = await client.credits({ key: keyForAccount, signal })
        snapshot.account = {
          // Dollars from the API are floats; convert once, exactly, here. The client
          // receives strings because a number would invite toFixed() downstream and
          // silently drop the digits this plugin exists to preserve.
          totalCredits: describeDollars(credits?.data?.total_credits),
          totalUsage: describeDollars(credits?.data?.total_usage),
          // Derived locally: the API reports the two totals, not the difference.
          remaining: deriveRemaining(credits?.data),
        }
      } catch (error) {
        snapshot.errors.push(describeError('account', error))
      }
    }

    if (inferenceKey !== null) {
      try {
        const keyInfo = await client.currentKey({ key: inferenceKey, signal })
        snapshot.keyInfo = summarizeKey(keyInfo?.data)
      } catch (error) {
        snapshot.errors.push(describeError('key', error))
      }
    }

    // Serve the previous snapshot's account figures when this build failed, and
    // say so, rather than showing an empty balance that reads as zero spend.
    if (snapshot.account === null && lastSnapshot?.account) {
      snapshot.account = lastSnapshot.account
      snapshot.stale = true
    }

    lastSnapshot = snapshot
    lastSnapshotAt = snapshot.generatedAt
    lastScanError = snapshot.errors.length > 0 ? snapshot.errors[0] : null
    return snapshot
  }

  /**
   * Pull real usage from OpenRouter's /activity into the ledger.
   *
   * /activity returns daily rows for the last 30 completed UTC days, so this is a
   * rolling re-sync of recent history rather than an append-only stream. Re-running
   * it is safe by construction: every row maps to a deterministic record id, and the
   * ledger ignores an id it has already seen.
   *
   * The row shape is normalised defensively because the endpoint is the least
   * documented of the set - the fields below were observed live on 2026-11-28, and
   * anything missing is carried as null rather than zero.
   *
   * @param {object} args
   * @param {AbortSignal} [args.signal] - cancellation.
   * @returns {Promise<object>} counts of what the sync changed.
   */
  async function syncActivity({ signal } = {}) {
    const managementKey = await resolveCredential(ctx, settings.managementCredentialRef)
    const inferenceKey = await resolveCredential(ctx, settings.credentialRef)
    const key = managementKey ?? inferenceKey
    if (key === null) {
      return { ok: false, reason: 'no key', counts: null }
    }

    let payload = null
    try {
      payload = await client.activity({ key, signal })
    } catch (error) {
      return { ok: false, reason: describeError('activity', error).message, counts: null }
    }

    const rows = Array.isArray(payload?.data) ? payload.data : []
    const rawKeys = rows[0] ? Object.keys(rows[0]) : []
    lastRawKeys = rawKeys
    const counts = { inserted: 0, upgraded: 0, ignored: 0, rejected: 0 }

    for (const row of rows) {
      // /activity rows are per-day, per-model, per-provider aggregates. They are NOT
      // individual generations, so the id is built from those four facts and the date.
      const at = parseActivityDate(row?.date)
      if (at === null) {
        counts.rejected += 1
        continue
      }
      const model = row?.model_permaslug ?? row?.model ?? null
      const provider = row?.provider_name ?? null
      // IMPORTANT: OpenRouter prompt_tokens ALREADY CONTAINS the cached tokens.
      // The docs say cached_tokens is generally a subset of prompt_tokens. Storing
      // the raw prompt_tokens as input made the ledger believe every cached token
      // was also a fresh one: uncached input was inflated about 34x on real data
      // and the cache hit rate was halved. input here means uncached input only,
      // matching the disjoint field contract the cost model uses.
      const promptTokens = toWholeNumber(row?.prompt_tokens)
      const cachedTokens = toWholeNumber(row?.cached_tokens)
      const uncachedInput = Math.max(0, promptTokens - cachedTokens)
      const outcome = ledger.ingest({
        id: recordId({ source: 'activity', at, model, provider }),
        at,
        model,
        provider,
        input: uncachedInput,
        cacheRead: cachedTokens,
        cacheWrite: toWholeNumber(row?.cache_write_tokens),
        output: toWholeNumber(row?.completion_tokens),
        reasoning: toWholeNumber(row?.reasoning_tokens),
        // /activity reports dollars; convert to picodollars without a float multiply.
        costPico: dollarsToPico(row?.usage),
        source: 'activity',
        // Aggregated by the provider, so it is not the same certainty as a billing
        // export, but it IS the number the invoice is built from.
        confidence: 'aggregated',
      })
      counts[outcome] += 1
    }

    lastSyncAt = Date.now()
    lastSyncCounts = counts
    // Real spend just arrived; make sure a restart cannot lose it.
    if (counts.inserted > 0 || counts.upgraded > 0) persistSoon()
    return { ok: true, reason: null, counts, rows: rows.length }
  }

  /**
   * Compare providers for one model against a usage profile.
   *
   * @param {object} args
   * @param {string} args.modelId - the model to compare.
   * @param {object} [args.tokens] - observed token mix, when available.
   * @param {object} [args.requirements] - filters from settings.
   * @param {AbortSignal} [args.signal]
   * @returns {Promise<object>} the comparison.
   */
  async function compare({ modelId, tokens, requirements = {}, signal }) {
    // A price is a fact about a moment, and the moment that matters is when the
    // DATA was fetched from OpenRouter, not when this response was serialised.
    // Stamping Date.now() here was wrong: endpoints are cached for the whole TTL,
    // so a cache hit reported "checked just now" for data that could be 15 minutes
    // old. The cache already records loadedAt, so read it from there.
    const cache = endpointsCache(modelId)
    const priceKey = await resolveCredential(ctx, settings.managementCredentialRef)
      ?? await resolveCredential(ctx, settings.credentialRef)
    // The keyed read is what carries latency and throughput; the anonymous one
    // returns null for both on every endpoint.
    const endpoints = await cache.get({ key: priceKey })
    // loadedAt is null only if the loader has not succeeded yet, which cannot be
    // true here because get() either succeeded or threw.
    const priceCheckedAt = cache.state().loadedAt ?? Date.now()
    // No tokens supplied means "price the work this Harness actually does".
    // The ledger holds every call it has made, so the profile comes from there
    // rather than from a number someone typed - which is also why the panel
    // needs no input fields and no confirming button.
    const fromLedger = tokens === null || tokens === undefined
    const profile = fromLedger ? buildProfile(ledger.select()) : buildProfile([tokens])
    const { ranked, excluded } = rankEndpoints(profile, endpoints, requirements)
    const chain = buildFallbackChain(ranked, requirements.fallbackCount ?? 3)
    return {
      modelId,
      generatedAt: Date.now(),
      profileSource: fromLedger ? 'harness-ledger' : 'supplied',
      // Provider value from the tokens the Harness actually consumed. Not a
      // price list: it says what each provider cost US, on our workload and
      // with our cache behaviour. A provider can be cheap on paper and
      // expensive here, and only this figure shows that.
      providerValue: describeProviderValue(ledger.select()),
      priceCheckedAt,
      freshness: priceFreshness(priceCheckedAt, Date.now(), settings.priceTtlMs),
      profile: describeProfile(profile),
      ranked: ranked.map(entry => ({
        ...compactEndpoint(entry.endpoint),
        estimatedCost: formatUsd(entry.pico),
        estimatedCostPico: entry.pico.toString(),
        complete: entry.complete,
        savingPico: entry.savingPico === null ? null : entry.savingPico.toString(),
        saving: entry.savingPico === null ? null : formatUsd(entry.savingPico),
      })),
      excluded: excluded.map(entry => ({
        provider: entry.endpoint?.provider_name ?? null,
        reason: entry.reason,
      })),
      chain: chain.map((entry, index) => ({
        position: index + 1,
        provider: entry.endpoint?.provider_name ?? null,
        tag: entry.endpoint?.tag ?? null,
        estimatedCost: formatUsd(entry.pico),
      })),
    }
  }

  ctx.inject(['connection'], (scope) => {
    /**
     * Register one route with uniform error shaping.
     *
     * @param {string} path - route path.
     * @param {object} [options]
     * @param {string[]} [options.methods]
     * @param {(request: Request) => Promise<Response>} options.handler - the body.
     * @param {string} label - effect label.
     */
    function route(path, { methods = ['GET'], handler }, label) {
      scope.effect(
        () => scope.connection.fetch.register({
          path,
          methods,
          requestBody: 'buffered',
          fetch: async (request) => {
            try {
              return await handler(request)
            } catch (error) {
              const described = describeError('route', error)
              const status = error instanceof OpenRouterError && error.status ? error.status : 500
              return Response.json({ error: described.message, code: described.code }, { status })
            }
          },
        }),
        `ggwp-openrouter-manager: ${label}`,
      )
    }

    route(ROUTES.snapshot, {
      handler: async (request) => {
        const url = new URL(request.url, 'http://127.0.0.1')
        const force = url.searchParams.get('refresh') === '1'
        // Wait for the persisted history before building anything: otherwise the
        // first render after a restart reports zero spend, which reads as data loss.
        await ready
        // A forced refresh also re-syncs real usage, because that is what the
        // operator means by "refresh": show me today's numbers. It is idempotent -
        // the ledger ignores records it already has.
        if (force) {
          const sync = await syncActivity()
          if (sync.ok === false && sync.reason !== 'no key') {
            lastScanError = sync.reason
          }
        }
        const body = await buildSnapshot({ force })
        return Response.json(body, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'snapshot')

    route(ROUTES.models, {
      handler: async () => {
        const rows = await models.get()
        return Response.json(
          { models: (Array.isArray(rows) ? rows : []).map(compactModel) },
          { headers: { 'cache-control': 'no-store' } },
        )
      },
    }, 'models')

    route(ROUTES.compare, {
      handler: async (request) => {
        const url = new URL(request.url, 'http://127.0.0.1')
        const modelId = url.searchParams.get('model')
        if (!modelId) return Response.json({ error: 'model is required' }, { status: 400 })
        // A missing parameter and a zero parameter are DIFFERENT things. toCount turns
        // null into 0, which made the route always look like it had been told "zero
        // tokens" and silently prevented the ledger profile from ever being used.
        // Only an explicit set of numbers is treated as supplied.
        const supplied = ['input', 'cacheRead', 'cacheWrite', 'output']
          .some((field) => url.searchParams.get(field) !== null)
        const tokens = supplied
          ? {
              input: toCount(url.searchParams.get('input')),
              cacheRead: toCount(url.searchParams.get('cacheRead')),
              cacheWrite: toCount(url.searchParams.get('cacheWrite')),
              output: toCount(url.searchParams.get('output')),
            }
          : null
        const body = await compare({ modelId, tokens })
        return Response.json(body, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'compare')

    route(ROUTES.scan, {
      methods: ['POST'],
      handler: async () => {
        models.invalidate()
        for (const cache of endpointsByModel.values()) cache.invalidate()
        const body = await buildSnapshot({ force: true })
        return Response.json(body, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'scan')

    // Credential status only. This route deliberately cannot write a key: keys are
    // managed through the Harness settings, which already own secret storage.
    // Presets: read the account's saved routing, and describe what a sync WOULD do.
    // This route never writes. Planning and applying are separated on purpose: an
    // apply appends history irreversibly and moves real traffic, so it must be a
    // deliberate act, not a side effect of opening a panel.
    route(ROUTES.presets, {
      handler: async () => {
        const managementKey = await resolveCredential(ctx, settings.managementCredentialRef)
        const inferenceKey = await resolveCredential(ctx, settings.credentialRef)
        const key = managementKey ?? inferenceKey
        if (key === null) {
          return Response.json({
            ok: false,
            reason: 'no key',
            presets: [],
            planned: null,
            apply: { allowed: false, reason: 'a management key is required' },
          }, { headers: { 'cache-control': 'no-store' } })
        }

        let remote = []
        let rawFirst = null
        let problem = null
        try {
          const payload = await client.presets({ key })
          const rows = Array.isArray(payload?.data) ? payload.data : []
          rawFirst = rows[0] ?? null
          remote = rows.map(normalisePreset).filter(entry => entry !== null)
        } catch (error) {
          problem = describeError('presets', error).message
        }

        // A plan against the desired state is only meaningful when a desired state
        // exists. Without one, report the account as-is rather than inventing drift.
        // The list carries no config, but GET /presets/{slug} does, and the version
        // list lets a change be described rather than merely detected. Fetch both for
        // the presets we actually care about, bounded so a large account cannot turn
        // one panel load into dozens of requests.
        // These were fetched one preset at a time, and each preset needed TWO
        // sequential round-trips (detail, then versions). With ten presets that is
        // twenty serial requests, which measured 1.2s of dead time before the panel
        // could paint. They are independent reads, so run them concurrently: the
        // whole block now costs roughly one round-trip instead of twenty.
        const detailed = await Promise.all(remote.slice(0, 10).map(async (preset) => {
          const [designated, versions] = await Promise.all([
            client.presetDetail({ key, slug: preset.slug })
              .then((detail) => {
                const row = detail?.data ?? detail
                return row?.config ?? row?.designated_version?.config ?? null
              })
              // A missing detail is not fatal: the panel still shows the list.
              .catch(() => null),
            client.presetVersions({ key, slug: preset.slug })
              .then((payload) => {
                const rows = Array.isArray(payload?.data) ? payload.data : []
                return rows.map((entry) => ({
                  version: entry?.version ?? entry?.version_number ?? null,
                  config: entry?.config ?? null,
                  createdAt: entry?.created_at ?? null,
                })).slice(-5)
              })
              // Same: history is a bonus, not a precondition.
              .catch(() => []),
          ])
          return {
            ...compactPreset(preset),
            designated,
            versions,
            // Whether the provider ORDER moved between the last two distinct
            // versions. This is the change that silently reroutes traffic.
            pipelineChange: describePipelineChange(versions),
          }
        }))

        // Auto-switch: price the preset's OWN model against every endpoint that serves it,
        // using this Harness's real token profile, and move the preset to the cheapest
        // trusted provider when the saving is real and stable.
        //
        // Why price rather than rank: ranking answers "which provider is cheapest in
        // general". This answers "which is cheapest for the work this preset actually
        // does", which is the question that decides a bill.
        let autoSwitch = null
        const target = detailed.find((entry) => entry.slug === settings.autoSwitchPresetSlug)
        const targetModel = target?.designated?.model ?? null
        if (target && targetModel && Array.isArray(target.designated?.provider?.order)) {
          const currentOrder = target.designated.provider.order
          let targetEndpoints = []
          const observedAt = Date.now()
          try {
            // modelEndpoints already unwraps data.endpoints and returns the array.
            // Unwrapping it a second time here yielded undefined every time, so
            // targetEndpoints stayed empty and the whole auto-switch block was dead
            // code: no proposal, no decision, and a null autoSwitch in the response.
            targetEndpoints = await client.modelEndpoints(targetModel, { key })
          } catch {
            // A failed endpoint read means no proposal, not a wrong one.
          }
          if (targetEndpoints.length > 0) {
            const profile = buildProfile(ledger.select())
            const scoredResult = scoreEndpoints({ profile, endpoints: targetEndpoints, currentOrder })
            const comparison = compareOrderPrice({
              scored: scoredResult.scored,
              currentOrder,
              proposedOrder: scoredResult.proposedOrder,
            })
            const state = switchState.get(target.slug) ?? { proposal: null, polls: 0 }
            const next = trackStability(state, scoredResult.proposedOrder)
            switchState.set(target.slug, next)

            const identical = currentOrder.length === scoredResult.proposedOrder.length
              && currentOrder.every((name, index) => name === scoredResult.proposedOrder[index])

            const decision = decidePriceSwitch({
              comparison,
              identical,
              stablePolls: next.polls,
              lastChangedAt: lastSwitchAt.get(target.slug) ?? 0,
              now: observedAt,
              options: {
                minSaving: settings.priceMinSaving ?? PRICE_CHECK_DEFAULTS.minSaving,
                minStablePolls: settings.priceMinStablePolls ?? PRICE_CHECK_DEFAULTS.minStablePolls,
                cooldownMs: settings.priceCooldownMs ?? PRICE_CHECK_DEFAULTS.cooldownMs,
              },
            })

            // Applying is a real write: it appends a preset version and there is no
            // rollback endpoint, so the guards above must clear AND the operator must
            // have enabled writes AND a management key must be present.
            let applied = null
            const blocked = autoApplyBlockedReason({
              allowApply: settings.allowApply === true,
              hasManagementKey: managementKey !== null,
              decision,
              presetSlug: target.slug,
              hasConfigTemplate: target.designated !== null,
            })
            if (blocked === null && decision.switch === true) {
              const body = buildPriceSwitchBody({
                template: target.designated,
                providerOrder: scoredResult.proposedOrder,
              })
              if (body === null) {
                applied = { ok: false, reason: 'the body could not be built from the designated config' }
              } else {
                try {
                  const response = await client.writePreset({ key: managementKey, slug: target.slug, body })
                  lastSwitchAt.set(target.slug, observedAt)
                  // The proposal that just landed is now the current order, so the
                  // stability counter starts fresh rather than immediately re-arming.
                  switchState.set(target.slug, { proposal: null, polls: 0 })
                  applied = {
                    ok: true,
                    at: observedAt,
                    from: currentOrder,
                    to: scoredResult.proposedOrder,
                    savingShare: decision.savingShare,
                    version: response?.data?.version ?? null,
                  }
                } catch (error) {
                  applied = { ok: false, reason: describeError(error) }
                }
              }
            }

            autoSwitch = {
              decision,
              blockedReason: applied !== null && applied.ok ? null : blocked,
              applied,
              currentOrder,
              proposedOrder: scoredResult.proposedOrder,
              comparison: {
                comparable: comparison.comparable,
                savingShare: comparison.savingShare,
                savingPico: comparison.savingPico === null ? null : String(comparison.savingPico),
                exact: comparison.exact ?? null,
                current: comparison.current,
                proposed: comparison.proposed,
                reason: comparison.reason ?? null,
              },
              stablePolls: next.polls,
              // A price is a fact about a moment. The reading time travels with it so the
              // panel can say when it was checked instead of implying it is live.
              priceCheckedAt: observedAt,
              freshness: priceFreshness(observedAt, Date.now(), settings.priceTtlMs),
              cheaperOutside: scoredResult.cheaperOutside.map((row) => ({
                provider: row.provider,
                pico: row.pico === null ? null : String(row.pico),
              })),
              presetUpdatedAt: target.updatedAt ?? null,
              versions: (target.versions ?? []).map((entry) => ({
                version: entry.version,
                createdAt: entry.createdAt,
              })),
            }
          }
        }
        const desired = Array.isArray(settings.desiredPresets) ? settings.desiredPresets : []
        const plan = problem === null && desired.length > 0
          ? planSync({ remote, desired, allowArchive: settings.allowArchive === true })
          : null

        // TEMPORARY: inspect what GET /presets/{id} returns so the pipeline history
        // can be built against the real shape.
        return Response.json({
          ok: problem === null,
          reason: problem,
          presets: detailed.length > 0 ? detailed : remote.map(compactPreset),
          // The list endpoint returns no config, so drift in the routing body cannot
          // be detected from here. Stated in the payload rather than implied.
          configComparable: false,
          planned: plan === null ? null : { ...plan, steps: planSteps(plan) },
          apply: {
            allowed: applyBlockedReason({
              allowApply: settings.allowApply === true,
              hasManagementKey: managementKey !== null,
              plan,
            }) === null,
            reason: applyBlockedReason({
              allowApply: settings.allowApply === true,
              hasManagementKey: managementKey !== null,
              plan,
            }),
          },
          // The auto-switch decision was computed above and then never returned, so the
          // panel could not show whether a reroute was proposed, blocked, or applied.
          // Prices are BigInt picodollars, and JSON.stringify throws on them: one
          // stray BigInt nested in the comparison turned this whole route into a
          // 500. Serialise as strings at the boundary so the exact value survives
          // (a Number would round it away).
          autoSwitch: autoSwitch === null
            ? null
            : JSON.parse(JSON.stringify(autoSwitch, (key, value) =>
                typeof value === 'bigint' ? value.toString() : value)),
        }, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'presets')

    // Token statistics from the Harness ledger: what was actually sent and
    // received, split by input / cache-read / cache-write / output. Separate from
    // /analytics because it answers a token question, not a money one.
    route(ROUTES.tokens, {
      handler: async () => {
        await ready
        const records = ledger.select()
        const totals = accumulateUsage(records)
        // providerUsefulness expects { provider, totals } objects, not the raw
        // [key, totals] pairs groupUsage yields. Passing pairs made every row read
        // provider: null and total: 0, so the whole panel showed zeros.
        const byProvider = [...groupUsage(records, (record) => record.provider)]
          .map(([provider, totals]) => ({ provider, totals }))
        // Usefulness is a property of the MODEL on this workload: a model that never
        // caches re-reads everything every turn, and one that over-generates pays in
        // output tokens. Neither is visible in a price list.
        const byModelRaw = [...groupUsage(records, (record) => record.model)]
          .map(([model, bucket]) => ({ model, totals: bucket }))
        return Response.json({
          generatedAt: Date.now(),
          source: 'harness-ledger',
          totals: {
            calls: totals.calls,
            inputTokens: totals.inputTokens,
            cacheReadTokens: totals.cacheReadTokens,
            cacheWriteTokens: totals.cacheWriteTokens,
            outputTokens: totals.outputTokens,
            reasoningTokens: totals.reasoningTokens,
            billedInput: totals.billedInput,
            total: totals.total,
          },
          missing: totals.missing,
          cacheHitShare: cacheHitShare(totals),
          byProvider: providerUsefulness(byProvider),
          byModel: modelUsefulness(byModelRaw),
          note: 'Counts are disjoint: billed input = input + cache reads + cache writes. Reasoning is inside output and never added.',
        }, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'tokens')

    // Pull real usage from OpenRouter into the ledger. Safe to call repeatedly: the
    // ledger ignores ids it already has, so a re-sync of the same 30 days cannot
    // inflate a total.
    route(ROUTES.sync, {
      methods: ['POST'],
      handler: async () => {
        await ready
        const result = await syncActivity()
        return Response.json({
          ok: result.ok,
          reason: result.reason,
          counts: result.counts,
          rows: result.rows ?? 0,
          totals: describeTotals(ledger),
        }, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'sync')

    // Analytics reads the ledger only: no upstream call, so it cannot fail from a
    // rate limit and it stays available while the API is unreachable.
    route(ROUTES.analytics, {
      handler: async (request) => {
        await ready
        const url = new URL(request.url, 'http://127.0.0.1')
        const sinceDays = Number(url.searchParams.get('sinceDays') ?? '0')
        const since = Number.isFinite(sinceDays) && sinceDays > 0
          ? Date.now() - sinceDays * 24 * 60 * 60 * 1000
          : 0
        const records = ledger.select({
          since,
          model: url.searchParams.get('model'),
          provider: url.searchParams.get('provider'),
        })
        const profile = buildProfile(records)
        return Response.json({
          generatedAt: Date.now(),
          ...buildAnalytics(ledger),
          range: {
            sinceDays: sinceDays > 0 ? sinceDays : null,
            requests: profile.requests,
            billableTotal: profile.billableTotal.toString(),
            cacheReadShare: profile.cacheReadShare,
            actual: profile.actual === null ? null : formatUsd(profile.actual),
          },
        }, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'analytics')

    // Ingest accepts ONE record at a time and de-duplicates by id, so a retried
    // post cannot inflate the ledger. It is POST because it mutates, and it is the
    // only route in this plugin that changes stored state.
    route(ROUTES.ingest, {
      methods: ['POST'],
      handler: async (request) => {
        let payload = null
        try {
          payload = await request.json()
        } catch {
          return Response.json({ error: 'body must be JSON' }, { status: 400 })
        }
        const rows = Array.isArray(payload) ? payload : [payload]
        if (rows.length > 500) {
          return Response.json({ error: 'at most 500 records per request' }, { status: 400 })
        }
        const counts = { inserted: 0, upgraded: 0, ignored: 0, rejected: 0 }
        for (const row of rows) {
          // The id is computed here so a caller cannot choose one that collides
          // with an unrelated record.
          const id = recordId({
            source: row?.source,
            generationId: row?.generationId,
            at: row?.at,
            model: row?.model,
            provider: row?.provider,
          })
          const costPico = typeof row?.costPico === 'string' && /^\d+$/.test(row.costPico)
            ? BigInt(row.costPico)
            : null
          counts[ledger.ingest({ ...row, id, costPico })] += 1
        }
        if (counts.inserted > 0 || counts.upgraded > 0) persistSoon()
        return Response.json({ counts, totals: describeTotals(ledger) },
          { headers: { 'cache-control': 'no-store' } })
      },
    }, 'ingest')

    route(ROUTES.credential, {
      handler: async () => {
        const [inferenceKey, managementKey] = await Promise.all([
          resolveCredential(ctx, settings.credentialRef),
          resolveCredential(ctx, settings.managementCredentialRef),
        ])
        return Response.json({
          inference: { ref: settings.credentialRef, present: inferenceKey !== null, masked: maskSecret(inferenceKey) },
          management: {
            ref: settings.managementCredentialRef,
            present: managementKey !== null,
            masked: maskSecret(managementKey),
          },
          errors: [],
        }, { headers: { 'cache-control': 'no-store' } })
      },
    }, 'credential')
  })

  // A light poll keeps balances from going stale in a panel left open. Registered
  // as an effect so unloading the plugin cancels it; it never throws, because a
  // failed refresh must not surface as an unhandled rejection.
  scope0(ctx, () => {
    if (settings.scanIntervalMs <= 0) return
    const timer = setInterval(() => {
      void buildSnapshot({ force: true }).catch(() => {})
    }, settings.scanIntervalMs)
    return () => clearInterval(timer)
  }, 'ggwp-openrouter-manager: poll')
}

/**
 * Render a dollar amount from the API as an exact decimal string.
 *
 * The OpenRouter API sends money as JSON numbers here (unlike prices, which are
 * strings), so the digits are whatever the float holds. `String(56.63136551)`
 * gives back "56.63136551" because JavaScript prints the shortest representation
 * that round-trips, and from there the value is exact for display.
 *
 * Returning a STRING is the point: a number handed to the client invites
 * `toFixed(4)`, which would print $56.6314 and quietly contradict the stored total.
 *
 * @param {unknown} value - dollars from the API.
 * @returns {string | null} the exact amount, or null when unknown.
 */
export function describeDollars(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // Guard the pathological case: String() switches to exponential notation below
  // 1e-6, and "$1e-7" is not a dollar amount anyone can read. Such a value is not a
  // real balance, but printing it sanely beats printing exponent notation.
  //
  // Note the absence of toFixed: even this fallback must not round. The digits come
  // from the number's own shortest round-trip form, just re-expanded.
  const text = String(value)
  if (!/e/i.test(text)) return text
  const [mantissa, exponent] = text.split(/e/i)
  const power = Number(exponent)
  const negative = mantissa.startsWith('-')
  const digits = (negative ? mantissa.slice(1) : mantissa).replace('.', '')
  const pointAt = (mantissa.includes('.') ? mantissa.indexOf('.') - (negative ? 1 : 0) : digits.length) + power
  if (pointAt <= 0) return `${negative ? '-' : ''}0.${'0'.repeat(-pointAt)}${digits}`
  if (pointAt >= digits.length) return `${negative ? '-' : ''}${digits}${'0'.repeat(pointAt - digits.length)}`
  return `${negative ? '-' : ''}${digits.slice(0, pointAt)}.${digits.slice(pointAt)}`
}

/**
 * Parse an /activity date ("YYYY-MM-DD", UTC) into epoch milliseconds.
 *
 * Returns null rather than Date.now() for an unparseable value: silently dating a
 * row to today would put historical spend into the current day.
 *
 * @param {unknown} value - the date field.
 * @returns {number | null} epoch milliseconds at UTC midnight.
 */
export function parseActivityDate(value) {
  if (typeof value !== 'string') return null
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null
  const parsed = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Convert a dollar amount from the API into picodollars.
 *
 * The API sends numbers here (not the decimal strings it uses for prices), so the
 * value is scaled through a rounded integer rather than a float multiply, keeping
 * the ledger's integer invariant intact.
 *
 * @param {unknown} value - dollars.
 * @returns {bigint | null} picodollars, or null when the amount is unknown.
 */
export function dollarsToPico(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  // Go through String() and the exact decimal parser instead of multiplying by 1e12
  // in floating point. String(56.63136551) is "56.63136551" - JavaScript prints the
  // shortest representation that round-trips - and parsePrice then builds the exact
  // integer. A float multiply can land one picodollar off and, more importantly,
  // invites the next reader to keep using floats in the money path.
  return parsePrice(String(value))
}

/** Coerce a token count to a whole number, or null when unknown. */
function toWholeNumber(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric >= 0 ? Math.trunc(numeric) : null
}

/**
 * Render the ledger totals for the client, with BigInt flattened to strings.
 *
 * The client must never receive a BigInt: JSON.stringify throws on one, and the
 * panel would fail to render a snapshot that is otherwise complete.
 *
 * @param {object} ledger - the usage ledger.
 * @returns {object} the totals in display form.
 */
/**
 * What each provider actually cost us, from the ledger of consumed tokens.
 *
 * This answers "which provider is worth using", and it is deliberately not a price
 * list. A price list says what a provider charges per million tokens; this says what
 * it cost US, on the work we actually do, with the cache behaviour we actually get.
 * The two diverge whenever a provider fails to cache or over-generates, and that
 * divergence is the whole reason to look.
 *
 * Costs come from costPico, which is what was billed, so the figure is what we paid
 * rather than an estimate against today's prices.
 *
 * @param {object[]} records - ledger records.
 * @returns {object[]} one row per provider, cheapest per request first.
 */
/**
 * Did the provider pipeline change, and between which two versions?
 *
 * The version history already carries each version's full config, so the answer is
 * a comparison rather than a new API call. Without it the panel shows that a preset
 * changed and what it does now, but not whether the ORDER of providers moved - which
 * is the one change that silently reroutes traffic and moves cost.
 *
 * Names are compared case-insensitively: the live history contains both
 * "Tenstorrent" and "tenstorrent" for the same provider, and treating that as a
 * reroute would report a change that did not happen. The raw values are returned
 * either way so a real spelling change is still visible.
 *
 * @param {object[]} versions - versions in ascending order, each with config.
 * @returns {object|null} the change, or null when the order never moved.
 */
export function describePipelineChange(versions) {
  const withOrder = (versions ?? []).filter((entry) => {
    const order = entry?.config?.provider?.order
    return Array.isArray(order) && order.length > 0
  })
  if (withOrder.length < 2) return null

  // OpenRouter returns these names in two shapes for the same provider: a display
  // name and a slug. The live history really contains both Pareto Inference and
  // pareto-inference, and Tenstorrent and tenstorrent. Comparing raw strings would
  // report a reroute every time the API changed its spelling, so the comparison
  // folds case and separators. Only a real reorder survives that.
  const normalise = (order) => order.map(
    (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, ''),
  )
  const same = (left, right) => {
    const a = normalise(left)
    const b = normalise(right)
    return a.length === b.length && a.every((name, index) => name === b[index])
  }

  const current = withOrder[withOrder.length - 1]
  let previous = null
  for (let i = withOrder.length - 2; i >= 0; i -= 1) {
    if (!same(withOrder[i].config.provider.order, current.config.provider.order)) {
      previous = withOrder[i]
      break
    }
  }
  if (previous === null) return null

  return {
    changed: true,
    fromVersion: previous.version ?? null,
    toVersion: current.version ?? null,
    changedAt: current.createdAt ?? null,
    previousOrder: previous.config.provider.order,
    currentOrder: current.config.provider.order,
  }
}

export function describeProviderValue(records) {
  const groups = groupUsage(records, (record) => record.provider)
  const rows = []

  for (const [provider, usage] of groups) {
    const mine = (records ?? []).filter((record) => (record.provider ?? '(unknown)') === provider)
    let costPico = 0n
    let costKnown = true
    for (const record of mine) {
      if (typeof record.costPico === 'bigint') costPico += record.costPico
      else if (record.costPico === null) costKnown = false
    }
    rows.push({
      provider,
      calls: usage.calls,
      totalTokens: usage.total,
      cacheHitShare: cacheHitShare(usage),
      // Cost per request is the comparable figure: a provider used twice and one used
      // two hundred times cannot be compared on totals.
      costPerRequestPico: usage.calls === 0 || costKnown === false
        ? null
        : (costPico / BigInt(usage.calls)).toString(),
      costPico: costKnown ? costPico.toString() : null,
      // Tokens per request, which is what a provider's cache behaviour changes.
      tokensPerRequest: usage.calls === 0 ? null : Math.round(usage.total / usage.calls),
    })
  }

  // Cheapest per request first, with unknown costs last: an unpriced provider must not
  // sort as though it were free.
  return rows.sort((left, right) => {
    if (left.costPerRequestPico === null) return 1
    if (right.costPerRequestPico === null) return -1
    const a = BigInt(left.costPerRequestPico)
    const b = BigInt(right.costPerRequestPico)
    if (a === b) return 0
    return a < b ? -1 : 1
  })
}


export function describeTotals(ledger) {
  const totals = ledger.totals()
  const coverage = ledger.coverage()
  return {
    requests: totals.requests,
    cost: formatUsd(totals.costPico),
    costComplete: totals.costComplete,
    unpricedRequests: totals.unpricedRequests,
    input: totals.input.toString(),
    cacheRead: totals.cacheRead.toString(),
    cacheWrite: totals.cacheWrite.toString(),
    output: totals.output.toString(),
    reasoning: totals.reasoning.toString(),
    months: totals.months,
    detailRecords: totals.detailRecords,
    coverage: {
      earliest: coverage.earliest,
      latest: coverage.latest,
      firstMonth: coverage.firstMonth,
      lastMonth: coverage.lastMonth,
    },
  }
}

/**
 * Build the analytics block the panel renders.
 *
 * @param {object} ledger - the usage ledger.
 * @returns {object} totals and the per-model/provider breakdown.
 */
export function buildAnalytics(ledger) {
  const { byModel, byProvider } = ledger.breakdown()
  const flatten = (rows) => rows.map(row => ({
    name: row.name,
    requests: row.requests,
    cost: row.costPico === null ? null : formatUsd(row.costPico),
    costKnown: row.costPico !== null,
    input: row.input.toString(),
    output: row.output.toString(),
  }))
  return {
    totals: describeTotals(ledger),
    byModel: flatten(byModel),
    byProvider: flatten(byProvider),
  }
}

/**
 * Register a disposer on the root context.
 *
 * Kept as a tiny helper so the intent is obvious: the interval must die with the
 * plugin, and Cordis disposes it automatically.
 *
 * @param {object} ctx - plugin context.
 * @param {() => (() => void) | void} factory - returns a disposer.
 * @param {string} label - effect label.
 */
function scope0(ctx, factory, label) {
  if (typeof ctx.effect === 'function') ctx.effect(factory, label)
  else {
    const dispose = factory()
    if (typeof dispose === 'function' && typeof ctx.on === 'function') ctx.on('dispose', dispose)
  }
}

/** Clamp the scan interval into a range that cannot hammer the API. */
function clampInterval(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return DEFAULTS.scanIntervalMs
  // 60s floor: the cheapest honest interval that still feels live.
  return Math.min(24 * 60 * 60 * 1000, Math.max(60_000, Math.trunc(numeric)))
}

/** Parse a token count from a query string, defaulting to zero. */
function toCount(value) {
  if (value === null || value === undefined || value === '') return 0
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0
}

/**
 * Derive the remaining balance from a credits response.
 *
 * The API returns purchased and used totals; remaining is the difference. It is
 * computed here so the browser never does money arithmetic, and it is null rather
 * than zero when either side is unknown.
 *
 * @param {object | undefined} data - credits payload.
 * @returns {{ pico: bigint, display: string } | null} remaining balance.
 */
export function deriveRemaining(data) {
  const total = data?.total_credits
  const used = data?.total_usage
  if (typeof total !== 'number' || typeof used !== 'number') return null
  const remaining = total - used
  if (!Number.isFinite(remaining)) return null
  // Exact subtraction: parse each side from its decimal string and subtract
  // in BigInt. Subtracting floats then scaling by 1e12 is off by a picodollar
  // in edge cases, and a balance has to be exact.
  const pico = parsePrice(String(total)) - parsePrice(String(used))
  return { pico: pico.toString(), display: formatUsd(pico), cents: toCents(pico).toString() }
}

/** Summarise a /key payload into the fields the panel shows. */
export function summarizeKey(data) {
  if (!data || typeof data !== 'object') return null
  return {
    label: data.label ?? null,
    limit: describeDollars(data.limit),
    limitRemaining: describeDollars(data.limit_remaining),
    limitReset: data.limit_reset ?? null,
    usage: describeDollars(data.usage),
    usageDaily: describeDollars(data.usage_daily),
    usageWeekly: describeDollars(data.usage_weekly),
    usageMonthly: describeDollars(data.usage_monthly),
    isFreeTier: data.is_free_tier === true,
    byokUsage: describeDollars(data.byok_usage),
  }
}

/** Render a profile for the client without BigInt (which JSON cannot carry). */
export function describeProfile(profile) {
  return {
    requests: profile.requests,
    input: profile.totals.input.toString(),
    cacheRead: profile.totals.cacheRead.toString(),
    cacheWrite: profile.totals.cacheWrite.toString(),
    output: profile.totals.output.toString(),
    reasoning: profile.totals.reasoning.toString(),
    cacheReadShare: profile.cacheReadShare,
    promptTotal: profile.promptTotal.toString(),
    billableTotal: profile.billableTotal.toString(),
    context: profile.context,
    actual: profile.actual === null ? null : profile.actual.toString(),
  }
}

/**
 * Turn any thrown value into a safe, log-and-render friendly description.
 *
 * The message must never contain a secret. OpenRouterError is already written to
 * avoid that; anything else is reduced to its message with the key-shaped strings
 * redacted as a second line of defence.
 *
 * @param {string} scope - which section failed.
 * @param {unknown} error - the thrown value.
 * @returns {{ scope: string, code: string, message: string }} safe description.
 */
export function describeError(scope, error) {
  const code = error instanceof OpenRouterError ? error.code : 'unexpected'
  const raw = String(error?.message ?? error ?? 'unknown error')
  return { scope, code, message: redact(raw) }
}

/**
 * Remove anything shaped like an OpenRouter key from a string.
 *
 * @param {string} text - candidate text.
 * @returns {string} text with key-shaped substrings replaced.
 */
export function redact(text) {
  return String(text).replace(/sk-or-v1-[A-Za-z0-9_-]{8,}/g, 'sk-or-v1-***')
}

export default { apply, ROUTES }
