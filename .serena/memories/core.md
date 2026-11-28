# OpenRouter Arbiter (Core Architecture)

## Purpose & Scope
OpenRouter Arbiter is an intelligent, high-precision price arbitrage, prompt-cache analytics, and dynamic provider routing engine for OpenRouter.
Works with ANY model in the OpenRouter catalog (DeepSeek, Claude, Llama 3.3, Qwen 2.5, Mistral, OpenAI, etc.) where multiple inference providers compete on cost, throughput, and cache discounts.

## Key Principles & Capabilities
1. **Universal Model Coverage**: Evaluates real-time pricing across all endpoints serving any given model on OpenRouter (DeepInfra, Fireworks, Together, Chutes, Lepton, Wafer, Sail Research, etc.).
2. **Integer Financial Precision (Pico-dollars)**:
   - Eliminates IEEE-754 double precision loss.
   - All monetary calculations are performed in integer picodollars (1e-12 USD).
   - Handles the `-1` dynamic pricing sentinel (e.g. `openrouter/auto`) safely by rejecting negative prices while preserving genuine $0 free endpoints.
3. **Prompt Cache Awareness**:
   - Models token usage across 3 distinct scenarios: `cold` (0% cache), `expected` (60% agent cache), and `warm` (95% long-context / repetitive cache).
   - Properly accounts for `input_cache_read` discounts and `input_cache_write` surcharges.
4. **Stability Guards & Anti-Flapping**:
   - Requires $N$ consecutive polls with the same winning provider order before recommending a switch.
   - Enforces a minimum savings threshold (e.g. >= 10%) and cooldown periods.
5. **Multi-Platform Integration**:
   - **Hermes Agent Plugin**: Slash command `/openrouter`, CLI `hermes openrouter`, and native desktop HTML preview widget (`::preview`).
   - **OmniRoute Gateway**: Dynamic provider order injection for proxy combos.
   - **DeepSeek Harness (DSH)**: Cordis plugin with sidebar integration.
   - **Standalone Node & Python Library / CLI**.

## Structure
- `python/`: Python package (`openrouter_arbiter`), CLI, Hermes plugin integration.
- `packages/core/`: Node.js ESM core (`lib/core/` + 197 unit tests).
- `plugins/hermes/`: Native Hermes agent plugin bundle.
- `plugins/dsh/`: DeepSeek Harness Cordis plugin.
- `widget/`: Interactive standalone & embedded dashboard.
