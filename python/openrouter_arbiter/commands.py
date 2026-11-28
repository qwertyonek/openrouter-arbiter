"""Command handlers for the openrouter plugin."""

from __future__ import annotations

from typing import Any
import json

from .core.client import fetch_auth_key, fetch_model_endpoints
from .core.optimizer import rank_endpoints, recommend_provider_order
from .widget import generate_widget_html, WIDGET_PATH

DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017"
_CURRENT_SCENARIO = "expected"
_CURRENT_MODEL = DEFAULT_MODEL


def openrouter_command(raw_args: str) -> str:
    """Handler for the /openrouter slash command in Hermes chat."""
    global _CURRENT_SCENARIO, _CURRENT_MODEL
    
    args = (raw_args or "").strip().split()
    subcmd = args[0].lower() if args else ""
    
    if subcmd in ("help", "-h", "--help"):
        return (
            "**Команды /openrouter:**\n\n"
            "• `/openrouter` — открыть интерактивную панель мониторинга и цен\n"
            "• `/openrouter status` — статус ключа OpenRouter, лимиты и расход\n"
            "• `/openrouter compare <model>` — сравнить цены провайдеров для модели\n"
            "• `/openrouter scenario <cold|expected|warm>` — сменить сценарий кеширования\n"
            "• `/openrouter refresh` — принудительно обновить цены и лимиты"
        )
        
    force = False
    if subcmd == "refresh":
        force = True
    elif subcmd == "scenario" and len(args) > 1:
        scen = args[1].lower()
        if scen in ("cold", "expected", "warm"):
            _CURRENT_SCENARIO = scen
    elif subcmd == "compare" and len(args) > 1:
        _CURRENT_MODEL = args[1]
        
    # Fetch key status & endpoints
    auth_data = fetch_auth_key(force=force)
    endpoints = fetch_model_endpoints(_CURRENT_MODEL, force=force)
    
    ranked = rank_endpoints(
        endpoints,
        prompt_tokens=50_000,
        completion_tokens=1_000,
        cache_scenario=_CURRENT_SCENARIO
    )
    recommendation = recommend_provider_order(ranked, top_n=5)
    
    # Generate HTML widget
    widget_file = generate_widget_html(
        auth_data=auth_data,
        model_slug=_CURRENT_MODEL,
        ranked_endpoints=ranked,
        recommendation=recommendation,
        cache_scenario=_CURRENT_SCENARIO
    )
    
    if subcmd == "status":
        limit = auth_data.get("limit_usd")
        usage = auth_data.get("usage_usd", 0.0)
        rem = auth_data.get("remaining_usd")
        limit_s = f"${limit:.2f}" if limit is not None else "Без лимита"
        rem_s = f"${rem:.2f}" if rem is not None else "–"
        return (
            f"**OpenRouter Account Status:**\n"
            f"• Ключ: `{auth_data.get('label', 'Default')}`\n"
            f"• Лимит: {limit_s} | Расход: ${usage:.2f} | Остаток: {rem_s}\n"
            f"• Шлюз OmniRoute: активен на `192.168.1.113:20128`\n\n"
            f"::preview{{file=\"{widget_file}\"}}"
        )
        
    return f"::preview{{file=\"{widget_file}\"}}"


def setup_argparse(subparser: Any) -> None:
    """Setup CLI argparse subparsers for `hermes openrouter`."""
    subs = subparser.add_subparsers(dest="openrouter_command")
    subs.add_parser("status", help="Show account budget and spend")
    subs.add_parser("refresh", help="Force refresh prices and limits")
    
    p_comp = subs.add_parser("compare", help="Compare provider endpoints for a model")
    p_comp.add_argument("model", nargs="?", default=DEFAULT_MODEL, help="Model slug (e.g. deepseek/deepseek-v4.1-flash-1017)")


def handle_cli(args: Any) -> None:
    """Handle CLI execution for `hermes openrouter`."""
    cmd = getattr(args, "openrouter_command", None) or ""
    if cmd == "compare":
        model = getattr(args, "model", DEFAULT_MODEL)
        res = openrouter_command(f"compare {model}")
    else:
        res = openrouter_command(cmd)
    print(res)
