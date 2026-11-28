"""CLI entrypoint for openrouter-arbiter."""

from __future__ import annotations

import argparse
import sys
from .commands import setup_argparse, handle_cli


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="openrouter-arbiter",
        description="Universal OpenRouter price arbitrage, prompt cache analytics, and provider routing engine."
    )
    setup_argparse(parser)
    args = parser.parse_args()
    handle_cli(args)


if __name__ == "__main__":
    main()
