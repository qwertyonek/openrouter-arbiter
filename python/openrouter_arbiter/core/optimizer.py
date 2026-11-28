"""Cache-aware cost optimization and provider ranking."""

from __future__ import annotations

from typing import Any, Dict, List, Optional
from .pricing import calculate_endpoint_cost, format_usd, format_per_m, parse_price

CACHE_SCENARIOS = {
    "cold": 0.0,       # 0% cache hit
    "expected": 0.60,   # 60% cache hit (typical agentic conversation)
    "warm": 0.95,       # 95% cache hit (long system prompt / repetitive tasks)
}


def evaluate_endpoint(
    endpoint: Dict[str, Any],
    prompt_tokens: int = 50_000,
    completion_tokens: int = 1_000,
    cache_scenario: str = "expected"
) -> Dict[str, Any]:
    """Score an endpoint for a given token profile and cache scenario."""
    provider_name = endpoint.get("provider_name") or "Unknown"
    pricing = endpoint.get("pricing") or {}
    
    hit_ratio = CACHE_SCENARIOS.get(cache_scenario, 0.60)
    cache_read = int(prompt_tokens * hit_ratio)
    cache_write = int(prompt_tokens * 0.1) if hit_ratio < 0.9 else 0  # 10% new writes
    
    cost_pico = calculate_endpoint_cost(
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        cache_read_tokens=cache_read,
        cache_write_tokens=cache_write,
        pricing=pricing
    )
    
    p_prompt = parse_price(pricing.get("prompt"))
    p_compl = parse_price(pricing.get("completion"))
    p_read = parse_price(pricing.get("input_cache_read"))
    p_write = parse_price(pricing.get("input_cache_write"))
    
    context_length = endpoint.get("context_length") or 0
    quantization = endpoint.get("quantization") or "standard"
    max_completion = endpoint.get("max_completion_tokens") or 0
    
    has_cache_discount = (p_read is not None and p_prompt is not None and p_read < p_prompt)
    
    return {
        "provider_name": provider_name,
        "endpoint_name": endpoint.get("name") or provider_name,
        "context_length": context_length,
        "quantization": quantization,
        "max_completion": max_completion,
        "cost_pico": cost_pico,
        "cost_usd_formatted": format_usd(cost_pico, max_digits=5),
        "prompt_rate": format_per_m(p_prompt),
        "completion_rate": format_per_m(p_compl),
        "cache_read_rate": format_per_m(p_read),
        "cache_write_rate": format_per_m(p_write),
        "has_cache_discount": has_cache_discount,
        "supports_streaming": endpoint.get("supports_streaming", True),
    }


def rank_endpoints(
    endpoints: List[Dict[str, Any]],
    prompt_tokens: int = 50_000,
    completion_tokens: int = 1_000,
    cache_scenario: str = "expected"
) -> List[Dict[str, Any]]:
    """Rank endpoints from cheapest to most expensive for given profile."""
    scored = []
    for ep in endpoints:
        item = evaluate_endpoint(
            ep,
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            cache_scenario=cache_scenario
        )
        if item["cost_pico"] is not None:
            scored.append(item)
            
    # Deduplicate providers (keep cheapest endpoint per provider)
    best_by_provider: Dict[str, Dict[str, Any]] = {}
    for item in scored:
        p_name = item["provider_name"]
        if p_name not in best_by_provider or item["cost_pico"] < best_by_provider[p_name]["cost_pico"]:
            best_by_provider[p_name] = item
            
    ranked = sorted(best_by_provider.values(), key=lambda x: x["cost_pico"])
    return ranked


def recommend_provider_order(ranked: List[Dict[str, Any]], top_n: int = 5) -> Dict[str, Any]:
    """Build OpenRouter provider routing recommendation."""
    if not ranked:
        return {"order": [], "savings_percent": 0.0, "cheapest": None}
    
    order = [item["provider_name"] for item in ranked[:top_n]]
    cheapest = ranked[0]
    
    # Calculate savings vs most expensive or median
    if len(ranked) > 1:
        priciest = ranked[-1]
        if priciest["cost_pico"] > 0:
            diff = priciest["cost_pico"] - cheapest["cost_pico"]
            savings_pct = (diff / priciest["cost_pico"]) * 100
        else:
            savings_pct = 0.0
    else:
        savings_pct = 0.0
        
    return {
        "order": order,
        "cheapest_provider": cheapest["provider_name"],
        "cheapest_cost": cheapest["cost_usd_formatted"],
        "max_savings_percent": round(savings_pct, 1),
    }
