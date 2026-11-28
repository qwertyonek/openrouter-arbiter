/**
 * Typed HTTP client for the OpenRouter API.
 *
 * Design rules this file follows, each because the opposite is a real failure mode
 * for a spend-monitoring tool:
 *
 * - Never log or embed a key. The key is captured once per request from a caller
 *   that resolved it from the credentials service, and it never enters an error
 *   message, a URL, or a returned object.
 * - Distinguish "no key configured" from "key rejected". The first is a normal
 *   limited mode; the second is an auth failure worth surfacing loudly.
 * - Timeout and abort every request. A hung upstream must not stall a scan, and a
 *   plugin unload must cancel work in flight.
 * - Honour Retry-After. Retrying into a 429 is how a monitoring tool gets itself
 *   rate-limited out of the account it is supposed to watch.
 *
 * Endpoints used here were confirmed against the live API on 2026-11-28:
 *   GET /api/v1/models                    200 without a key
 *   GET /api/v1/models/{a}/{b}/endpoints  200 without a key
 *   GET /api/v1/providers                 200 without a key, 124 providers
 *   GET /api/v1/key, /credits, /keys, /activity   401 without a key
 */

/** Base URL. Overridable for tests and for a future mirror. */
export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

/** Errors carry a machine-readable code so the UI can distinguish causes. */
export class OpenRouterError extends Error {
  /**
   * @param {string} message - human-readable, must never contain a key.
   * @param {object} details
   * @param {string} details.code - one of the CODES values.
   * @param {number} [details.status] - HTTP status when there was one.
   * @param {number} [details.retryAfterMs] - parsed Retry-After, when sent.
   * @param {string} [details.endpoint] - path only, never a full URL with query.
   */
  constructor(message, { code, status, retryAfterMs, endpoint } = {}) {
    super(message)
    this.name = 'OpenRouterError'
    this.code = code ?? 'unknown'
    this.status = status
    this.retryAfterMs = retryAfterMs
    this.endpoint = endpoint
  }
}

/** Stable failure codes. The UI switches on these, not on message text. */
export const CODES = Object.freeze({
  NO_KEY: 'no-key',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  RATE_LIMITED: 'rate-limited',
  PAYMENT_REQUIRED: 'payment-required',
  UPSTREAM: 'upstream',
  TIMEOUT: 'timeout',
  ABORTED: 'aborted',
  NETWORK: 'network',
  BAD_RESPONSE: 'bad-response',
})

/**
 * Parse a Retry-After header into milliseconds.
 *
 * The header is either delta-seconds or an HTTP date; both forms appear in the
 * wild, and treating the date form as a number yields a retry 1.7e12 ms from now.
 *
 * @param {string | null} value - raw header value.
 * @returns {number | undefined} milliseconds to wait, when parseable.
 */
export function parseRetryAfter(value) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  if (Number.isFinite(date)) {
    const delta = date - Date.now()
    return delta > 0 ? delta : 0
  }
  return undefined
}

/**
 * Classify an HTTP status into one of {@link CODES}.
 * @param {number} status - HTTP status.
 * @returns {string} a CODES value.
 */
export function classifyStatus(status) {
  if (status === 401) return CODES.UNAUTHORIZED
  if (status === 402) return CODES.PAYMENT_REQUIRED
  if (status === 403) return CODES.FORBIDDEN
  if (status === 404) return CODES.NOT_FOUND
  if (status === 429) return CODES.RATE_LIMITED
  if (status >= 400 && status < 500) return CODES.BAD_RESPONSE
  return CODES.UPSTREAM
}

/**
 * Create a client bound to one base URL and one timeout policy.
 *
 * @param {object} [options]
 * @param {string} [options.baseUrl] - API root.
 * @param {number} [options.timeoutMs] - per-request ceiling.
 * @param {typeof fetch} [options.fetchImpl] - injectable for tests.
 * @returns {object} client with the methods the plugin needs.
 */
