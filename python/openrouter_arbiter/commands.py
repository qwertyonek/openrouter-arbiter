"""Command handlers for the openrouter plugin."""

from __future__ import annotations

from typing import Any
import json
import os
import time

from .core.client import (
    fetch_auth_key,
    fetch_model_endpoints,
    get_gateway_info,
    get_api_key,
    set_api_key,
    get_management_key,
    set_management_key,
    set_routing_mode,
    set_omniroute_host,
)
from .core.optimizer import rank_endpoints, recommend_provider_order
from .widget import generate_widget_html, WIDGET_PATH

DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017"
_CURRENT_SCENARIO = "expected"
_CURRENT_MODEL = DEFAULT_MODEL


def get_status_payload(model: str = DEFAULT_MODEL, scenario: str = "expected", force: bool = False) -> dict[str, Any]:
    """Build structured status & pricing data dict."""
    auth_data = fetch_auth_key(force=force)
    endpoints = fetch_model_endpoints(model, force=force)
    gw = get_gateway_info()
    
    ranked = rank_endpoints(
        endpoints,
        prompt_tokens=50_000,
        completion_tokens=1_000,
        cache_scenario=scenario
    )
    recommendation = recommend_provider_order(ranked)
    
    ranked_list = []
    for ep in ranked:
        ranked_list.append({
            "provider_name": ep.get("provider_name"),
            "prompt_rate": ep.get("prompt_rate"),
            "completion_rate": ep.get("completion_rate"),
            "cost_usd": ep.get("cost_usd_formatted"),
            "diff_pct": ep.get("diff_pct", 0.0),
            "has_cache_discount": ep.get("has_cache_discount", False),
            "cache_read_rate": ep.get("cache_read_rate"),
            "context_length": ep.get("context_length"),
            "quantization": ep.get("quantization")
        })
        
    return {
        "status": "ok",
        "auth": auth_data,
        "gateway": gw,
        "omniroute": {
            "host": gw.get("host"),
            "status": gw.get("status"),
            "mode": gw.get("mode"),
            "label": gw.get("label"),
            "description": gw.get("description"),
            "is_direct": gw.get("is_direct", True)
        },
        "model": model,
        "cache_scenario": scenario,
        "ranked": ranked_list,
        "recommendation": recommendation,
        "total_providers": len(ranked),
        "updated_at": time.strftime("%Y-%m-%d %H:%M:%S")
    }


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
        
    payload = get_status_payload(model=_CURRENT_MODEL, scenario=_CURRENT_SCENARIO, force=force)
    
    ranked_full = rank_endpoints(
        fetch_model_endpoints(_CURRENT_MODEL),
        prompt_tokens=50_000,
        completion_tokens=1_000,
        cache_scenario=_CURRENT_SCENARIO
    )
    
    widget_file = generate_widget_html(
        auth_data=payload["auth"],
        model_name=_CURRENT_MODEL,
        ranked=ranked_full,
        recommendation=payload["recommendation"],
        cache_scenario=_CURRENT_SCENARIO
    )
    
    if subcmd == "status":
        limit = payload["auth"].get("limit_usd")
        usage = payload["auth"].get("usage_usd", 0.0)
        rem = payload["auth"].get("remaining_usd")
        limit_s = f"${limit:.2f}" if limit is not None else "Без лимита"
        rem_s = f"${rem:.2f}" if rem is not None else "–"
        return (
            f"**OpenRouter Account Status:**\n"
            f"• Ключ: `{payload['auth'].get('label', 'Default')}`\n"
            f"• Лимит: {limit_s} | Расход: ${usage:.2f} | Остаток: {rem_s}\n"
            f"• Шлюз OmniRoute: активен на `192.168.1.113:20128`\n\n"
            f"::preview{{file=\"{widget_file}\"}}"
        )
        
    return f"::preview{{file=\"{widget_file}\"}}"


def setup_argparse(subparser: Any) -> None:
    """Setup CLI argparse subparsers for `hermes openrouter`."""
    subs = subparser.add_subparsers(dest="openrouter_command")
    
    status_p = subs.add_parser("status", help="Show account budget and spend")
    status_p.add_argument("--json", action="store_true", help="Emit raw JSON for the desktop widget")
    status_p.add_argument("--cached", action="store_true", help="Do not force refresh")
    status_p.add_argument("--refresh", action="store_true", help="Force refresh prices and limits")
    status_p.add_argument("--model", type=str, default=DEFAULT_MODEL, help="Model to inspect")
    status_p.add_argument("--scenario", type=str, default="expected", help="Cache scenario (cold, expected, warm)")
    
    refresh_p = subs.add_parser("refresh", help="Force refresh prices and limits")
    refresh_p.add_argument("--json", action="store_true", help="Emit raw JSON")
    
    p_comp = subs.add_parser("compare", help="Compare provider endpoints for a model")
    p_comp.add_argument("model", nargs="?", default=DEFAULT_MODEL, help="Model slug")
    p_comp.add_argument("--json", action="store_true", help="Emit raw JSON")
    p_comp.add_argument("--scenario", type=str, default="expected", help="Cache scenario")

    config_p = subs.add_parser("config", help="Get or update OpenRouter Arbiter settings")
    config_p.add_argument("--set-key", type=str, help="Set OpenRouter API Key")
    config_p.add_argument("--set-mgmt-key", type=str, help="Set OpenRouter Management Key")
    config_p.add_argument("--set-mode", type=str, choices=["direct", "omniroute"], help="Set dispatch routing mode")
    config_p.add_argument("--set-omniroute", type=str, help="Set OmniRoute gateway host (e.g. 192.168.1.113:20128)")
    config_p.add_argument("--sync-omniroute", action="store_true", help="Sync best arbiter models directly into OmniRoute priority combo")
    config_p.add_argument("--json", action="store_true", help="Emit JSON output")


