"""OpenRouter plugin for Hermes — account monitoring, per-endpoint pricing, and routing optimization."""

from __future__ import annotations

from typing import Any
from .openrouter_manager import commands


def register(ctx: Any) -> None:
    """Register the openrouter slash command and CLI interface."""
    ctx.register_command(
        "openrouter",
        handler=commands.openrouter_command,
        description="OpenRouter account monitoring, endpoint prices, and cache optimization",
        args_hint="[status|compare <model>|scenario <cold|expected|warm>|refresh|help]",
    )
    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            name="openrouter",
            help="OpenRouter account monitoring, endpoint prices, and cache optimization",
            setup_fn=commands.setup_argparse,
            handler_fn=commands.handle_cli,
        )
