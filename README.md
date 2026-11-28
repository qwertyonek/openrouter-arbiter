<div align="center">

<img src="widget/banner.svg" alt="OpenRouter Arbiter Banner" width="100%" />

<br/>
<br/>

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg?style=flat-square&logo=node.js)](https://nodejs.org)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg?style=flat-square&logo=python)](https://python.org)
[![Tests Passing](https://img.shields.io/badge/tests-197%20passed-success.svg?style=flat-square)](packages/core/test)
[![OpenRouter API](https://img.shields.io/badge/OpenRouter-v1%20endpoints-6366f1.svg?style=flat-square)](https://openrouter.ai/docs)
[![Hermes Ready](https://img.shields.io/badge/Hermes%20Agent-Plugin%20Ready-06b6d4.svg?style=flat-square)](https://hermes-agent.nousresearch.com)

**Universal OpenRouter Price Arbitrage, Prompt-Cache Analytics & Dynamic Provider Routing Engine**

[🇬🇧 English](README.md) • [🇷🇺 Русский](README.ru.md)

</div>

---

## ⚡ The Problem: Invisible Inference Drain

When you request a model on OpenRouter (e.g. `deepseek/deepseek-chat`, `anthropic/claude-3.5-sonnet`, `meta-llama/llama-3.3-70b-instruct`, or `qwen/qwen-2.5-72b-instruct`), OpenRouter routes your tokens across dozens of independent backend providers (DeepInfra, Together, Fireworks, Chutes, Lepton, Wafer, Sail Research, Novita, etc.).

Without dynamic oversight, this leads to three major problems:
1. **Price Disparity for the Same Weights:** The exact same open-weight model often ranges from **$0.036 to $0.15+ per million tokens** across competing providers — a **4× price difference** for identical outputs.
2. **Ignored Prompt Caching Discounts:** In long agentic conversations, prompt caching saves up to **90% of token costs**, yet default routing often picks an endpoint with zero cache discounts over one with cheap `input_cache_read`.
3. **Double Precision Floating-Point Drift:** Typical token accounting in `Number` (IEEE-754 double) drops cents when computing fractions like `$0.000000036` per token across millions of requests.

---

## 🚀 The Solution: OpenRouter Arbiter

**OpenRouter Arbiter** monitors the entire OpenRouter endpoint catalog in real time, scores competing providers against your exact token usage profile, and automatically computes optimal `provider.order` fallback chains.

```
                    ┌────────────────────────────────────────────────────────┐
                    │                   Your Agent / Gateway                 │
                    │         (Hermes Agent • OmniRoute • DSH • App)         │
                    └───────────────────────────┬────────────────────────────┘
                                                │
                                    1. Query Model & Scenario
                                                │
                    ┌───────────────────────────▼────────────────────────────┐
                    │               OpenRouter Arbiter Engine                │
                    │  • Integer Pico-Dollar Math (1e-12 USD)                │
                    │  • Real-Time Endpoint Scraper (/models/.../endpoints)   │
                    │  • Prompt Cache Simulator (Cold / Expected / Warm)     │
                    │  • Stability Guard (Anti-Flapping Cooldown)            │
                    └───────────────────────────┬────────────────────────────┘
                                                │
                                2. Ranked Provider Fallback Chain
                                                │
                    ┌───────────────────────────▼────────────────────────────┐
                    │                      OpenRouter                        │
                    │  { "provider": { "order": ["Cheapest", "Fallback"] } } │
                    └────────────────────────────────────────────────────────┘
```

---

## 🌐 Universal Model Coverage (Not Just DeepSeek)

**OpenRouter Arbiter is universal.** It operates across the entire catalog of **470+ models** on OpenRouter:

| Model Family | Examples | Competing Providers Evaluated |
| :--- | :--- | :--- |
| **DeepSeek** | `deepseek-v4.1-flash`, `deepseek-chat (v3)`, `deepseek-r1` | DeepInfra, Together, Chutes, Wafer, Sail, StreamLake (50+ endpoints) |
| **Meta Llama** | `llama-3.3-70b-instruct`, `llama-3.1-405b`, `llama-3-8b` | Together, Fireworks, DeepInfra, Lepton, Novita, Groq, Cerebras |
| **Anthropic** | `claude-3.5-sonnet`, `claude-3.5-haiku`, `claude-3-opus` | Direct Anthropic vs. Vertex AI vs. AWS Bedrock routing |
| **Qwen** | `qwen-2.5-72b-instruct`, `qwen-2.5-coder-32b` | DeepInfra, Together, Fireworks, Chutes, Novita |
| **Mistral** | `mistral-large`, `codestral`, `pixtral-12b` | Mistral AI Direct vs. Lepton vs. Together |

---

## ✨ Key Capabilities

- 🎯 **Integer Financial Precision (Pico-Dollars):** All money is calculated in integer picodollars ($10^{-12}$ USD, `1 USD = 1,000,000,000,000 pico`). Zero floating-point drift.
- 🛡 **Sentinel `-1` Safety:** `openrouter/auto` publishes `pricing.prompt: "-1"` for dynamic routing. Arbiter rejects negative sentinels so auto-routers don't masquerade as "cheapest", while preserving genuine `$0` free endpoints.
- ⚡ **Prompt-Cache Aware Scenarios:** Evaluates three real-world consumption patterns:
  - **Cold (0% Cache):** Fresh queries, stateless batch jobs.
  - **Expected (60% Cache):** Typical agentic multi-turn pair-programming.
  - **Warm (95% Cache):** Massive system prompts, long-context repository indexing.
- 🔒 **Stability Guards & Cooldowns:** Requires $N$ consecutive winning polls before proposing a routing change. Prevents flapping from temporary latency spikes or price wobbles.
- 📊 **Interactive Chat Widgets:** Renders live HTML dashboards in Hermes Agent chat using native CSS theme variables (`var(--card)`, `var(--foreground)`, `var(--accent)`).
- 🧩 **Multi-Platform:**
  - **Python Package:** `pip install -e python` + CLI `openrouter-arbiter`.
  - **Node.js Core:** `@openrouter-arbiter/core` with 197 passing unit tests.
  - **Hermes Agent Plugin:** Slash command `/openrouter` + CLI `hermes openrouter`.
  - **OmniRoute AI Gateway:** Direct database & combo synchronization.
  - **DeepSeek Harness:** Native Cordis plugin.

---

## 📂 Repository Structure

```
openrouter-arbiter/
├── packages/
│   └── core/               # Node.js ESM core (pricing, optimizer, client, tracker)
│       ├── lib/core/       # Pure logic without external runtime dependencies
│       └── test/           # 197 zero-network, fixture-backed unit tests
├── python/                 # Python 3.10+ package & standalone CLI
│   └── openrouter_arbiter/ # Python port of the precision pricing & optimizer engine
├── plugins/
│   ├── hermes/             # Hermes Agent gateway/CLI plugin (/openrouter)
│   └── dsh/                # DeepSeek Harness Cordis plugin + sidebar UI
├── widget/                 # Interactive HTML preview widget & visual assets
├── README.md               # English documentation
└── README.ru.md            # Russian documentation
```

---

## 🛠 Quick Start

### 1. Python CLI

```bash
# Clone the repository
git clone https://github.com/GGWP-Shop/openrouter-arbiter.git
cd openrouter-arbiter/python

# Install in editable mode
pip install -e .

# Check key status & budget (reads OPENROUTER_API_KEY from env or ~/.hermes/.env)
openrouter-arbiter status

# Compare providers for any model
openrouter-arbiter compare deepseek/deepseek-v4.1-flash-1017
openrouter-arbiter compare meta-llama/llama-3.3-70b-instruct
```

### 2. Node.js Core

```bash
cd packages/core

# Run the test suite (197 unit tests)
npm test
```

### 3. Hermes Agent Plugin

Symlink or copy `plugins/hermes` to your profile plugins directory:

```bash
ln -s "$(pwd)/plugins/hermes" ~/.hermes/plugins/openrouter-manager
hermes plugins enable openrouter-manager
```

In your Hermes chat session:
- `/openrouter` — Renders the interactive widget with live stats and pricing table.
- `/openrouter compare <model>` — Compares provider rates for a specific model.
- `/openrouter scenario <cold|expected|warm>` — Tests cache scenarios live.

### 4. OmniRoute AI Gateway Integration

If you run a self-hosted OmniRoute gateway (`CT 114`):
1. Connect OpenRouter in `provider_connections`.
2. OpenRouter Arbiter can output the recommended fallback chain JSON:
```json
{
  "provider": {
    "order": ["Wafer", "Sail Research", "DeepInfra", "Together"],
    "allow_fallbacks": true,
    "data_collection": "deny"
  }
}
```
3. Pass this payload into your request or configure it as a default combo in OmniRoute.

---

## 🧮 The Three Financial Golden Rules

1. **Missing Price ≠ Zero:** If an endpoint doesn't publish a price for reasoning or cache writes, Arbiter returns the known sum alongside an `unpriced_count` counter, rather than hallucinating a zero or poisoning the entire sum with `NaN`.
2. **Sentinel `-1` Rejection:** Negative prices from auto-routers are never treated as negative cost.
3. **No Double-Counting Reasoning Tokens:** Reasoning tokens are already reported inside `completion_tokens` by OpenRouter; Arbiter never adds them a second time.

---

## 📜 License

MIT License. Developed for autonomous agent ecosystems, LLM gateways, and production AI workflows.
