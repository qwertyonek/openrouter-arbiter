"""Generates the interactive HTML preview widget for the Hermes desktop app."""

from __future__ import annotations

import html
import json
from pathlib import Path
from typing import Any, Dict, List

SCRATCH_DIR = Path.home() / ".hermes" / "cache" / "scratch"
WIDGET_PATH = SCRATCH_DIR / "openrouter-widget.html"


def generate_widget_html(
    auth_data: Dict[str, Any],
    model_slug: str,
    ranked_endpoints: List[Dict[str, Any]],
    recommendation: Dict[str, Any],
    cache_scenario: str = "expected"
) -> str:
    """Generate self-contained HTML widget conforming to Hermes theme variables."""
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    
    # Auth stats
    is_valid = auth_data.get("valid", False)
    limit = auth_data.get("limit_usd")
    usage = auth_data.get("usage_usd", 0.0)
    remaining = auth_data.get("remaining_usd")
    label = auth_data.get("label", "Default Key")
    
    limit_str = f"${limit:.2f}" if limit is not None else "Unlimited"
    usage_str = f"${usage:.2f}"
    credits_rem = auth_data.get("credits_remaining")
    if credits_rem is not None:
        rem_str = f"${credits_rem:.2f}"
    elif remaining is not None:
        rem_str = f"${remaining:.2f}"
    elif limit is not None:
        rem_str = f"${max(0.0, limit - usage):.2f}"
    else:
        rem_str = "Unlimited"
    is_limit_reached = remaining is not None and remaining <= 0.0
    
    # Progress bar calculation
    progress_pct = 100
    if limit and limit > 0:
        progress_pct = min(100, max(0, int((usage / limit) * 100)))

    # Endpoints rows
    rows_html = []
    for idx, ep in enumerate(ranked_endpoints[:10]):
        rank_badge = f"<span class='rank rank-{idx+1}'>#{idx+1}</span>"
        cache_icon = "⚡" if ep.get("has_cache_discount") else "–"
        row = f"""
        <tr>
            <td class="cell-rank">{rank_badge}</td>
            <td class="cell-provider"><strong>{html.escape(ep['provider_name'])}</strong></td>
            <td class="cell-price">{ep['cost_usd_formatted']}</td>
            <td class="cell-detail">{ep['prompt_rate']}</td>
            <td class="cell-detail">{ep['cache_read_rate']}</td>
            <td class="cell-detail">{ep['completion_rate']}</td>
            <td class="cell-cache">{cache_icon}</td>
        </tr>
        """
        rows_html.append(row)
        
    table_rows = "\n".join(rows_html) if rows_html else "<tr><td colspan='7' style='text-align:center;padding:16px;'>Нет доступных эндпоинтов</td></tr>"
    
    # JSON provider order snippet
    provider_order = recommendation.get("order", [])
    routing_snippet = json.dumps({
        "provider": {
            "order": provider_order,
            "allow_fallbacks": True,
            "data_collection": "deny"
        }
    }, indent=2)

    cheapest_name = recommendation.get("cheapest_provider", "—")
    savings_pct = recommendation.get("max_savings_percent", 0.0)

    html_content = f"""<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<style>
  :root {{
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }}
  * {{
    box-sizing: border-box;
    margin: 0;
    padding: 0;
  }}
  body {{
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Geist", Helvetica, Arial, sans-serif;
    color: var(--foreground, #e4e4e7);
    background: transparent;
    font-size: 13px;
    line-height: 1.5;
    padding: 4px 0;
  }}
  .card {{
    background: var(--card, rgba(255, 255, 255, 0.04));
    border: 1px solid var(--border, rgba(255, 255, 255, 0.1));
    border-radius: 10px;
    overflow: hidden;
    margin-bottom: 12px;
  }}
  .card-header {{
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.08));
    background: rgba(255, 255, 255, 0.02);
  }}
  .card-title {{
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    gap: 8px;
  }}
  .status-dot {{
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: {'#ef4444' if is_limit_reached else '#10b981'};
    box-shadow: 0 0 6px {'#ef4444' if is_limit_reached else '#10b981'};
  }}
  .card-body {{
    padding: 12px 14px;
  }}
  .metrics-grid {{
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 10px;
    margin-bottom: 12px;
  }}
  .metric-box {{
    background: rgba(255, 255, 255, 0.02);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.06));
    border-radius: 6px;
    padding: 8px 10px;
  }}
  .metric-label {{
    font-size: 11px;
    color: var(--muted-foreground, #a1a1aa);
    margin-bottom: 4px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }}
  .metric-value {{
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.02em;
  }}
  .metric-value.danger {{
    color: #f87171;
  }}
  .metric-value.success {{
    color: #4ade80;
  }}
  .metric-value.accent {{
    color: var(--accent, #38bdf8);
  }}
  .bar-container {{
    height: 6px;
    background: rgba(255, 255, 255, 0.08);
    border-radius: 999px;
    overflow: hidden;
    margin-top: 6px;
  }}
  .bar-fill {{
    height: 100%;
    width: {progress_pct}%;
    background: {'#ef4444' if is_limit_reached else 'var(--accent, #38bdf8)'};
    border-radius: 999px;
    transition: width 0.3s var(--ease-out);
  }}
  .controls-bar {{
    display: flex;
    gap: 8px;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
  }}
  .pill-group {{
    display: flex;
    gap: 4px;
    background: rgba(255, 255, 255, 0.04);
    padding: 2px;
    border-radius: 6px;
  }}
  .btn {{
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
    color: var(--foreground, #e4e4e7);
    padding: 4px 10px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s var(--ease-out);
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }}
  .btn:hover {{
    background: rgba(255, 255, 255, 0.12);
  }}
  .btn:active {{
    transform: scale(0.97);
  }}
  .btn.active {{
    background: var(--accent, #38bdf8);
    color: #000;
    border-color: transparent;
    font-weight: 600;
  }}
  table {{
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }}
  th {{
    text-align: left;
    padding: 6px 8px;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-foreground, #a1a1aa);
    border-bottom: 1px solid var(--border, rgba(255, 255, 255, 0.08));
  }}
  td {{
    padding: 7px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  }}
  tr:last-child td {{
    border-bottom: none;
  }}
  .cell-rank {{
    width: 32px;
  }}
  .rank {{
    display: inline-block;
    padding: 1px 5px;
    border-radius: 4px;
    font-size: 10px;
    font-weight: 600;
    background: rgba(255, 255, 255, 0.06);
  }}
  .rank-1 {{
    background: rgba(34, 197, 94, 0.2);
    color: #4ade80;
    border: 1px solid rgba(34, 197, 94, 0.4);
  }}
  .cell-price {{
    font-weight: 600;
    color: var(--accent, #38bdf8);
  }}
  .cell-detail {{
    color: var(--muted-foreground, #a1a1aa);
    font-family: ui-monospace, monospace;
    font-size: 11px;
  }}
  .cell-cache {{
    text-align: center;
  }}
  pre {{
    background: rgba(0, 0, 0, 0.25);
    border: 1px solid var(--border, rgba(255, 255, 255, 0.06));
    border-radius: 6px;
    padding: 8px 10px;
    font-family: ui-monospace, monospace;
    font-size: 11px;
    color: #a1a1aa;
    overflow-x: auto;
  }}
  .savings-callout {{
    display: flex;
    align-items: center;
    gap: 8px;
    background: rgba(34, 197, 94, 0.1);
    border: 1px solid rgba(34, 197, 94, 0.2);
    border-radius: 6px;
    padding: 8px 12px;
    margin-bottom: 10px;
    font-size: 12px;
  }}
</style>
</head>
<body>

<div class="card">
  <div class="card-header">
    <div class="card-title">
      <span class="status-dot"></span>
      OpenRouter Account: {html.escape(label)}
    </div>
    <div>
      <button class="btn" data-hermes-send="/openrouter refresh">⟳ Обновить данные</button>
    </div>
  </div>
  <div class="card-body">
    <div class="metrics-grid">
      <div class="metric-box">
        <div class="metric-label">Лимит ключа</div>
        <div class="metric-value">{limit_str}</div>
      </div>
      <div class="metric-box">
        <div class="metric-label">Израсходовано</div>
        <div class="metric-value {'danger' if is_limit_reached else ''}">{usage_str}</div>
      </div>
      <div class="metric-box">
        <div class="metric-label">Остаток бюджета</div>
        <div class="metric-value {'danger' if is_limit_reached else 'success'}">{rem_str}</div>
      </div>
      <div class="metric-box">
        <div class="metric-label">OmniRoute шлюз</div>
        <div class="metric-value success">Подключен (CT 114)</div>
      </div>
    </div>
    <div class="bar-container">
      <div class="bar-fill"></div>
    </div>
  </div>
</div>

<div class="card">
  <div class="card-header">
    <div class="card-title">
      Модель: <code>{html.escape(model_slug)}</code> ({len(ranked_endpoints)} эндпоинтов)
    </div>
    <div class="pill-group">
      <button class="btn {'active' if cache_scenario == 'cold' else ''}" data-hermes-send="/openrouter scenario cold">Cold (0%)</button>
      <button class="btn {'active' if cache_scenario == 'expected' else ''}" data-hermes-send="/openrouter scenario expected">Expected (60%)</button>
      <button class="btn {'active' if cache_scenario == 'warm' else ''}" data-hermes-send="/openrouter scenario warm">Warm (95%)</button>
    </div>
  </div>
  <div class="card-body">
    <div class="savings-callout">
      <span>💡 Самый выгодный провайдер: <strong>{html.escape(cheapest_name)}</strong>. Разница с дорогими эндпоинтами достигает <strong>{savings_pct}%</strong> экономии!</span>
    </div>

    <table>
      <thead>
        <tr>
          <th>#</th>
          <th>Провайдер</th>
          <th>Расчёт (50k+1k)</th>
          <th>Prompt / 1M</th>
          <th>Cache Read / 1M</th>
          <th>Compl / 1M</th>
          <th>Кеш</th>
        </tr>
      </thead>
      <tbody>
        {table_rows}
      </tbody>
    </table>
  </div>
</div>

<div class="card">
  <div class="card-header">
    <div class="card-title">⚙ Рекомендованная конфигурация маршрутизации (Provider Fallback Chain)</div>
    <button class="btn" onclick="navigator.clipboard.writeText(document.getElementById('code-snip').innerText); this.innerText='Скопировано!'; setTimeout(()=>this.innerText='Копировать', 1500)">Копировать JSON</button>
  </div>
  <div class="card-body">
    <pre id="code-snip">{html.escape(routing_snippet)}</pre>
  </div>
</div>

</body>
</html>
"""
    with open(WIDGET_PATH, "w", encoding="utf-8") as f:
        f.write(html_content)
        
    return str(WIDGET_PATH)
