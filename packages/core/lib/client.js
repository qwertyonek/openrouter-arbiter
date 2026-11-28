window.__ModuleLoader__.load({
  id: '@ggwp/dsh-openrouter-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useRef } = React

    /** Slot id shared by the sidebar row and this page. The key must match. */
    const PANEL_ID = 'ggwp-openrouter-manager'

    const SNAPSHOT = '/api/ggwp-openrouter-manager/snapshot'
    const COMPARE = '/api/ggwp-openrouter-manager/compare'
    const SCAN = '/api/ggwp-openrouter-manager/scan'

    /** Poll the account block only; the catalogue is cached host-side for hours. */
    const POLL_MS = 60_000

    // Money values arrive from the Host already formatted as exact decimal STRINGS.
    // Nothing here rounds: a price shown as $0.11738 must be that price, and
    // toFixed(3) would have printed $0.117 while the ledger stored 0.11738.
    const money = (value) => {
      if (typeof value === 'string' && value !== '') return `$${value}`
      // A raw number should never reach the UI, but if it does, print it exactly
      // rather than rounding it into something that looks authoritative.
      if (typeof value === 'number' && Number.isFinite(value)) return `$${String(value)}`
      return '–'
    }
    // Kept as aliases so the call sites read naturally.
    const usd = money
    const perM = money
    const count = (value) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '–')
    // Dates ALWAYS carry a time. A bare date cannot distinguish a price change from
    // this morning from one last week, and catching exactly that is the point.
    const when = (value) => {
      if (value === null || value === undefined) return '–'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '–'
      const pad = (n) => String(n).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }
    // One decimal place, produced without toFixed so the money guard in the tests
    // can stay a simple "no toFixed in shipped code" rule.
    const pct = (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '–'
      const tenths = Math.trunc(value * 1000) / 10
      return `${tenths}%`
    }

    const styles = {
      page: {
        height: '100%', overflowY: 'auto', overflowX: 'hidden', padding: '20px 24px 48px',
        font: '13px/1.5 var(--dsh-font-family, system-ui, sans-serif)',
        color: 'var(--dsh-color-fg, #e6e6e6)',
      },
      header: { display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 4, flexWrap: 'wrap' },
      h1: { fontSize: 17, fontWeight: 600, margin: 0, letterSpacing: '-0.01em' },
      sub: { fontSize: 12, color: 'var(--dsh-color-fg-muted, #8b8b8b)' },
      section: { marginTop: 22 },
      h2: { fontSize: 12, fontWeight: 600, margin: '0 0 8px', textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--dsh-color-fg-muted, #8b8b8b)' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 },
      card: {
        border: '1px solid var(--dsh-color-border, #2a2a2a)', borderRadius: 6, padding: '10px 12px',
        background: 'var(--dsh-color-bg-subtle, rgba(255,255,255,0.02))',
      },
      label: { fontSize: 11, color: 'var(--dsh-color-fg-muted, #8b8b8b)', marginBottom: 2 },
      value: { fontSize: 16, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      th: {
        textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--dsh-color-border, #2a2a2a)',
        fontWeight: 600, color: 'var(--dsh-color-fg-muted, #8b8b8b)', whiteSpace: 'nowrap',
      },
      thLeft: { textAlign: 'left' },
      td: { padding: '6px 8px', borderBottom: '1px solid var(--dsh-color-border-subtle, #1e1e1e)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
      tdLeft: { textAlign: 'left' },
      badge: (tone) => ({
        display: 'inline-block', padding: '1px 7px', borderRadius: 999, fontSize: 11, fontWeight: 600,
        color: tone === 'ok' ? '#4ade80' : tone === 'warn' ? '#fbbf24' : '#94a3b8',
        background: tone === 'ok' ? 'rgba(74,222,128,0.12)' : tone === 'warn' ? 'rgba(251,191,36,0.12)' : 'rgba(148,163,184,0.12)',
      }),
      note: { fontSize: 12, color: 'var(--dsh-color-fg-muted, #8b8b8b)', marginBottom: 8 },
      err: { fontSize: 12, color: '#f87171', marginTop: 6 },
      button: {
        border: '1px solid var(--dsh-color-border, #2a2a2a)', borderRadius: 6, background: 'transparent',
        color: 'inherit', font: 'inherit', padding: '4px 10px', cursor: 'pointer',
      },
      mono: { fontFamily: 'var(--dsh-font-mono, ui-monospace, monospace)', fontSize: 11 },
      input: {
        border: '1px solid var(--dsh-color-border, #2a2a2a)', borderRadius: 6, background: 'transparent',
        color: 'inherit', font: 'inherit', padding: '4px 8px', minWidth: 90,
      },
    }

    // One shared read of /presets for the whole page.
    //
    // Two consumers need it: the Presets table, and the page, which takes the
    // designated model from it to seed the compare select. Each fetched
    // independently, so the panel issued the same 1.2s request twice on every open.
    // The endpoint talks to OpenRouter and is the slowest thing here, so it is
    // fetched once and shared; the promise is cached rather than the value so two
    // callers mounting in the same tick cannot both start a request.
    let presetsPromise = null
    function loadPresets() {
      if (presetsPromise === null) {
        presetsPromise = getJson('/api/ggwp-openrouter-manager/presets')
          .catch((failure) => {
            // Drop the cache so a retry after a failure actually retries rather than
            // replaying a rejected promise forever.
            presetsPromise = null
            throw failure
          })
      }
      return presetsPromise
    }

    /** Fetch JSON with a timeout; the panel must never hang on a dead route. */
    async function getJson(url, { timeoutMs = 30_000 } = {}) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
        const text = await response.text()
        const body = text === '' ? null : JSON.parse(text)
        if (!response.ok) {
          const message = body?.error ?? `HTTP ${response.status}`
          throw new Error(typeof message === 'string' ? message : 'request failed')
        }
        return body
      } finally {
        clearTimeout(timer)
      }
    }

/**
     * Column sorting for every table in the panel.
     *
     * The rule that matters: never sort an unknown to the top. A missing price, an
     * unreported latency and a null status are NOT zeros - putting them first would
     * present the least known provider as the best one. They always sink to the
     * bottom regardless of direction, so 'sort by latency' answers 'who is fastest
     * among those that actually reported', which is the only honest reading.
     */
    function useSortable(rows, columns) {
      const [sortKey, setSortKey] = useState(null)
      const [direction, setDirection] = useState('asc')

      const toggle = useCallback((key) => {
        if (sortKey === key) {
          setDirection((d) => (d === 'asc' ? 'desc' : 'asc'))
        } else {
          setSortKey(key)
          setDirection('asc')
        }
      }, [sortKey])

      const sorted = useMemo(() => {
        const list = Array.isArray(rows) ? rows : []
        const accessor = sortKey === null ? null : columns[sortKey]
        if (typeof accessor !== 'function') return list

        const value = (row) => {
          const raw = accessor(row)
          if (raw === null || raw === undefined) return null
          if (typeof raw === 'bigint') return raw
          if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null
          const text = String(raw).trim()
          if (text === '' || text === '\u2013') return null
          return text
        }

        const compare = (left, right) => {
          const a = value(left)
          const b = value(right)
          // Unknowns last, in both directions. This is the whole point of the hook.
          if (a === null && b === null) return 0
          if (a === null) return 1
          if (b === null) return -1
          let result
          if (typeof a === 'bigint' && typeof b === 'bigint') {
            result = a === b ? 0 : a < b ? -1 : 1
          } else if (typeof a === 'number' && typeof b === 'number') {
            result = a === b ? 0 : a < b ? -1 : 1
          } else {
            result = String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
          }
          return direction === 'asc' ? result : -result
        }

        // Slice before sorting: sort mutates, and rows may be a memoised array
        // owned by the caller or by the host response.
        return list.slice().sort(compare)
      }, [rows, columns, sortKey, direction])

      return { sorted, sortKey, direction, toggle }
    }

    /**
     * A clickable table header. The arrow is the only affordance, so it must be
     * unambiguous: up for ascending, down for descending, nothing when another
     * column owns the sort.
     */
    function SortHeader({ label, columnKey, sortKey, direction, toggle, align }) {
      const active = sortKey === columnKey
      const arrow = active ? (direction === 'asc' ? ' \u25B2' : ' \u25BC') : ''
      const base = align === 'left' ? { ...styles.th, ...styles.thLeft } : styles.th
      return h('th', {
        style: { ...base, cursor: 'pointer', userSelect: 'none' },
        scope: 'col',
        'aria-sort': active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none',
        tabIndex: 0,
        title: active ? 'click to reverse' : 'click to sort',
        onClick: () => toggle(columnKey),
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            toggle(columnKey)
          }
        },
      }, label + arrow)
    }

    /** The sidebar glyph. Uses the panel accent so the row is recognisable. */
    function PanelGlyph() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('path', {
          d: 'M2 12.5 L5.5 7.5 L8.5 10 L11 5 L14 8.5',
          stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        h('circle', { cx: 5.5, cy: 7.5, r: 1.1, fill: 'currentColor' }),
        h('circle', { cx: 11, cy: 5, r: 1.1, fill: 'currentColor' }),
      )
    }

    /** A labelled number card. */
    function Stat({ label, value, hint }) {
      return h('div', { style: styles.card },
        h('div', { style: styles.label }, label),
        h('div', { style: styles.value }, value),
        hint ? h('div', { style: { ...styles.label, marginTop: 2 } }, hint) : null,
      )
    }

    /** Credential status: present or not, and masked when present. */
    function Credentials({ credentials }) {
      if (!credentials) return null
      const rows = [
        ['Inference key', credentials.inference, 'used for reading your own key state'],
        ['Management key', credentials.management, 'needed for /keys and /credits'],
      ]
      return h('div', { style: styles.section },
        h('h2', { style: styles.h2 }, 'Credentials'),
        h('table', { style: styles.table },
          h('tbody', null, rows.map(([label, entry, hint]) => h('tr', { key: label },
            h('td', { style: { ...styles.td, ...styles.tdLeft } }, label),
            h('td', { style: { ...styles.td, ...styles.tdLeft, ...styles.mono } },
              entry?.masked ? entry.masked : '–'),
            h('td', { style: { ...styles.td, ...styles.tdLeft } },
              h('span', { style: styles.badge(entry?.present ? 'ok' : 'mute') },
                entry?.present ? 'configured' : 'not set')),
            h('td', { style: { ...styles.td, ...styles.tdLeft, ...styles.note } }, hint),
          )))),
        h('div', { style: styles.note },
          'Keys are resolved by reference through the Harness credentials service. ' +
          'This panel never receives or stores a key: only the masked stub above.'),
      )
    }

    /** The calling key's own limits and spend windows. */
    function KeyUsage({ keyInfo }) {
      if (!keyInfo) return null
      const rows = [
        ['Today', keyInfo.usageDaily],
        ['This week', keyInfo.usageWeekly],
        ['This month', keyInfo.usageMonthly],
        ['All time', keyInfo.usage],
      ].filter(([, value]) => typeof value === 'number')

      return h('div', { style: styles.section },
        h('h2', { style: styles.h2 }, 'Key usage'),
        h('div', { style: styles.note },
          keyInfo.isFreeTier
            ? 'On the free tier: request rates are limited and credits do not apply the same way.'
            : 'Charged against the account balance above. BYOK usage is separate.'),
        h('div', { style: styles.grid },
          rows.map(([label, value]) => h(Stat, { key: label, label, value: usd(value) })),
          keyInfo.limit === null
            ? h(Stat, { label: 'Key limit', value: 'none', hint: 'spending is capped by the balance' })
            : h(Stat, {
                label: 'Key limit',
                value: usd(keyInfo.limit),
                hint: typeof keyInfo.limitRemaining === 'number'
                  ? `${usd(keyInfo.limitRemaining)} left`
                  : undefined,
              }),
          typeof keyInfo.byokUsage === 'number' && keyInfo.byokUsage > 0
            ? h(Stat, { key: 'byok', label: 'BYOK', value: usd(keyInfo.byokUsage), hint: 'your own provider keys' })
            : null,
        ),
      )
    }

    /** Cumulative spend from the plugin's own ledger. */
    function Analytics({ analytics }) {
      // Hooks BEFORE the early return, same reason as Tokens.
      const modelSort = useSortable(analytics === null || analytics === undefined ? [] : analytics.byModel, {
        name: (entry) => entry.name ?? null,
        requests: (entry) => entry.requests ?? null,
        // Cost is an exact decimal string; parse it only to order rows.
        cost: (entry) => {
          if (typeof entry.cost !== 'string') return null
          const n = Number(entry.cost.replace(/[^0-9.]/g, ''))
          return Number.isFinite(n) ? n : null
        },
      })

      if (!analytics) return null
      const { totals, byModel, byProvider } = analytics
      const coverage = totals?.coverage

      // Say plainly what the numbers do and do not cover. A spend figure with no
      // stated window invites the wrong conclusion.
      const window = coverage?.earliest
        ? `${when(coverage.earliest)} – ${when(coverage.latest)}`
        : null

      let rows = null
      if (byModel.length > 0) {
        rows = h('table', { style: { ...styles.table, marginTop: 10 } },
          h('thead', null, h('tr', null,
            h(SortHeader, { label: 'Model', columnKey: 'name', align: 'left', sortKey: modelSort.sortKey, direction: modelSort.direction, toggle: modelSort.toggle }),
            h(SortHeader, { label: 'Requests', columnKey: 'requests', sortKey: modelSort.sortKey, direction: modelSort.direction, toggle: modelSort.toggle }),
            h(SortHeader, { label: 'Cost', columnKey: 'cost', sortKey: modelSort.sortKey, direction: modelSort.direction, toggle: modelSort.toggle }),
          )),
          h('tbody', null, modelSort.sorted.slice(0, 8).map(entry => h('tr', { key: entry.name },
            h('td', { style: { ...styles.td, ...styles.tdLeft } }, entry.name),
            h('td', { style: styles.td }, count(entry.requests)),
            // An unknown cost is shown as unknown, never as zero.
            h('td', { style: styles.td }, entry.cost ?? 'unpriced'),
          ))),
        )
      }

      return h('div', { style: styles.section },
        h('h2', { style: styles.h2 }, 'Cumulative spend'),
        h('div', { style: styles.note },
          'Collected by this plugin since it was installed. OpenRouter keeps only ' +
          '30 days of activity, so totals from before then cannot be recovered.'),
        h('div', { style: styles.grid },
          // Show the known sum AND the gap. Reporting only "unknown" hid 99 priced
          // records behind one unpriced one; reporting only the sum presented a
          // partial figure as a total.
          h(Stat, {
            label: 'Total',
            value: totals.cost ?? '–',
            hint: totals.costComplete
              ? 'all records priced'
              : `${totals.unpricedRequests} of ${totals.requests} unpriced`,
          }),
          h(Stat, { label: 'Requests', value: count(totals.requests) }),
          h(Stat, { label: 'Months', value: count(totals.months) }),
          h(Stat, { label: 'Window', value: window ?? '–', hint: coverage?.detailRecords ? `${totals.detailRecords} detail rows` : undefined }),
        ),
        rows,
      )
    }

    /** Token statistics from the Harness, not from OpenRouter. */
    function Tokens({ data }) {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)

      useEffect(() => {
        let alive = true
        getJson('/api/ggwp-openrouter-manager/tokens')
          .then((body) => { if (alive) setState(body) })
          .catch((failure) => { if (alive) setError(String(failure.message ?? failure)) })
        return () => { alive = false }
      }, [])

      // Hooks BEFORE any early return: React needs the same hook order on every
      // render, and returning early above them breaks that as soon as state loads.
      const providerRows = state === null ? [] : (state.byProvider ?? [])
      const modelRows = state === null ? [] : (state.byModel ?? [])
      const providerSort = useSortable(providerRows, {
        provider: (row) => row.provider ?? null,
        calls: (row) => row.calls ?? null,
        total: (row) => row.total ?? null,
        cache: (row) => row.cacheHitShare ?? null,
        output: (row) => row.outputShare ?? null,
      })
      const modelUseSort = useSortable(modelRows, {
        model: (row) => row.model ?? null,
        calls: (row) => row.calls ?? null,
        perCall: (row) => row.tokensPerCall ?? null,
        total: (row) => row.total ?? null,
        cache: (row) => row.cacheHitShare ?? null,
        output: (row) => row.outputShare ?? null,
      })

      if (error !== null) return h('div', { style: styles.section }, h('h2', { style: styles.h2 }, 'Tokens'), h('div', { style: styles.err }, error))
      if (state === null) return null
      const totals = state.totals ?? {}

      return h('div', { style: styles.section },
        h('h2', { style: styles.h2 }, 'Tokens'),
        h('div', { style: styles.note },
          'Counted by the Harness itself, not by OpenRouter: this is what was actually sent and received. ' +
          'The categories are disjoint, so billed input is input plus cache reads plus cache writes.'),
        h('div', { style: styles.grid },
          h(Stat, { label: 'Total', value: count(totals.total) }),
          h(Stat, { label: 'Uncached in', value: count(totals.inputTokens) }),
          h(Stat, { label: 'Cache reads', value: count(totals.cacheReadTokens) }),
          h(Stat, { label: 'Cache writes', value: count(totals.cacheWriteTokens) }),
          h(Stat, { label: 'Output', value: count(totals.outputTokens) }),
          h(Stat, {
            label: 'Cache hit',
            value: state.cacheHitShare === null ? '–' : pct(state.cacheHitShare),
            hint: state.cacheHitShare === null ? 'no cache data' : 'of all input',
          }),
        ),
        (state.byProvider ?? []).length > 0
          ? h('table', { style: { ...styles.table, marginTop: 10 } },
              h('thead', null, h('tr', null,
                h(SortHeader, { label: 'Provider', columnKey: 'provider', align: 'left', sortKey: providerSort.sortKey, direction: providerSort.direction, toggle: providerSort.toggle }),
                h(SortHeader, { label: 'Calls', columnKey: 'calls', sortKey: providerSort.sortKey, direction: providerSort.direction, toggle: providerSort.toggle }),
                h(SortHeader, { label: 'Tokens', columnKey: 'total', sortKey: providerSort.sortKey, direction: providerSort.direction, toggle: providerSort.toggle }),
                h(SortHeader, { label: 'Cache hit', columnKey: 'cache', sortKey: providerSort.sortKey, direction: providerSort.direction, toggle: providerSort.toggle }),
                h(SortHeader, { label: 'Output share', columnKey: 'output', sortKey: providerSort.sortKey, direction: providerSort.direction, toggle: providerSort.toggle }),
              )),
              h('tbody', null, providerSort.sorted.slice(0, 8).map((row) => h('tr', { key: row.provider ?? 'unknown' },
                h('td', { style: { ...styles.td, ...styles.tdLeft } }, row.provider ?? '(unknown)'),
                h('td', { style: styles.td }, count(row.calls)),
                h('td', { style: styles.td }, count(row.total)),
                h('td', { style: styles.td }, row.cacheHitShare === null ? '–' : pct(row.cacheHitShare)),
                h('td', { style: styles.td }, row.outputShare === null ? '–' : pct(row.outputShare)),
              ))),
            )
          : null,
        (state.byModel ?? []).length > 0
          ? h('div', { style: { marginTop: 14 } },
              h('div', { style: styles.label }, 'Model usefulness (our own token data)'),
              h('table', { style: { ...styles.table, marginTop: 6 } },
                h('thead', null, h('tr', null,
                  h(SortHeader, { label: 'Model', columnKey: 'model', align: 'left', sortKey: modelUseSort.sortKey, direction: modelUseSort.direction, toggle: modelUseSort.toggle }),
                  h(SortHeader, { label: 'Calls', columnKey: 'calls', sortKey: modelUseSort.sortKey, direction: modelUseSort.direction, toggle: modelUseSort.toggle }),
                  h(SortHeader, { label: 'Per call', columnKey: 'perCall', sortKey: modelUseSort.sortKey, direction: modelUseSort.direction, toggle: modelUseSort.toggle }),
                  h(SortHeader, { label: 'Total', columnKey: 'total', sortKey: modelUseSort.sortKey, direction: modelUseSort.direction, toggle: modelUseSort.toggle }),
                  h(SortHeader, { label: 'Cache hit', columnKey: 'cache', sortKey: modelUseSort.sortKey, direction: modelUseSort.direction, toggle: modelUseSort.toggle }),
                  h(SortHeader, { label: 'Output share', columnKey: 'output', sortKey: modelUseSort.sortKey, direction: modelUseSort.direction, toggle: modelUseSort.toggle }),
                )),
                h('tbody', null, modelUseSort.sorted.slice(0, 10).map((row) => h('tr', { key: row.model ?? 'unknown' },
                  h('td', { style: { ...styles.td, ...styles.tdLeft } }, row.model ?? '(unknown)'),
                  h('td', { style: styles.td }, count(row.calls)),
                  h('td', { style: styles.td }, count(Math.round(row.tokensPerCall ?? 0))),
                  h('td', { style: styles.td }, count(row.total)),
                  h('td', { style: styles.td }, row.cacheHitShare === null ? '–' : pct(row.cacheHitShare)),
                  h('td', { style: styles.td }, row.outputShare === null ? '–' : pct(row.outputShare)),
                ))),
              ),
            )
          : null,
      )
    }

    /** Provider comparison for one model. */
    function Compare({ models, defaultModel }) {
      // The preset model arrives asynchronously, AFTER this component mounts, so
      // useState(defaultModel) would capture an empty string and stay empty. Seed
      // from the prop, then adopt it once it appears - without overwriting a choice
      // the operator has already made.
      const [modelId, setModelId] = useState(defaultModel ?? '')
      const touched = useRef(false)
      useEffect(() => {
        if (touched.current) return
        if (typeof defaultModel === 'string' && defaultModel !== '' && modelId === '') {
          setModelId(defaultModel)
        }
      }, [defaultModel, modelId])
      const [result, setResult] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)

      const run = useCallback(async () => {
        if (modelId === '') return
        setBusy(true)
        setError(null)
        try {
          // The server profiles the tokens this Harness actually consumed. No numbers
          // to type and nothing to confirm.
          const query = new URLSearchParams({ model: modelId })
          setResult(await getJson(`${COMPARE}?${query.toString()}`))
        } catch (failure) {
          setError(String(failure.message ?? failure))
          setResult(null)
        } finally {
          setBusy(false)
        }
      }, [modelId])

      // Choosing a model is the whole interaction: the prices load immediately, with
      // nothing to confirm and no second click. Debounced slightly so dragging through
      // the list does not fire a request per keystroke.
      useEffect(() => {
        if (modelId === '') return undefined
        const timer = setTimeout(() => { void run() }, 150)
        return () => clearTimeout(timer)
      }, [modelId, run])

        // Sorting is per-table state: two Compare tables on one page must not
        // share a sort. The accessors mirror exactly what each cell displays.
        const rankSort = useSortable(result === null ? [] : result.ranked, {
          provider: (row) => row.provider ?? null,
          input: (row) => row.inputPerM ?? null,
          output: (row) => row.outputPerM ?? null,
          cache: (row) => row.cacheReadPerM ?? null,
          context: (row) => row.contextLength ?? null,
          // Cost arrives as a preformatted exact decimal string; parse it only for
          // ordering, never for display.
          cost: (row) => {
            if (typeof row.estimatedCost !== 'string') return null
            const n = Number(row.estimatedCost.replace(/[^0-9.]/g, ''))
            return Number.isFinite(n) ? n : null
          },
          latency: (row) => row.latencyLast30m ?? null,
          throughput: (row) => row.throughputLast30m ?? null,
          uptime: (row) => row.uptimeLast30m ?? null,
        })
        const priced = useMemo(
          () => (models ?? []).filter(model => model.priced && model.id !== null),
          [models],
        )


      return h('div', { style: styles.section },
        h('h2', { style: styles.h2 }, 'Provider comparison'),
        h('div', { style: styles.note },
          'Prices are computed from the tokens this Harness actually consumed, not from a ' +
          'list price. A workload that is mostly cache reads will not rank the same as a cold one.'),
          // A price is a fact about a moment: saying WHEN it was read is what makes
          // the number actionable instead of something to trust blindly.
          result !== null && result.priceCheckedAt
            ? h('div', { style: { ...styles.note, marginTop: 2 } },
                'Prices checked ' + when(result.priceCheckedAt) +
                (result.freshness && result.freshness.stale === true ? '  ·  stale' : ''))
            : null,
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 10 } },
          h('label', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 240 } },
            h('span', { style: styles.label }, 'Model'),
            h('select', {
              style: { ...styles.input, minWidth: 240 },
              value: modelId,
              onChange: (event) => { touched.current = true; setModelId(event.target.value); setResult(null) },
            },
              h('option', { value: '' }, 'Choose a model…'),
              // Alphabetical by display name so a 400-entry list can be scanned.
              // sensitivity 'base' ignores case and accents, which is what a human
              // means by "sorted".
              [...priced]
                .sort((left, right) => (left.name ?? left.id ?? '').localeCompare(
                  right.name ?? right.id ?? '', undefined, { sensitivity: 'base' }))
                .map(model => h('option', { key: model.id, value: model.id }, model.name ?? model.id)),
            ),
          ),
        ),
        error ? h('div', { style: styles.err }, error) : null,
        result ? h('div', null,
          h('div', { style: styles.note },
            `Profile: ${count(result.profile.requests)} request(s), cache hit ${pct(result.profile.cacheReadShare)} of prompt tokens.`),
          h('table', { style: styles.table },
            h('thead', null, h('tr', null,
              h('th', { style: { ...styles.th, ...styles.thLeft } }, 'Pos'),
              h(SortHeader, { label: 'Provider', columnKey: 'provider', align: 'left', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'In /1M', columnKey: 'input', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Out /1M', columnKey: 'output', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Cache /1M', columnKey: 'cache', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Context', columnKey: 'context', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Est. cost', columnKey: 'cost', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Latency p50', columnKey: 'latency', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Tokens/s', columnKey: 'throughput', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
              h(SortHeader, { label: 'Uptime', columnKey: 'uptime', sortKey: rankSort.sortKey, direction: rankSort.direction, toggle: rankSort.toggle }),
            )),
            h('tbody', null, rankSort.sorted.map((row, index) => h('tr', { key: `${row.tag ?? row.provider}-${index}` },
              h('td', { style: { ...styles.td, ...styles.tdLeft } }, index + 1),
              h('td', { style: { ...styles.td, ...styles.tdLeft } },
                row.provider ?? '–',
                row.serviceTier ? h('span', { style: { ...styles.note, marginLeft: 6 } }, row.serviceTier) : null,
                row.complete === false ? h('span', { style: { ...styles.note, marginLeft: 6 } }, 'lower bound') : null,
              ),
              h('td', { style: styles.td }, perM(row.inputPerM)),
              h('td', { style: styles.td }, perM(row.outputPerM)),
              h('td', { style: styles.td }, perM(row.cacheReadPerM)),
              h('td', { style: styles.td }, count(row.contextLength)),
              h('td', { style: styles.td }, row.estimatedCost),
              // A price without a speed is half the decision. Both come from the
              // keyed endpoint read; an anonymous read leaves them null, so a dash
              // means "not reported", never "zero".
              h('td', { style: styles.td }, row.latencyLast30m === null || row.latencyLast30m === undefined
                ? '–'
                : Math.round(row.latencyLast30m) + ' ms'),
              h('td', { style: styles.td }, row.throughputLast30m === null || row.throughputLast30m === undefined
                ? '–'
                : Math.round(row.throughputLast30m)),
              h('td', { style: styles.td }, row.uptimeLast30m === null ? '–' : String(row.uptimeLast30m) + '%'),
            ))),
          ),
          result.chain.length > 0
            ? h('div', { style: { marginTop: 10 } },
                h('div', { style: styles.label }, 'Suggested fallback chain (same model only)'),
                h('div', { style: styles.note },
                  result.chain.map(entry => `${entry.position}. ${entry.provider} — ${entry.estimatedCost}`).join('   •   ')))
            : null,
          result.excluded.length > 0
            ? h('div', { style: { marginTop: 10 } },
                h('div', { style: styles.label }, `Excluded (${result.excluded.length})`),
                h('div', { style: styles.note },
                  result.excluded.slice(0, 6).map(entry => `${entry.provider}: ${entry.reason}`).join(' · ')))
            : null,
        ) : null,
      )
    }

    /** Saved routing presets, and what a sync would change. Read-only for now. */
    function Presets() {
      const [data, setData] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      // Presets sort on what an operator compares: slug, name, status, changed.
      // History and Pipeline are structural and keep server order.
      const presetSort = useSortable(data?.presets ?? [], {
        slug: (row) => row.slug ?? null,
        name: (row) => row.name ?? null,
        status: (row) => row.status ?? null,
        changed: (row) => row.updatedAt ?? null,
      })

      const load = useCallback(async () => {
        setBusy(true)
        setError(null)
        try {
          setData(await loadPresets())
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const presets = data?.presets ?? []
      const planned = data?.planned ?? null

      return h('div', { style: styles.section },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10 } },
          h('h2', { style: styles.h2 }, 'Presets'),
          h('button', { style: { ...styles.button, marginLeft: 'auto' }, onClick: load, disabled: busy },
            busy ? 'Loading…' : 'Reload'),
        ),
        // The API asymmetry is the thing an operator most needs to know before
        // touching this, so it is stated rather than buried in a doc.
        h('div', { style: styles.note },
          'A preset update has no rollback: there is no PUT or PATCH, so saving appends ' +
          'a new version, and DELETE archives while the slug stays taken. The list API ' +
          'returns no routing config, so this panel reports which presets exist and ' +
          'which version is designated, but cannot show or compare their contents.'),
        error ? h('div', { style: styles.err }, error) : null,

        presets.length === 0 && !error
          ? h('div', { style: styles.note },
              data?.reason === 'no key'
                ? 'A management key is required to list presets.'
                : 'No presets saved in this account.')
          : null,

        presets.length > 0
          ? h('table', { style: { ...styles.table, marginTop: 8 } },
              h('thead', null, h('tr', null,
                h(SortHeader, { label: 'Slug', columnKey: 'slug', align: 'left', sortKey: presetSort.sortKey, direction: presetSort.direction, toggle: presetSort.toggle }),
                h(SortHeader, { label: 'Name', columnKey: 'name', align: 'left', sortKey: presetSort.sortKey, direction: presetSort.direction, toggle: presetSort.toggle }),
                h(SortHeader, { label: 'Status', columnKey: 'status', sortKey: presetSort.sortKey, direction: presetSort.direction, toggle: presetSort.toggle }),
                h(SortHeader, { label: 'Changed', columnKey: 'changed', align: 'left', sortKey: presetSort.sortKey, direction: presetSort.direction, toggle: presetSort.toggle }),
                h('th', { style: { ...styles.th, ...styles.thLeft } }, 'History'),
                h('th', { style: { ...styles.th, ...styles.thLeft } }, 'Pipeline'),
              )),
              h('tbody', null, presetSort.sorted.map(entry => h('tr', { key: entry.slug },
                h('td', { style: { ...styles.td, ...styles.tdLeft, ...styles.mono } }, entry.slug),
                h('td', { style: { ...styles.td, ...styles.tdLeft } }, entry.name ?? '–'),
                h('td', { style: styles.td },
                  h('span', { style: styles.badge(entry.archived ? 'warn' : 'ok') },
                    entry.status ?? 'unknown')),
                // When the preset changed AND which version landed. A version id alone
                // says nothing about recency; a date alone says nothing about what moved.
                h('td', { style: { ...styles.td, ...styles.tdLeft } },
                  h('div', null, when(entry.updatedAt)),
                  h('div', { style: { ...styles.mono, opacity: 0.75 } },
                    entry.version === null || entry.version === undefined
                      ? '–'
                      : 'v' + String(entry.version).slice(0, 8))),
                // The last few versions with their own timestamps: this is what makes a
                // pipeline change visible, not only its latest state.
                h('td', { style: { ...styles.td, ...styles.tdLeft } },
                  (entry.versions ?? []).length === 0
                    ? '–'
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 1 } },
                        entry.versions.slice(-3).reverse().map((version) =>
                          h('span', { key: version.version, style: styles.mono },
                            'v' + version.version + '  ' + when(version.createdAt))))),
                // The routing pipeline as it runs today, plus whether the ORDER moved.
                // A reroute is the change that silently shifts traffic and cost, so it gets
                // its own line naming both versions.
                h('td', { style: { ...styles.td, ...styles.tdLeft } },
                  (entry.designated?.provider?.order ?? []).length === 0
                    ? '–'
                    : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 1 } },
                        entry.designated.provider.order.map((provider, index) =>
                          h('span', { key: provider, style: styles.mono },
                            (index + 1) + '. ' + provider)),
                        entry.pipelineChange
                          ? h('span', { style: { ...styles.note, marginTop: 4, marginBottom: 0 } },
                              'reordered in v' + entry.pipelineChange.toVersion +
                              ' (was: ' + entry.pipelineChange.previousOrder.join(' → ') + ')')
                          : null)),
              ))),
            )
          : null,

        planned !== null && planned.totalChanges > 0
          ? h('div', { style: { marginTop: 12 } },
              h('div', { style: styles.label }, `A sync would make ${planned.totalChanges} change(s)`),
              planned.steps.slice(0, 10).map((step, index) => h('div', { key: index, style: styles.note },
                `${step.action} ${step.slug} — ${step.note}`)))
          : null,

        planned !== null && planned.totalChanges === 0
          ? h('div', { style: { ...styles.note, marginTop: 10 } }, 'Presets match the desired state.')
          : null,
      )
    }

    /** The page shown when the sidebar row is selected. */
    function OpenRouterManagerPage() {
      const [snapshot, setSnapshot] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const alive = useRef(true)

      const load = useCallback(async (force = false) => {
        setBusy(true)
        setError(null)
        try {
          const body = await getJson(force ? `${SNAPSHOT}?refresh=1` : SNAPSHOT)
          if (alive.current) setSnapshot(body)
        } catch (failure) {
          if (alive.current) setError(String(failure.message ?? failure))
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [])

      useEffect(() => {
        alive.current = true
        void load(false)
        const timer = setInterval(() => { void load(false) }, POLL_MS)
        return () => { alive.current = false; clearInterval(timer) }
      }, [load])

      const account = snapshot?.account ?? null
      // The model the active preset runs, used as the compare select default.
      const [presetModel, setPresetModel] = useState('')

      // Read the designated model from the preset so the compare select opens on the
      // model this Harness actually runs. Fetched here, in the page, because the
      // snapshot route does not carry preset configs.
      useEffect(() => {
        let alive = true
        loadPresets()
          .then((body) => {
            if (!alive) return
            const model = body?.presets?.[0]?.designated?.model
            if (typeof model === 'string' && model !== '') setPresetModel(model)
          })
          .catch(() => {})
        return () => { alive = false }
      }, [])

      const catalogue = snapshot?.catalogue ?? null
      const credentials = snapshot?.credentials ?? null

      return h('div', { style: styles.page },
        h('div', { style: styles.header },
          h('h1', { style: styles.h1 }, 'OpenRouter Manager'),
          h('span', { style: styles.sub },
            snapshot?.generatedAt
              ? `updated ${when(snapshot.generatedAt)}`
              : 'loading…'),
          snapshot?.stale ? h('span', { style: styles.badge('warn') }, 'stale') : null,
          h('button', { style: { ...styles.button, marginLeft: 'auto' }, onClick: () => load(true), disabled: busy },
            busy ? 'Refreshing…' : 'Refresh'),
        ),
        error ? h('div', { style: styles.err }, error) : null,

        h('div', { style: styles.section },
          h('h2', { style: styles.h2 }, 'Account'),
          account
            ? h('div', { style: styles.grid },
                h(Stat, { label: 'Remaining', value: account.remaining?.display ?? '–', hint: 'purchased minus used' }),
                h(Stat, { label: 'Purchased', value: usd(account.totalCredits) }),
                h(Stat, { label: 'Used', value: usd(account.totalUsage) }),
              )
            : h('div', { style: styles.note },
                'Balance is unavailable. A management key is required to read credits.'),
        ),

        h(KeyUsage, { keyInfo: snapshot?.keyInfo ?? null }),

        h(Credentials, { credentials }),

        h(Analytics, { analytics: snapshot?.analytics ?? null }),

        h(Tokens, null),

        h('div', { style: styles.section },
          h('h2', { style: styles.h2 }, 'Catalogue'),
          catalogue
            ? h('div', { style: styles.grid },
                h(Stat, { label: 'Models', value: count(catalogue.count) }),
                h(Stat, {
                  label: 'Priced',
                  value: count((catalogue.models ?? []).filter(model => model.priced).length),
                  hint: 'others price per request',
                }),
              )
            : null,
        ),

        h(Compare, { models: catalogue?.models ?? [], defaultModel: presetModel }),

        h(Presets, null),

        snapshot?.errors?.length
          ? h('div', { style: styles.section },
              h('h2', { style: styles.h2 }, 'Warnings'),
              snapshot.errors.map((entry, index) => h('div', { key: index, style: styles.err },
                `${entry.scope}: ${entry.message}`)))
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // The sidebar row. Label and glyph are ours; order places it between the
        // host's own sections without colliding.
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 4, label: () => 'OpenRouter manager' },
            PanelGlyph,
          ),
        )
        // The page. The key MUST equal the row id or the Host refuses the selection.
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, OpenRouterManagerPage),
        )
      },
    }
  },
})
