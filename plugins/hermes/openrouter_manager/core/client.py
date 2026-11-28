"""OpenRouter HTTP client with local filesystem caching and error shaping."""

from __future__ import annotations

import json
import os
import time
import urllib.request
import urllib.error
from pathlib import Path
from typing import Any, Dict, List, Optional

CACHE_DIR = Path.home() / ".hermes" / "cache" / "openrouter"
ENV_PATH = Path.home() / ".hermes" / ".env"

MODELS_TTL_S = 6 * 3600    # 6 hours
ENDPOINTS_TTL_S = 15 * 60  # 15 minutes
AUTH_KEY_TTL_S = 60        # 1 minute


def get_api_key() -> Optional[str]:
    """Retrieve OPENROUTER_API_KEY from environment or ~/.hermes/.env."""
    key = os.environ.get("OPENROUTER_API_KEY")
    if key and key.strip():
        return key.strip()
    if ENV_PATH.exists():
        try:
            with open(ENV_PATH, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("OPENROUTER_API_KEY="):
                        val = line.split("=", 1)[1].strip().strip('"').strip("'")
                        if val:
                            return val
        except Exception:
            pass
    return None


def _read_cache(file_name: str, ttl_s: int) -> Optional[Any]:
    cache_file = CACHE_DIR / file_name
    if not cache_file.exists():
        return None
    try:
        mtime = cache_file.stat().st_mtime
        if time.time() - mtime > ttl_s:
            return None
        with open(cache_file, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _write_cache(file_name: str, data: Any) -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_file = CACHE_DIR / file_name
    temp_file = cache_file.with_suffix(f".tmp.{os.getpid()}")
    try:
        with open(temp_file, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        temp_file.replace(cache_file)
    except Exception:
        if temp_file.exists():
            temp_file.unlink(missing_ok=True)


def fetch_auth_key(force: bool = False) -> Dict[str, Any]:
    """Fetch key limits, spending, and workspace metadata from /auth/key."""
    key = get_api_key()
    if not key:
        return {"error": "OPENROUTER_API_KEY is not configured", "valid": False}
    
    cache_key = f"auth_key_{key[:12]}.json"
    if not force:
        cached = _read_cache(cache_key, AUTH_KEY_TTL_S)
        if cached:
            return cached

    url = "https://openrouter.ai/api/v1/auth/key"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {key}",
            "User-Agent": "Hermes-Agent-OpenRouter/1.0",
        }
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8")).get("data", {})
            result = {
                "valid": True,
                "label": data.get("label", "Key"),
                "limit_usd": data.get("limit"),
                "usage_usd": data.get("usage", 0.0),
                "remaining_usd": (data.get("effective_budget") or {}).get("remaining_usd"),
                "is_management_key": data.get("is_management_key", False),
                "workspace_id": data.get("workspace_id"),
                "usage_daily": data.get("usage_daily", 0.0),
                "usage_weekly": data.get("usage_weekly", 0.0),
                "usage_monthly": data.get("usage_monthly", 0.0),
                "fetched_at": time.time(),
            }
            _write_cache(cache_key, result)
            return result
    except urllib.error.HTTPError as e:
        body = ""
        try:
            body = e.read().decode("utf-8")
        except Exception:
            pass
        return {
            "valid": False,
            "status_code": e.code,
            "error": f"HTTP {e.code}: {body or e.reason}",
            "fetched_at": time.time()
        }
    except Exception as e:
        return {"valid": False, "error": str(e), "fetched_at": time.time()}


def fetch_model_endpoints(model_slug: str, force: bool = False) -> List[Dict[str, Any]]:
    """Fetch per-provider endpoint pricing for a model (no API key required)."""
    # Sanitize slug for cache filename
    safe_slug = model_slug.replace("/", "_").replace(":", "_")
    cache_file = f"endpoints_{safe_slug}.json"
    
    if not force:
        cached = _read_cache(cache_file, ENDPOINTS_TTL_S)
        if cached is not None:
            return cached

    url = f"https://openrouter.ai/api/v1/models/{model_slug}/endpoints"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Hermes-Agent-OpenRouter/1.0"}
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            endpoints = data.get("data", {}).get("endpoints", [])
            _write_cache(cache_file, endpoints)
            return endpoints
    except Exception as e:
        # If cache exists (even expired), return as stale fallback
        stale_file = CACHE_DIR / cache_file
        if stale_file.exists():
            try:
                with open(stale_file, "r", encoding="utf-8") as f:
                    return json.load(f)
            except Exception:
                pass
        return []