export function createOpenRouterClient({
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = 20_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createOpenRouterClient needs a fetch implementation')
  }

  /**
   * Perform one request and return parsed JSON.
   *
   * @param {string} path - path below the base URL, already encoded.
   * @param {object} [options]
   * @param {string | null} [options.key] - resolved key, or null for public calls.
   * @param {AbortSignal} [options.signal] - caller cancellation.
   * @param {'GET'|'POST'|'PATCH'|'PUT'|'DELETE'} [options.method]
   * @param {unknown} [options.body] - JSON body.
   * @param {number} [options.attempt] - internal retry counter.
   * @returns {Promise<unknown>} parsed body.
   */
  async function request(path, { key = null, signal, method = 'GET', body, attempt = 0 } = {}) {
    // A missing key is a supported state, not an error: limited mode must work.
    if (key === null && !isPublicPath(path)) {
      throw new OpenRouterError('No OpenRouter API key is configured', { code: CODES.NO_KEY, endpoint: path })
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const headers = { accept: 'application/json' }
    if (key !== null) headers.authorization = `Bearer ${key}`
    if (body !== undefined) headers['content-type'] = 'application/json'

    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })

      if (!response.ok) {
        const code = classifyStatus(response.status)
        const retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after') ?? null)
        // One retry only, and only for a rate limit with advice, so a scan cannot
        // turn into a retry storm against an account we are trying to protect.
        if (code === CODES.RATE_LIMITED && attempt === 0 && (retryAfterMs === undefined || retryAfterMs <= 5_000)) {
          const wait = retryAfterMs ?? 1_000
          await sleep(wait, controller.signal)
          return request(path, { key, signal, method, body, attempt: attempt + 1 })
        }
        throw new OpenRouterError(`OpenRouter responded ${response.status}`, {
          code, status: response.status, retryAfterMs, endpoint: path,
        })
      }

      // 204 and empty bodies occur on DELETE.
      if (response.status === 204) return null
      const text = await response.text()
      if (text.trim() === '') return null
      try {
        return JSON.parse(text)
      } catch {
        throw new OpenRouterError('OpenRouter returned a body that is not JSON', {
          code: CODES.BAD_RESPONSE, status: response.status, endpoint: path,
        })
      }
    } catch (error) {
      if (error instanceof OpenRouterError) throw error
      if (error?.name === 'AbortError') {
        const aborted = signal?.aborted === true
        throw new OpenRouterError(aborted ? 'Request cancelled' : 'Request timed out', {
          code: aborted ? CODES.ABORTED : CODES.TIMEOUT, endpoint: path,
        })
      }
      // Network-layer failure. The message may contain a hostname; it never
      // contains a key because the key lives only in the header object above.
      throw new OpenRouterError(`Cannot reach OpenRouter: ${String(error?.message ?? error)}`, {
        code: CODES.NETWORK, endpoint: path,
      })
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  return {
    baseUrl,

    /** GET /models - the public catalogue. No key required. */
    async models({ signal } = {}) {
      const data = await request('/models', { signal })
      return Array.isArray(data?.data) ? data.data : []
    },

    /**
     * GET /models/{author}/{slug}/endpoints - per-provider prices for one model.
     * @param {string} modelId - for example "deepseek/deepseek-chat".
     */
    // Latency and throughput are only populated for an authenticated caller. The
    // anonymous read returns them as null for every endpoint (measured 2026-11-28:
    // 0 of 57), which is why these columns looked permanently empty.
    async modelEndpoints(modelId, { signal, key = null } = {}) {
      const path = `/models/${encodePath(modelId)}/endpoints`
      const data = await request(path, { signal, key })
      return Array.isArray(data?.data?.endpoints) ? data.data.endpoints : []
    },

    /** GET /providers - provider metadata, no prices. No key required. */
    async providers({ signal } = {}) {
      const data = await request('/providers', { signal })
      return Array.isArray(data?.data) ? data.data : []
    },

    /** GET /key - the calling key's own state and limits. Requires a key. */
    async currentKey({ key, signal } = {}) {
      return request('/key', { key, signal })
    },

    /** GET /credits - account balance. Requires a management-capable key. */
    async credits({ key, signal } = {}) {
      return request('/credits', { key, signal })
    },

    /**
     * GET /keys - managed key list. Requires a management key.
     *
     * The endpoint paginates by `offset` only: there is no `limit` parameter, and
     * a page is 100 rows. Sending a limit is ignored by the API, so it is not sent.
     */
    async keys({ key, signal, offset = 0 } = {}) {
      return request(`/keys?offset=${offset}`, { key, signal })
    },

    /**
     * POST /keys - create a managed API key. Requires a management key.
     *
     * @param {object} params
     * @param {string} params.key - management key.
     * @param {string} params.name - human label for the key.
     * @param {number|null} [params.limit] - optional credit limit in USD.
     * @param {boolean} [params.includeByok] - whether BYOK spend counts towards limit.
     * @returns {Promise<object>} API response containing { data: { key, name, limit, ... } }
     */
    async createKey({ key, name, limit = null, includeByok = false, signal } = {}) {
      const body = { name }
      if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) body.limit = limit
      if (typeof includeByok === 'boolean') body.include_byok_in_limit = includeByok
      return request('/keys', { key, signal, method: 'POST', body })
    },

    /**
     * DELETE /keys/{hash} - revoke a managed key. Requires a management key.
     */
    async deleteKey({ key, hash, signal } = {}) {
      return request(`/keys/${encodePath(String(hash))}`, { key, signal, method: 'DELETE' })
    },

    /** GET /activity - daily usage for the trailing window. Requires a key. */
    async activity({ key, signal } = {}) {
      return request('/activity', { key, signal })
    },

    /**
     * GET /presets - the account's saved routing presets.
     *
     * Paginates with offset only; a page is 50 by default and at most 100.
     */
    async presets({ key, signal, offset = 0 } = {}) {
      return request(`/presets?offset=${offset}`, { key, signal })
    },

    /**
     * GET /presets/{id} - one preset, including its configuration.
     *
     * The LIST endpoint returns no config, so this is the only way to see what a
     * preset actually does. Takes the preset ID, not the slug.
     */
    async presetDetail({ key, slug, signal } = {}) {
      // BY SLUG, not by id. A first attempt used the preset id and got a 404; the
      // documented route is slug-based and returns the designated version inline.
      return request(`/presets/${encodePath(slug)}`, { key, signal })
    },

    /**
     * GET /presets/{slug}/versions - every version, oldest first.
     *
     * This is what makes pipeline history possible: each version carries the config
     * that was designated at the time, so a change can be DESCRIBED rather than
     * merely detected.
     */
    async presetVersions({ key, slug, signal, offset = 0 } = {}) {
      return request(`/presets/${encodePath(slug)}/versions?offset=${offset}`, { key, signal })
    },

    /** GET /presets/{slug}/versions/{version} - one version with its config. */
    async presetVersion({ key, slug, version, signal } = {}) {
      return request(`/presets/${encodePath(slug)}/versions/${encodePath(String(version))}`, { key, signal })
    },

    /**
     * POST /presets/{slug}/chat/completions - create or update a preset.
     *
     * This is the ONLY write path for presets: there is no PUT and no PATCH. The
     * call also creates a new version, which is why the caller must have an explicit
     * plan and permission before reaching here.
     */
    async writePreset({ key, slug, body, signal } = {}) {
      return request(`/presets/${encodePath(slug)}/chat/completions`, {
        key, signal, method: 'POST', body,
      })
    },

    /** POST /presets/{slug}/restore - unarchive without creating a version. */
    async restorePreset({ key, slug, signal } = {}) {
      return request(`/presets/${encodePath(slug)}/restore`, {
        key, signal, method: 'POST', body: {},
      })
    },

    /**
     * DELETE /presets/{slug} - ARCHIVES the preset.
     *
     * The slug stays taken afterwards; this is not a delete in the usual sense and
     * a new preset cannot reuse the name.
     */
    async archivePreset({ key, slug, signal } = {}) {
      return request(`/presets/${encodePath(slug)}`, { key, signal, method: 'DELETE' })
    },
  }
}

