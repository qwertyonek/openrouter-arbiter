# OpenRouter Arbiter (Core Architecture)

## Purpose & Scope
OpenRouter Arbiter is an intelligent, high-precision price arbitrage, prompt-cache analytics, dynamic provider routing, and key provisioning engine for OpenRouter and OmniRoute Gateway.
Works with ANY model in the OpenRouter catalog (DeepSeek, Claude, Llama 3.3, Qwen 2.5, Mistral, OpenAI, etc.) where multiple inference providers compete on cost, throughput, and cache discounts.

## Key Principles & Capabilities
1. **Universal Model Coverage & Full Catalogue Ranking**:
   - Scores every provider serving any given model on OpenRouter (DeepInfra, Fireworks, Together, Chutes, Lepton, Wafer, Sail Research, etc.).
   - Builds optimal 3-provider pipelines dynamically from the whole catalog, ranked by expected workload cost, latency percentiles (`p50`), throughput, and uptime (>=95% floor).
2. **Integer Financial Precision (Pico-dollars)**:
   - Eliminates IEEE-754 double precision loss.
   - All monetary calculations are performed in integer picodollars (1e-12 USD).
   - Handles the `-1` dynamic pricing sentinel (e.g. `openrouter/auto`) safely by rejecting negative prices while preserving genuine $0 free endpoints.
3. **Prompt Cache Awareness**:
   - Models token usage across 3 distinct scenarios: `cold` (0% cache), `expected` (60% agent cache), and `warm` (95% long-context / repetitive cache).
   - Properly accounts for `input_cache_read` discounts and `input_cache_write` surcharges.
4. **Stability Guards & Anti-Flapping**:
   - Requires $N$ consecutive polls with the same winning provider order before recommending a switch.
   - 30-minute cooldown bounds writes to 48/day without arbitrary percentage floors (`minSaving: 0`).
5. **Key Provisioning & Balance Architecture**:
   - Supports dual-key model:
     - `Inference Key` (`OPENROUTER_API_KEY`): Used for completions and key-level usage via `/api/v1/auth/key`.
     - `Management Key` (`OPENROUTER_MANAGEMENT_KEY`): Required for account balance (`/api/v1/credits`) and automated key creation (`POST /api/v1/keys`).
   - UI provides interactive credential management and 1-click scoped key generation with custom spending limits.
6. **OmniRoute Gateway Integration**:
   - Real-time probe and route sync with the OmniRoute Gateway on Proxmox CT 114 (`192.168.1.113:20128`).
7. **Event Journal & Token Analytics**:
   - Append-only persisted journal keeping up to 300 actionable events (`price-read`, `switch-written`, `switch-declined`, `cooldown`, `key-created`, `credential-updated`, `omniroute-sync`).

## Structure
- `python/`: Python package (`openrouter_arbiter`), CLI, Hermes plugin integration.
- `packages/core/`: Node.js ESM core (`lib/core/` + 219 unit tests).
- `plugins/hermes/`: Native Hermes agent plugin bundle.
- `plugins/dsh/`: DeepSeek Harness Cordis plugin with interactive credentials & gateway controls.
- `widget/`: Interactive standalone & embedded dashboard.
