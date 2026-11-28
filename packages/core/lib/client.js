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
      // Horizontal scroll for every table in this panel.
      //
      // A table with 11 columns cannot fit a phone. Without a scroll container it
      // either overflows the whole page (dragging the layout sideways) or squeezes
      // every column until the numbers wrap onto three lines. Wrapping is what made
      // it unreadable on a narrow screen.
      //
      // Done in CSS rather than by wrapping each table in a div: every table on the
      // page gets the behaviour from one rule, and no call site has to be edited.
      // The wrapper is the table itself with display:block, which makes it a scroll
      // container while tbody keeps its table layout inside.
      scrollCss: [
        '.ggwp-or-page table{display:block;overflow-x:auto;overflow-y:hidden;max-width:100%;',
        '  -webkit-overflow-scrolling:touch;scrollbar-width:thin}',
        '.ggwp-or-page table thead,.ggwp-or-page table tbody{display:table;width:100%;table-layout:auto}',
        // A thin visible scrollbar is the only hint that columns exist to the right.
        '.ggwp-or-page table::-webkit-scrollbar{height:8px}',
        '.ggwp-or-page table::-webkit-scrollbar-thumb{background:rgba(255,255,255,0.18);border-radius:4px}',
        '.ggwp-or-page table::-webkit-scrollbar-track{background:transparent}',
        // Never wrap a cell: a wrapped number is unreadable, and the scroll bar is
        // there precisely so it does not have to.
        '.ggwp-or-page th,.ggwp-or-page td{white-space:nowrap}',
      ].join(''),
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
    /**
     * A sortable table header.
     *
     * A clickable header that looks identical to a static one is not clickable in
     * practice: cursor:pointer is invisible in a screenshot, on a touch screen, and
     * to anyone who is not already hunting for it. Before this, the only affordance
     * was an arrow that appeared AFTER a click - which cannot advertise the feature.
     *
     * So a sortable header looks like a control: it carries a permanent tinted
     * background, and a glyph that is always present - a dimmed double arrow when
     * another column owns the sort, a solid single arrow when this one does.
     */
    function SortHeader({ label, columnKey, sortKey, direction, toggle, align }) {
      const active = sortKey === columnKey
      const glyph = active ? (direction === 'asc' ? '▲' : '▼') : '⇅'
      const base = align === 'left' ? { ...styles.th, ...styles.thLeft } : styles.th
      return h('th', {
        style: {
          ...base,
          cursor: 'pointer',
          userSelect: 'none',
          // A tint marks the whole header as interactive. White at low alpha works on
          // the dark panel without pinning a colour; the active column gets slightly
          // more so the sorted column is findable at a glance.
          backgroundColor: active ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.045)',
          borderRadius: 4,
        },
        scope: 'col',
        'aria-sort': active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none',
        tabIndex: 0,
        title: active ? 'sorted - click to reverse' : 'click to sort by ' + label,
        onClick: () => toggle(columnKey),
        onKeyDown: (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            toggle(columnKey)
          }
        },
      },
        h('span', null, label),
        h('span', {
          style: {
            marginLeft: 5,
            fontSize: 11,
            lineHeight: 1,
            // Full strength: at 0.4 this measured 7.5x13.5 px and read as invisible.
            opacity: active ? 1 : 0.85,
            display: 'inline-block',
            fontWeight: active ? 700 : 400,
          },
          'aria-hidden': 'true',
        }, glyph),
      )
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

    /** Credential status, key auto-generation and OmniRoute gateway config. */
    function Credentials({ credentials, onReload }) {
      if (!credentials) return null
      const [isOpen, setIsOpen] = useState(false)
      const [mgmtKey, setMgmtKey] = useState('')
      const [inferKey, setInferKey] = useState('')
      const [omniUrl, setOmniUrl] = useState(credentials.omniroute?.url || 'http://192.168.1.113:20128')
      const [omniKey, setOmniKey] = useState('')
      const [saving, setSaving] = useState(false)
      const [saveStatus, setSaveStatus] = useState(null)

      // Key generation state
      const [genName, setGenName] = useState('Arbiter-Agent-Key')
      const [genLimit, setGenLimit] = useState('5.00')
      const [genBusy, setGenBusy] = useState(false)
      const [createdKey, setCreatedKey] = useState(null)
      const [genError, setGenError] = useState(null)

      // OmniRoute status state
      const [omniStatus, setOmniStatus] = useState(null)
      const [omniBusy, setOmniBusy] = useState(false)

      const checkOmni = useCallback(async () => {
        setOmniBusy(true)
        try {
          const res = await fetch('/api/ggwp-openrouter-manager/omniroute')
          if (res.ok) setOmniStatus(await res.json())
        } catch {} finally {
          setOmniBusy(false)
        }
      }, [])

      useEffect(() => { void checkOmni() }, [checkOmni])

      const handleSave = async () => {
        setSaving(true)
        setSaveStatus(null)
        try {
          const body = {}
          if (mgmtKey.trim()) body.managementKey = mgmtKey.trim()
          if (inferKey.trim()) body.inferenceKey = inferKey.trim()
          if (omniKey.trim()) body.omnirouteKey = omniKey.trim()
          if (omniUrl.trim()) body.omnirouteUrl = omniUrl.trim()

          const res = await fetch('/api/ggwp-openrouter-manager/credential', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          if (res.ok) {
            setSaveStatus('Keys saved successfully!')
            setMgmtKey('')
            setInferKey('')
            setOmniKey('')
            if (typeof onReload === 'function') onReload()
            void checkOmni()
          } else {
            setSaveStatus('Failed to save keys (HTTP ' + res.status + ')')
          }
        } catch (e) {
          setSaveStatus('Error: ' + e.message)
        } finally {
          setSaving(false)
        }
      }

      const handleGenerateKey = async () => {
        setGenBusy(true)
        setGenError(null)
        setCreatedKey(null)
        try {
          const limitNum = parseFloat(genLimit)
          const res = await fetch('/api/ggwp-openrouter-manager/keys/create', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              name: genName.trim() || 'Arbiter-Key',
              limit: Number.isFinite(limitNum) && limitNum > 0 ? limitNum : null,
            }),
          })
          const data = await res.json()
          if (res.ok && data.ok) {
            setCreatedKey(data.key)
            if (typeof onReload === 'function') onReload()
          } else {
            setGenError(data.error || 'Failed to create key')
          }
        } catch (e) {
          setGenError('Error: ' + e.message)
        } finally {
          setGenBusy(false)
        }
      }

      const rows = [
        ['Inference key', credentials.inference, 'used for reading key state and inference'],
        ['Management key', credentials.management, 'needed for auto-creating keys & reading credits'],
        ['OmniRoute Gateway', credentials.omniroute, credentials.omniroute?.url || 'http://192.168.1.113:20128'],
      ]

      return h('div', { style: styles.section },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10 } },
          h('h2', { style: styles.h2 }, 'Credentials & Gateways'),
          h('button', {
            style: { ...styles.button, marginLeft: 'auto' },
            onClick: () => setIsOpen(!isOpen),
          }, isOpen ? 'Hide Settings' : 'Configure Keys / OmniRoute'),
        ),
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

        omniStatus ? h('div', { style: { marginTop: 8, display: 'flex', gap: 8, alignItems: 'center' } },
          h('span', { style: styles.badge(omniStatus.connected ? 'ok' : 'err') },
            omniStatus.connected ? 'OmniRoute Connected' : 'OmniRoute Offline'),
          h('span', { style: styles.note },
            omniStatus.connected
              ? `${omniStatus.modelsCount} models/combos ready (${omniStatus.latencyMs}ms)`
              : (omniStatus.error || 'Cannot reach gateway')),
        ) : null,

        isOpen ? h('div', { style: { marginTop: 14, padding: 12, background: 'rgba(255,255,255,0.03)', borderRadius: 6, border: '1px solid rgba(255,255,255,0.08)' } },
          h('h3', { style: { ...styles.h2, fontSize: 13, marginBottom: 8 } }, 'Set Keys & Endpoints'),
          h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 } },
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('span', { style: styles.label }, 'OpenRouter Management Key (sk-or-v1-...)'),
              h('input', {
                type: 'password',
                style: styles.input,
                placeholder: credentials.management?.present ? '•••••••• (unchanged)' : 'Paste sk-or-v1-...',
                value: mgmtKey,
                onChange: (e) => setMgmtKey(e.target.value),
              }),
            ),
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('span', { style: styles.label }, 'OpenRouter Inference Key (optional override)'),
              h('input', {
                type: 'password',
                style: styles.input,
                placeholder: credentials.inference?.present ? '•••••••• (unchanged)' : 'Paste sk-or-v1-...',
                value: inferKey,
                onChange: (e) => setInferKey(e.target.value),
              }),
            ),
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('span', { style: styles.label }, 'OmniRoute Gateway URL'),
              h('input', {
                type: 'text',
                style: styles.input,
                placeholder: 'http://192.168.1.113:20128',
                value: omniUrl,
                onChange: (e) => setOmniUrl(e.target.value),
              }),
            ),
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('span', { style: styles.label }, 'OmniRoute API Key'),
              h('input', {
                type: 'password',
                style: styles.input,
                placeholder: credentials.omniroute?.present ? '•••••••• (unchanged)' : 'sk-omniroute-home-local',
                value: omniKey,
                onChange: (e) => setOmniKey(e.target.value),
              }),
            ),
          ),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center' } },
            h('button', {
              style: styles.button,
              onClick: handleSave,
              disabled: saving || (!mgmtKey.trim() && !inferKey.trim() && !omniKey.trim() && !omniUrl.trim()),
            }, saving ? 'Saving…' : 'Save Keys'),
            saveStatus ? h('span', { style: { ...styles.note, color: saveStatus.startsWith('Error') ? '#f87171' : '#4ade80' } }, saveStatus) : null,
          ),
        ) : null,

        credentials.management?.present ? h('div', { style: { marginTop: 12, padding: 12, background: 'rgba(255,255,255,0.02)', borderRadius: 6, border: '1px solid rgba(255,255,255,0.06)' } },
          h('h3', { style: { ...styles.h2, fontSize: 13, marginBottom: 4 } }, 'Auto-Generate Scoped Inference Key'),
          h('div', { style: { ...styles.note, marginBottom: 8 } }, 'Creates a new scoped key on OpenRouter using your Management Key.'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' } },
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('span', { style: styles.label }, 'Key Name'),
              h('input', {
                style: { ...styles.input, width: 160 },
                value: genName,
                onChange: (e) => setGenName(e.target.value),
              }),
            ),
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('span', { style: styles.label }, 'Limit USD'),
              h('input', {
                style: { ...styles.input, width: 80 },
                value: genLimit,
                onChange: (e) => setGenLimit(e.target.value),
              }),
            ),
            h('button', {
              style: styles.button,
              onClick: handleGenerateKey,
              disabled: genBusy,
            }, genBusy ? 'Generating…' : 'Generate Key'),
          ),
          createdKey ? h('div', { style: { marginTop: 8, padding: 8, background: 'rgba(74,222,128,0.1)', border: '1px solid #4ade80', borderRadius: 4 } },
            h('div', { style: { color: '#4ade80', fontWeight: 'bold', fontSize: 12 } }, 'Key Created! Copy it now:'),
            h('div', { style: { ...styles.mono, fontSize: 13, marginTop: 4, userSelect: 'all', wordBreak: 'break-all' } }, createdKey),
          ) : null,
          genError ? h('div', { style: { ...styles.err, marginTop: 6 } }, genError) : null,
        ) : null,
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
      // What SHOULD route, across every provider serving the model. Separate from
      // the preset list: the preset says what routes today, this says what is
      // cheapest. Priced as BigInt because the value is picodollars.
      const autoSwitch = data?.autoSwitch ?? null
      const pipeSort = useSortable(autoSwitch === null ? [] : (autoSwitch.pipeline ?? []), {
        pos: (row) => row.pos ?? null,
        provider: (row) => row.provider ?? null,
        cost: (row) => (row.pico === null || row.pico === undefined ? null : BigInt(row.pico)),
        uptime: (row) => row.uptime ?? null,
        latency: (row) => row.latency ?? null,
        throughput: (row) => row.throughput ?? null,
      })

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

        // Where the pipeline WOULD go if price decided it: built from every
        // provider serving the model, not from the three the preset already lists.
        // Without this the panel can only report "already cheapest" about a closed
        // set, which is the blind spot that hid a 48% saving.
        autoSwitch !== null && (autoSwitch.pipeline ?? []).length > 0
          ? h('div', { style: { marginTop: 14 } },
              h('div', { style: styles.label }, 'Best providers for this model (whole catalogue)'),
              h('div', { style: styles.note },
                'Ranked by what this workload costs on each provider. The pipeline is the ' +
                'top ' + (autoSwitch.pipeline ?? []).length + '. A provider marked NEW is ' +
                'not in the preset today.'),
              h('table', { style: { ...styles.table, marginTop: 8 } },
                h('thead', null, h('tr', null,
                  h(SortHeader, { label: '#', columnKey: 'pos', sortKey: pipeSort.sortKey, direction: pipeSort.direction, toggle: pipeSort.toggle }),
                  h(SortHeader, { label: 'Provider', columnKey: 'provider', align: 'left', sortKey: pipeSort.sortKey, direction: pipeSort.direction, toggle: pipeSort.toggle }),
                  h(SortHeader, { label: 'Cost', columnKey: 'cost', sortKey: pipeSort.sortKey, direction: pipeSort.direction, toggle: pipeSort.toggle }),
                  h(SortHeader, { label: 'Uptime', columnKey: 'uptime', sortKey: pipeSort.sortKey, direction: pipeSort.direction, toggle: pipeSort.toggle }),
                  h(SortHeader, { label: 'Latency p50', columnKey: 'latency', sortKey: pipeSort.sortKey, direction: pipeSort.direction, toggle: pipeSort.toggle }),
                  h(SortHeader, { label: 'Tokens/s', columnKey: 'throughput', sortKey: pipeSort.sortKey, direction: pipeSort.direction, toggle: pipeSort.toggle }),
                  h('th', { style: { ...styles.th, ...styles.thLeft } }, 'In preset'),
                )),
                h('tbody', null, pipeSort.sorted.map(entry => h('tr', { key: entry.provider + entry.pos },
                  h('td', { style: styles.td }, String(entry.pos)),
                  h('td', { style: { ...styles.td, ...styles.tdLeft } }, entry.provider),
                  h('td', { style: { ...styles.td, ...styles.mono } }, entry.cost ?? '\u2013'),
                  h('td', { style: styles.td }, entry.uptime === null || entry.uptime === undefined ? '\u2013' : entry.uptime + '%'),
                  h('td', { style: styles.td }, entry.latency === null || entry.latency === undefined ? '\u2013' : Math.round(entry.latency) + ' ms'),
                  h('td', { style: styles.td }, entry.throughput === null || entry.throughput === undefined ? '\u2013' : String(Math.round(entry.throughput))),
                  h('td', { style: { ...styles.td, ...styles.tdLeft } },
                    entry.inCurrentPreset
                      ? h('span', { style: styles.badge('ok') }, 'yes')
                      : h('span', { style: styles.badge('warn') }, 'new')),
                ))),
              ),
              autoSwitch.decision
                ? h('div', { style: { ...styles.note, marginTop: 8 } },
                    'Decision: ' + (autoSwitch.decision.reason ?? 'no change') +
                    (autoSwitch.comparison && autoSwitch.comparison.savingShare !== null && autoSwitch.comparison.savingShare !== undefined
                      ? ' \u00b7 saving ' + (Math.round(autoSwitch.comparison.savingShare * 1000) / 10) + '%'
                      : ''))
                : null,
              autoSwitch.blockedReason
                ? h('div', { style: { ...styles.note, color: 'rgb(250,204,21)' } }, 'Blocked: ' + autoSwitch.blockedReason)
                : null,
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

    /**
     * What happened, newest first.
     *
     * Every other section shows current state; none of them can say WHEN a price was
     * last read or WHO rewrote the pipeline. That gap matters because a preset write
     * is irreversible: an operator seeing a new order needs the cause next to it.
     *
     * The journal is an event list, not a log. Polls that decide nothing are absent on
     * purpose - a per-poll entry would bury the few events worth reading.
     */
    function Journal() {
      const [data, setData] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [filter, setFilter] = useState('all')

      const load = useCallback(async () => {
        setBusy(true)
        setError(null)
        try {
          const response = await fetch('/api/ggwp-openrouter-manager/journal?limit=200', { credentials: 'same-origin' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          setData(await response.json())
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const events = data?.events ?? []
      const shown = filter === 'all' ? events : events.filter((row) => row.kind === filter)
      // Sorting stays client-side: the journal already arrives in time order, and an
      // operator flipping the sort wants to re-read the same set, not refetch it.
      const journalSort = useSortable(shown, {
        at: (row) => row.at ?? null,
        kind: (row) => row.kind ?? null,
      })

      const colour = (kind) => {
        if (kind === 'switch-written' || kind === 'key-created' || kind === 'omniroute-sync') return 'ok'
        if (kind === 'error') return 'err'
        if (kind === 'cooldown') return 'warn'
        return 'ok'
      }

      const sentence = (row) => {
        const d = row.detail ?? {}
        if (row.kind === 'price-read') {
          return (d.providers ?? 0) + ' providers ranked, cheapest ' + (d.cheapest ?? '–')
        }
        if (row.kind === 'switch-written') {
          return 'pipeline rewritten: ' + (d.from ?? []).join(' → ') + '  ⇒  ' + (d.to ?? []).join(' → ')
            + (d.savingShare === null || d.savingShare === undefined ? '' : ' (saving ' + (Math.round(d.savingShare * 1000) / 10) + '%)')
        }
        if (row.kind === 'key-created') {
          return 'generated API key: ' + (d.name ?? 'Arbiter-Key') + (d.limit ? ' ($' + d.limit + ' limit)' : '') + (d.keyMasked ? ' · ' + d.keyMasked : '')
        }
        if (row.kind === 'credential-updated') {
          return 'credentials updated via panel'
        }
        if (row.kind === 'omniroute-sync') {
          return 'OmniRoute combo routes synchronized'
        }
        if (row.kind === 'cooldown') return d.reason ?? 'inside the cooldown'
        if (row.kind === 'switch-declined') return d.reason ?? 'declined'
        if (row.kind === 'error') return (d.scope ?? 'error') + ': ' + (d.message ?? 'unknown')
        return row.kind
      }

      return h('div', { style: styles.section },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10 } },
          h('h2', { style: styles.h2 }, 'Journal'),
          h('button', { style: { ...styles.button, marginLeft: 'auto' }, onClick: load, disabled: busy },
            busy ? 'Loading…' : 'Reload'),
        ),
        h('div', { style: styles.note },
          'Newest first. A rewrite is recorded with both orders and the saving; a decline ' +
          'is recorded once per reason, not once per poll, so the list stays readable.'),
        error ? h('div', { style: styles.err }, error) : null,
        h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
          ['all'].concat(data?.kinds ?? []).map((kind) =>
            h('button', {
              key: kind,
              style: {
                ...styles.button,
                padding: '2px 8px',
                fontSize: 11,
                // The active filter is marked by weight and a border, not only colour:
                // colour alone is invisible to anyone who cannot distinguish it.
                fontWeight: filter === kind ? 700 : 400,
                borderBottom: filter === kind ? '2px solid currentColor' : '2px solid transparent',
              },
              onClick: () => setFilter(kind),
            }, kind)),
        ),
        events.length === 0 && !error
          ? h('div', { style: styles.note }, data === null ? 'Loading…' : 'No events recorded yet.')
          : null,
        shown.length > 0
          ? h('table', { style: { ...styles.table, marginTop: 8 } },
              h('thead', null, h('tr', null,
                h(SortHeader, { label: 'When', columnKey: 'at', align: 'left', sortKey: journalSort.sortKey, direction: journalSort.direction, toggle: journalSort.toggle }),
                h(SortHeader, { label: 'Event', columnKey: 'kind', align: 'left', sortKey: journalSort.sortKey, direction: journalSort.direction, toggle: journalSort.toggle }),
                h('th', { style: { ...styles.th, ...styles.thLeft } }, 'What happened'),
              )),
              h('tbody', null, journalSort.sorted.map((row) => h('tr', { key: row.id },
                h('td', { style: { ...styles.td, ...styles.tdLeft, ...styles.mono } }, when(row.at)),
                h('td', { style: { ...styles.td, ...styles.tdLeft } },
                  h('span', { style: styles.badge(colour(row.kind) === 'err' ? 'warn' : colour(row.kind)) }, row.kind)),
                h('td', { style: { ...styles.td, ...styles.tdLeft } }, sentence(row)),
              ))),
            )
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

      return h('div', { className: 'ggwp-or-page', style: styles.page },
        // The scroll rules travel with the component rather than a stylesheet, so the
        // panel carries its own behaviour and cannot depend on a global sheet loading.
        h('style', { key: 'scroll-css' }, styles.scrollCss),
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
                snapshot?.accountHelp ||
                'Account balance is unavailable without an OpenRouter Management Key. Enter your management key in the Credentials section to view total purchased credits and remaining balance.'),
        ),

        h(KeyUsage, { keyInfo: snapshot?.keyInfo ?? null }),

        h(Credentials, { credentials, onReload: () => void load(true) }),

        h(Analytics, { analytics: snapshot?.analytics ?? null }),

        h(Tokens, null),

        h(Journal, null),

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