/**
 * Whether a path is safe to call without a key.
 *
 * Deny by default: a new authenticated endpoint must be listed here explicitly
 * before the no-key path can reach it.
 *
 * @param {string} path - request path.
 * @returns {boolean} true when the endpoint is public.
 */
function isPublicPath(path) {
  if (path === '/models' || path === '/providers') return true
  // A model id is "author/slug", so the endpoints route carries TWO segments
  // after /models. Matching only one silently turned a public endpoint into an
  // authenticated one, which the tests caught: a keyless catalogue scan failed
  // with "no key configured" instead of returning prices.
  return /^\/models\/[^/?]+\/[^/?]+\/endpoints$/.test(path)
}

/**
 * Encode a model id for use as two path segments.
 *
 * Model ids are "author/slug" and both halves must survive encoding; `url`
 * fragments and slashes inside a slug are not valid today, but encoding each
 * segment separately keeps a future one from escaping the path.
 *
 * @param {string} modelId - the model identifier.
 * @returns {string} encoded path segments joined by a slash.
 */
export function encodePath(modelId) {
  return String(modelId).split('/').map(encodeURIComponent).join('/')
}

/**
 * Abortable sleep.
 * @param {number} ms - milliseconds.
 * @param {AbortSignal} [signal] - cancellation.
 * @returns {Promise<void>} resolves after the delay or rejects on abort.
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new OpenRouterError('Cancelled', { code: CODES.ABORTED }))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(new OpenRouterError('Cancelled', { code: CODES.ABORTED }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
