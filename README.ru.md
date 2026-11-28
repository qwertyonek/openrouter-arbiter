<div align="center">

<img src="widget/banner.svg" alt="OpenRouter Arbiter Banner" width="100%" />

<br/>
<br/>

[![License: MIT](https://img.shields.io/badge/Лицензия-MIT-blue.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933.svg?style=flat-square&logo=node.js)](https://nodejs.org)
[![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB.svg?style=flat-square&logo=python)](https://python.org)
[![Tests Passing](https://img.shields.io/badge/тесты-197%20пройдены-success.svg?style=flat-square)](packages/core/test)
[![OpenRouter API](https://img.shields.io/badge/OpenRouter-v1%20endpoints-6366f1.svg?style=flat-square)](https://openrouter.ai/docs)
[![Hermes Ready](https://img.shields.io/badge/Hermes%20Agent-Plugin%20Ready-06b6d4.svg?style=flat-square)](https://hermes-agent.nousresearch.com)

**Универсальный движок ценового арбитража, аналитики prompt-кеша и оптимизации роутинга для OpenRouter**

[🇷🇺 Русский](README.ru.md) • [🇬🇧 English](README.md)

</div>

---

## ⚡ Проблема: Невидимые утечки бюджета на инференс

Когда вы делаете запрос к модели в OpenRouter (например, `deepseek/deepseek-chat`, `anthropic/claude-3.5-sonnet`, `meta-llama/llama-3.3-70b-instruct` или `qwen/qwen-2.5-72b-instruct`), OpenRouter распределяет ваши токены между десятками независимых бэкенд-провайдеров (DeepInfra, Together, Fireworks, Chutes, Lepton, Wafer, Sail Research, Novita и др.).

Без динамического контроля это приводит к трём критическим проблемам:
1. **Колоссальный разброс цен за одни и те же веса:** Для одной и той же открытой модели цены у разных поставщиков колеблются от **$0.036 до $0.15+ за миллион токенов** — это **разница более чем в 4 раза** за абсолютно одинаковый результат генерации.
2. **Игнорирование скидок за кеш промпта (Prompt Caching):** В агентских сессиях с длинным контекстом кеширование промптов экономит до **90% расходов**. Однако стандартный слепой роутер часто направляет запрос на эндпоинт без поддержки кеша вместо провайдера со сверхдешёвым `input_cache_read`.
3. **Потеря точности на числах с плавающей точкой:** Стандартный подсчёт стоимости в `Number` (IEEE-754 double) теряет центы при сложении долей типа `$0.000000036` за токен на дистанции сотен тысяч запросов.

---

## 🚀 Решение: OpenRouter Arbiter

**OpenRouter Arbiter** в реальном времени мониторит каталог эндпоинтов OpenRouter, оценивает конкурирующих провайдеров под ваш реальный профиль токенов и автоматически рассчитывает оптимальную цепочку вызовов `provider.order` с защитой от сбоев.

```
                    ┌────────────────────────────────────────────────────────┐
                    │                    Ваш Агент / Шлюз                    │
                    │         (Hermes Agent • OmniRoute • DSH • App)         │
                    └───────────────────────────┬────────────────────────────┘
                                                │
                                    1. Запрос модели и сценария
                                                │
                    ┌───────────────────────────▼────────────────────────────┐
                    │                Движок OpenRouter Arbiter               │
                    │  • Целочисленная математика (пикодоллары 10⁻¹² USD)    │
                    │  • Скрейпер тарифов эндпоинтов (/models/.../endpoints) │
                    │  • Симулятор кеша промпта (Cold / Expected / Warm)     │
                    │  • Защита от флаппинга (Stability Polls & Cooldown)    │
                    └───────────────────────────┬────────────────────────────┘
                                                │
                                2. Ранжированная цепочка провайдеров
                                                │
                    ┌───────────────────────────▼────────────────────────────┐
                    │                      OpenRouter                        │
                    │  { "provider": { "order": ["Cheapest", "Fallback"] } } │
                    └────────────────────────────────────────────────────────┘
```

---

## 🌐 Универсальная поддержка моделей (Не только DeepSeek)

**OpenRouter Arbiter универсален.** Он работает со всем каталогом OpenRouter (**470+ моделей**):

| Семейство моделей | Примеры | Оцениваемые конкурирующие поставщики |
| :--- | :--- | :--- |
| **DeepSeek** | `deepseek-v4.1-flash`, `deepseek-chat (v3)`, `deepseek-r1` | DeepInfra, Together, Chutes, Wafer, Sail, StreamLake (50+ эндпоинтов) |
| **Meta Llama** | `llama-3.3-70b-instruct`, `llama-3.1-405b`, `llama-3-8b` | Together, Fireworks, DeepInfra, Lepton, Novita, Groq, Cerebras |
| **Anthropic** | `claude-3.5-sonnet`, `claude-3.5-haiku`, `claude-3-opus` | Сравнение прямого Anthropic, Vertex AI и AWS Bedrock через OpenRouter |
| **Qwen** | `qwen-2.5-72b-instruct`, `qwen-2.5-coder-32b` | DeepInfra, Together, Fireworks, Chutes, Novita |
| **Mistral** | `mistral-large`, `codestral`, `pixtral-12b` | Mistral AI Direct против Lepton и Together |

---

## ✨ Ключевые возможности

- 🎯 **Финансовая точность в BigInt-пикодолларах:** Все расчёты ведутся в целых пикодолларах ($10^{-12}$ USD, `1 USD = 1,000,000,000,000 pico`). Погрешность округления исключена полностью.
- 🛡 **Безопасная обработка сентинела `-1`:** `openrouter/auto` отдаёт `pricing.prompt: "-1"` для динамической тарификации. Arbiter отвергает отрицательные сентинелы, чтобы авто-роутер не казался «самым дешёвым», при этом сохраняя честный `$0` для бесплатных моделей.
- ⚡ **Сценарии с учётом кеша промпта:**
  - **Cold (0% кеша):** Новые разовые запросы, пакетная обработка без общего контекста.
  - **Expected (60% кеша):** Стандартные многошаговые агентские сессии парного программирования.
  - **Warm (95% кеша):** Работа с большими системными промптами и индексами кодовых баз.
- 🔒 **Защита от флаппинга (Stability Guards):** Чтобы переключить роутинг, более дешёвый провайдер обязан лидировать $N$ циклов опроса подряд, обеспечивать экономию от 10% и соблюдать кулдаун.
- 📊 **Интерактивный виджет в чате:** Рендерит красивую живую панель прямо в интерфейсе десктопного приложения Hermes Agent с поддержкой системных CSS-переменных темы (`var(--card)`, `var(--foreground)`, `var(--accent)`).
- 🧩 **Мультиплатформенность:**
  - **Python:** Пакет `pip install -e python` и CLI-утилита `openrouter-arbiter`.
  - **Node.js Core:** Пакет `@openrouter-arbiter/core` с набором из 197 тестов.
  - **Плагин Hermes Agent:** Слэш-команда `/openrouter` и CLI `hermes openrouter`.
  - **Шлюз OmniRoute:** Прямая синхронизация с комбо и базой данных шлюза.
  - **DeepSeek Harness:** Нативный плагин Cordis для веб-интерфейса.

---

## 📂 Структура репозитория

```
openrouter-arbiter/
├── packages/
│   └── core/               # Ядро Node.js ESM (pricing, optimizer, client, tracker)
│       ├── lib/core/       # Чистая логика без внешних runtime-зависимостей
│       └── test/           # 197 юнит-тестов на реальных фикстурах без сети
├── python/                 # Пакет Python 3.10+ и автономный CLI
│   └── openrouter_arbiter/ # Порт ядра точных расчетов и оптимизатора на Python
├── plugins/
│   ├── hermes/             # Плагин для агента Hermes (/openrouter)
│   └── dsh/                # Плагин для DeepSeek Harness Cordis + UI сайдбара
├── widget/                 # Интерактивный HTML-виджет и визуальные ассеты
├── README.md               # Документация на английском
└── README.ru.md            # Документация на русском
```

---

## 🛠 Быстрый старт

### 1. Python CLI

```bash
# Клонирование репозитория
git clone https://github.com/GGWP-Shop/openrouter-arbiter.git
cd openrouter-arbiter/python

# Установка в режиме разработки
pip install -e .

# Проверка баланса и лимитов ключа (читает OPENROUTER_API_KEY из окружения или ~/.hermes/.env)
openrouter-arbiter status

# Сравнение цен провайдеров для любой модели
openrouter-arbiter compare deepseek/deepseek-v4.1-flash-1017
openrouter-arbiter compare meta-llama/llama-3.3-70b-instruct
```

### 2. Ядро Node.js

```bash
cd packages/core

# Запуск набора тестов (197 тестов)
npm test
```

### 3. Плагин для Hermes Agent

Сделайте симлинк или скопируйте `plugins/hermes` в каталог плагинов вашего профиля:

```bash
ln -s "$(pwd)/plugins/hermes" ~/.hermes/plugins/openrouter-manager
hermes plugins enable openrouter-manager
```

В окне чата Hermes:
- `/openrouter` — Открывает интерактивный виджет со сводкой баланса и котировками.
- `/openrouter compare <model>` — Сравнивает тарифы для заданной модели.
- `/openrouter scenario <cold|expected|warm>` — Переключает сценарии кеширования в реальном времени.

### 4. Интеграция со шлюзом OmniRoute

Если у вас запущен шлюз OmniRoute (`CT 114`):
1. Подключите OpenRouter в разделе `provider_connections`.
2. OpenRouter Arbiter генерирует рекомендованный JSON цепочки провайдеров:
```json
{
  "provider": {
    "order": ["Wafer", "Sail Research", "DeepInfra", "Together"],
    "allow_fallbacks": true,
    "data_collection": "deny"
  }
}
```
3. Передавайте этот блок в теле запроса к модели либо зафиксируйте в комбо OmniRoute.

---

## 🧮 Три золотых финансовых правила

1. **Отсутствующая цена — не ноль:** Если эндпоинт не опубликовал цену за reasoning или запись в кеш, Arbiter отдаёт известную сумму и счётчик `unpriced_count`, вместо подстановки выдуманного нуля или поломки итоговой суммы через `NaN`.
2. **Отвержение сентинела `-1`:** Отрицательные значения динамических роутеров никогда не считаются выигрышной скидкой.
3. **Reasoning-токены не считаются дважды:** OpenRouter уже включает токены рассуждения внутрь `completion_tokens`; Arbiter никогда не прибавляет их повторно.

---

## 📜 Лицензия

MIT License. Создано для автономных экосистем агентов, AI-шлюзов и высоконагруженного продакшена.
