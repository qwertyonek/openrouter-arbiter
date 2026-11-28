# OpenRouter Arbiter & OmniRoute Combo Sync

- OmniRoute (`192.168.1.113:20128`, CT 114) combo `openrouter-best` must target `openrouter/deepseek/deepseek-v4.1-flash` and snapshot `openrouter/deepseek/deepseek-v4.1-flash-1017`.
- Under no circumstances should `deepseek-chat` or `llama-3.3-70b` be hardcoded into `openrouter-best`: `deepseek-chat` fails native function calling under large agentic tool schemas (>60 tools), resulting in hallucinated simulated markdown tool outputs.
- In `openrouter_manager/commands.py`, `--sync-omniroute` runs an SSH python script to update `/root/.omniroute/storage.sqlite` and registers `deepseek/deepseek-v4.1-flash-1017` in the OpenRouter catalog table.