def handle_cli(args: Any) -> None:
    """Handle CLI execution for `hermes openrouter`."""
    cmd = getattr(args, "openrouter_command", None) or "status"
    is_json = getattr(args, "json", False)
    force = getattr(args, "refresh", False) or (cmd == "refresh")
    model = getattr(args, "model", DEFAULT_MODEL)
    scenario = getattr(args, "scenario", "expected")
    
    if cmd == "config":
        if getattr(args, "set_key", None):
            set_api_key(args.set_key)
        if getattr(args, "set_mgmt_key", None):
            set_management_key(args.set_mgmt_key)
        if getattr(args, "set_mode", None):
            set_routing_mode(args.set_mode)
        if getattr(args, "set_omniroute", None):
            set_omniroute_host(args.set_omniroute)
        
        sync_result = None
        if getattr(args, "sync_omniroute", False):
            import subprocess
            try:
                # Sync openrouter-best combo into OmniRoute SQLite via ssh omni
                py_sync_script = (
                    "import sqlite3, json, copy, datetime\n"
                    "con = sqlite3.connect('/root/.omniroute/storage.sqlite')\n"
                    "cur = con.cursor()\n"
                    "catRow = cur.execute(\"SELECT key, value FROM key_value WHERE key LIKE 'openrouter:%'\").fetchone()\n"
                    "if catRow and catRow[1]:\n"
                    "    try:\n"
                    "        catalog = json.loads(catRow[1])\n"
                    "        if not any(m.get('id') == 'deepseek/deepseek-v4.1-flash-1017' for m in catalog):\n"
                    "            v41 = next((m for m in catalog if m.get('id') == 'deepseek/deepseek-v4.1-flash'), None)\n"
                    "            if v41:\n"
                    "                item = copy.deepcopy(v41)\n"
                    "                item['id'] = 'deepseek/deepseek-v4.1-flash-1017'\n"
                    "                item['name'] = 'DeepSeek: DeepSeek V4.1 Flash (1017 snapshot)'\n"
                    "                catalog.append(item)\n"
                    "                cur.execute('UPDATE key_value SET value = ? WHERE key = ?', (json.dumps(catalog), catRow[0]))\n"
                    "    except Exception:\n"
                    "        pass\n"
                    "now = datetime.datetime.now(datetime.timezone.utc).isoformat()\n"
                    "payload = {\n"
                    "    'id': 'openrouter-best-combo',\n"
                    "    'name': 'openrouter-best',\n"
                    "    'models': [\n"
                    "        {'id': 'm1', 'kind': 'model', 'model': 'openrouter/deepseek/deepseek-v4.1-flash', 'providerId': 'openrouter', 'weight': 0},\n"
                    "        {'id': 'm2', 'kind': 'model', 'model': 'openrouter/deepseek/deepseek-v4.1-flash-1017', 'providerId': 'openrouter', 'weight': 0},\n"
                    "        {'id': 'm3', 'kind': 'model', 'model': 'openrouter/deepseek/deepseek-v4-flash', 'providerId': 'openrouter', 'weight': 0}\n"
                    "    ],\n"
                    "    'strategy': 'priority',\n"
                    "    'config': {},\n"
                    "    'isHidden': False,\n"
                    "    'sortOrder': 10,\n"
                    "    'createdAt': now,\n"
                    "    'updatedAt': now,\n"
                    "    'version': 2\n"
                    "}\n"
                    "ex = cur.execute(\"SELECT id FROM combos WHERE name = 'openrouter-best'\").fetchone()\n"
                    "if ex:\n"
                    "    cur.execute('UPDATE combos SET data = ?, updated_at = ? WHERE id = ?', (json.dumps(payload), now, ex[0]))\n"
                    "else:\n"
                    "    cur.execute('INSERT INTO combos (id, name, data, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', (payload['id'], payload['name'], json.dumps(payload), 10, now, now))\n"
                    "con.commit()\n"
                    "print('SYNC_OK')\n"
                )
                proc = subprocess.run(
                    ["ssh", "-o", "ConnectTimeout=3", "omni", "python3"],
                    input=py_sync_script,
                    text=True,
                    capture_output=True,
                    timeout=8
                )
                if proc.returncode == 0 and "SYNC_OK" in proc.stdout:
                    subprocess.run(["ssh", "-o", "ConnectTimeout=3", "omni", "systemctl restart omniroute"], capture_output=True, timeout=10)
                    sync_result = "synced"
                else:
                    sync_result = f"failed: {proc.stderr or proc.stdout}"
            except Exception as e:
                sync_result = f"error: {str(e)}"

        gw = get_gateway_info()
        out = {
            "status": "ok",
            "mode": gw.get("mode"),
            "host": gw.get("host"),
            "gateway": gw,
            "has_key": bool(get_api_key()),
            "has_mgmt_key": bool(get_management_key()),
            "omniroute_sync": sync_result
        }
        if is_json:
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            print(f"OpenRouter Config: mode={out['mode']}, host={out['host']}, key_set={out['has_key']}, mgmt_key_set={out['has_mgmt_key']}, sync={sync_result}")
        return

    if is_json or (cmd == "status" and getattr(args, "json", False)):
        payload = get_status_payload(model=model, scenario=scenario, force=force)
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return
        
    if cmd == "compare":
        res = openrouter_command(f"compare {model}")
    elif cmd == "refresh":
        res = openrouter_command("refresh")
    else:
        res = openrouter_command("status")
    print(res)
