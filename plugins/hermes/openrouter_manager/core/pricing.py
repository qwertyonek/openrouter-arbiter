"""Financial precision logic for OpenRouter token pricing.

OpenRouter prices are published as decimal strings per single token
(e.g. "0.00000015" = $0.15 per million tokens).
Floating-point arithmetic loses cents and fractional precision at scale,
so all monetary calculations are done in integer pico-dollars (1e-12 USD).
"""

from __future__ import annotations
from decimal import Decimal, InvalidOperation
from typing import Optional, Dict, Any

PICO = 1_000_000_000_000  # 1 USD = 1e12 picodollars
MICRO = 1_000_000         # 1 USD = 1e6 microdollars


def parse_price(val: Any) -> Optional[int]:
    """Parse a per-token price string into integer picodollars.
    
    Rules:
    1. None, empty, or non-numeric returns None (unknown price).
    2. Sentinel "-1" (dynamic router like openrouter/auto) returns None.
    3. Negative prices return None.
    4. Exact zero (free) returns 0.
    """
    if val is None or val == "":
        return None
    try:
        s = str(val).strip()
        # Sentinel -1 check
        if s == "-1" or s.startswith("-"):
            return None
        d = Decimal(s)
        if d < 0:
            return None
        pico = int(d * PICO)
        return pico
    except (InvalidOperation, ValueError, TypeError):
        return None


def format_usd(pico: Optional[int], max_digits: int = 4) -> str:
    """Format picodollars into a human-readable USD string."""
    if pico is None:
        return "–"
    usd = Decimal(pico) / Decimal(PICO)
    if usd >= 1:
        return f"${usd:.2f}"
    elif usd == 0:
        return "$0.00"
    else:
        # e.g. $0.0012
        return f"${usd:.{max_digits}f}".rstrip("0").rstrip(".") if f"${usd:.{max_digits}f}".endswith("0") else f"${usd:.{max_digits}f}"


def format_per_m(pico: Optional[int]) -> str:
    """Format per-token picodollars into $ / 1M tokens."""
    if pico is None:
        return "–"
    per_m = (Decimal(pico) * Decimal(1_000_000)) / Decimal(PICO)
    if per_m == 0:
        return "Free"
    if per_m < Decimal("0.01"):
        return f"${per_m:.4f} / 1M"
    return f"${per_m:.3f} / 1M"


def calculate_endpoint_cost(
    prompt_tokens: int,
    completion_tokens: int,
    cache_read_tokens: int,
    cache_write_tokens: int,
    pricing: Dict[str, Any]
) -> Optional[int]:
    """Calculate total cost in picodollars for a given token usage against an endpoint.
    
    Tokens:
    - prompt_tokens: total prompt tokens requested.
    - cache_read_tokens: portion of prompt served from cache (read).
    - uncached_prompt: max(0, prompt_tokens - cache_read_tokens).
    - completion_tokens: output tokens.
    - cache_write_tokens: new tokens written to cache.
    """
    uncached_prompt = max(0, prompt_tokens - cache_read_tokens)
    
    p_prompt = parse_price(pricing.get("prompt"))
    p_compl = parse_price(pricing.get("completion"))
    p_read = parse_price(pricing.get("input_cache_read"))
    p_write = parse_price(pricing.get("input_cache_write"))
    p_req = parse_price(pricing.get("request")) or 0
    
    total = p_req
    
    # Prompt uncached cost
    if uncached_prompt > 0:
        if p_prompt is None:
            return None
        total += uncached_prompt * p_prompt
        
    # Cache read cost (fallback to regular prompt price if no cache_read discount)
    if cache_read_tokens > 0:
        effective_read_price = p_read if p_read is not None else p_prompt
        if effective_read_price is None:
            return None
        total += cache_read_tokens * effective_read_price
        
    # Completion cost
    if completion_tokens > 0:
        if p_compl is None:
            return None
        total += completion_tokens * p_compl
        
    # Cache write cost
    if cache_write_tokens > 0 and p_write is not None:
        total += cache_write_tokens * p_write
        
    return total
