/**
 * OpenRouter Arbiter Desktop Plugin for Hermes Desktop App
 * Native integration: Sidebar Nav, Route /openrouter, Status Bar Chip, ⌘K Palette
 */

import {
	atom,
	cn,
	host,
	Badge,
	Button,
	Codicon,
	Input,
	Tip,
	StatusDot,
	useValue,
	useQuery,
	useQueryClient,
	SIDEBAR_NAV_AREA,
	ROUTES_AREA,
	STATUSBAR_AREAS,
	PALETTE_AREA,
	PANES_AREA,
} from "@hermes/plugin-sdk";
import { useState, useMemo } from "react";
import { jsx, jsxs } from "react/jsx-runtime";

const ID = "openrouter-arbiter";
const CLI_TIMEOUT_MS = 25_000;

const currentScenarioAtom = atom("expected");
const currentModelAtom = atom("deepseek/deepseek-v4.1-flash-1017");

function parseJsonOutput(text) {
	let firstError = null;
	try {
		const value = JSON.parse(text);
		if (value && typeof value === "object") return value;
	} catch (e) {
		firstError = e;
	}

	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start >= 0 && end > start) {
		try {
			const val = JSON.parse(text.slice(start, end + 1));
			if (val && typeof val === "object") return val;
		} catch {}
	}
	throw firstError || new Error("Invalid JSON from CLI");
}

async function fetchOpenRouterStatus(model, scenario, force = false) {
	const routes = (await host.profileRoutes?.()) || [];
	const targetRoute = routes[0] || { profile: "default", targetProfile: "default" };

	const argv = [
		"--profile",
		targetRoute.targetProfile || "default",
		"openrouter",
		"status",
		"--json",
		"--model",
		model,
		"--scenario",
		scenario,
	];
	if (force) argv.push("--refresh");

	const result = await host.requestProfile(targetRoute, "cli.exec", { argv }, CLI_TIMEOUT_MS);
	if (result?.blocked || result?.code !== 0) {
		throw new Error(result?.hint || result?.output || "CLI exec failed");
	}
	return parseJsonOutput(result.output || "{}");
}

function useOpenRouterData() {
	const qc = useQueryClient();
	const model = useValue(currentModelAtom);
	const scenario = useValue(currentScenarioAtom);

	return useQuery({
		queryKey: ["openrouter", "data", model, scenario],
		queryFn: () => fetchOpenRouterStatus(model, scenario, false),
		refetchInterval: 30_000,
		staleTime: 10_000,
	});
}

// ---------------------------------------------------------------------------
// Status Bar Chip
// ---------------------------------------------------------------------------
function OpenRouterStatusBarChip() {
	const { data, isLoading } = useOpenRouterData();
	const auth = data?.auth;

	const remaining = auth?.credits_remaining != null
		? `$${auth.credits_remaining.toFixed(2)}`
		: auth?.limit_usd != null
		? `$${Math.max(0, auth.limit_usd - (auth.usage_usd || 0)).toFixed(2)}`
		: null;
	const label = isLoading ? "OR: …" : remaining ? `OR: ${remaining}` : "OR: Active";

	return jsx(Tip, {
		label: auth
			? `OpenRouter: ${auth.label || "Key"} · Spend: $${auth.usage_usd?.toFixed(2) || 0} / ${auth.credits_remaining != null ? `Credits: $${auth.credits_remaining.toFixed(2)}` : auth.limit_usd != null ? `Limit: $${auth.limit_usd.toFixed(2)}` : "Uncapped"} (Click to open Arbiter)`
			: "OpenRouter Arbiter (Click to open)",
		children: jsxs("button", {
			type: "button",
			className: cn(
				"inline-flex h-full items-center gap-1.5 px-2 text-[0.6875rem] font-medium transition-colors",
				"text-(--ui-text-secondary) hover:text-(--ui-text-primary) hover:bg-(--chrome-action-hover)",
			),
			onClick: () => {
				host.navigate?.("/openrouter");
			},
			children: [
				jsx("span", {
					className: "text-[#6366f1] font-semibold",
					children: "⚡",
				}),
				jsx("span", { children: label }),
			],
		}),
	});
}

// ---------------------------------------------------------------------------
// Main Full-Page Route: /openrouter
// ---------------------------------------------------------------------------
function OpenRouterPage() {
	const qc = useQueryClient();
	const model = useValue(currentModelAtom);
	const scenario = useValue(currentScenarioAtom);
	const { data, isLoading, isError, error, refetch, isFetching } = useOpenRouterData();

	const [customModel, setCustomModel] = useState(model);
	const [copyStatus, setCopyStatus] = useState("Copy Fallback JSON");

	const auth = data?.auth || {};
	const omniroute = data?.omniroute || {};
	const ranked = Array.isArray(data?.ranked) ? data.ranked : [];
	const recommendationData = data?.recommendation || {};
	const fallbackOrder = Array.isArray(recommendationData)
		? recommendationData
		: Array.isArray(recommendationData.order)
		? recommendationData.order
		: [];

	const QUICK_MODELS = [
		{ label: "DeepSeek Flash", id: "deepseek/deepseek-v4.1-flash-1017" },
		{ label: "DeepSeek Chat", id: "deepseek/deepseek-chat" },
		{ label: "Claude 3.5 Sonnet", id: "anthropic/claude-3.5-sonnet" },
		{ label: "Llama 3.3 70B", id: "meta-llama/llama-3.3-70b-instruct" },
		{ label: "Qwen 2.5 72B", id: "qwen/qwen-2.5-72b-instruct" },
	];

	const handleModelSelect = (m) => {
		currentModelAtom.set(m);
		setCustomModel(m);
	};

	const handleCopyRecommendation = () => {
		const payload = JSON.stringify(
			{
				provider: {
					order: fallbackOrder,
					allow_fallbacks: true,
					data_collection: "deny",
				},
			},
			null,
			2,
		);
		navigator.clipboard.writeText(payload);
		setCopyStatus("Copied to Clipboard!");
		setTimeout(() => setCopyStatus("Copy Fallback JSON"), 2500);
	};

	return jsxs("div", {
		className: "flex flex-col h-full overflow-y-auto p-6 space-y-6 max-w-6xl mx-auto",
		children: [
			// --- Header Bar ---
			jsxs("div", {
				className: "flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-(--ui-stroke-secondary)",
				children: [
					jsxs("div", {
						className: "flex items-center gap-3",
						children: [
							jsx("div", {
								className: "w-10 h-10 rounded-xl bg-linear-to-br from-indigo-500/20 to-purple-600/30 border border-indigo-500/30 flex items-center justify-center text-xl shadow-xs",
								children: "⚡",
							}),
							jsxs("div", {
								children: [
									jsx("h1", {
										className: "text-lg font-semibold tracking-tight text-(--ui-text-primary)",
										children: "OpenRouter Arbiter",
									}),
									jsx("p", {
										className: "text-xs text-(--ui-text-tertiary)",
										children: "Real-time model arbitrage, prompt-cache analytics & dynamic provider routing",
									}),
								],
							}),
						],
					}),
					jsxs("div", {
						className: "flex items-center gap-2",
						children: [
							jsx("button", {
								type: "button",
								className: cn(
									"flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-(--ui-stroke-secondary) transition-all",
									"bg-(--chrome-action) hover:bg-(--chrome-action-hover) text-(--ui-text-secondary)",
									isFetching && "opacity-60 cursor-not-allowed",
								),
								onClick: () => refetch(),
								disabled: isFetching,
								children: [
									jsx("span", {
										className: isFetching ? "animate-spin inline-block" : "",
										children: "↻",
									}),
									jsx("span", { children: isFetching ? "Refreshing…" : "Refresh Prices" }),
								],
							}),
						],
					}),
				],
			}),

			// --- Metric Cards Grid ---
			jsxs("div", {
				className: "grid grid-cols-1 md:grid-cols-3 gap-4",
				children: [
					// Card 1: OpenRouter Balance & Key Status
					jsxs("div", {
						className: "p-4 rounded-xl border border-(--ui-stroke-secondary) bg-(--card) flex flex-col justify-between space-y-3",
						children: [
							jsxs("div", {
								className: "flex items-center justify-between",
								children: [
									jsx("span", {
										className: "text-xs font-medium text-(--ui-text-tertiary) uppercase tracking-wider",
										children: "OpenRouter Account",
									}),
									jsxs("div", {
										className: "flex items-center gap-2",
										children: [
											jsx("button", {
												type: "button",
												onClick: async () => {
													const entered = prompt("Enter OpenRouter Management Key (starts with sk-or-v1-...) to view true account credits balance:");
													if (entered && entered.trim().startsWith("sk-or-")) {
														await window.hermes?.invoke("terminal.exec", {
															command: `hermes openrouter config --set-mgmt-key ${entered.trim()} --json`,
														});
														fetchStatus(true);
													}
												},
												className: "text-[0.6875rem] font-medium text-emerald-400 hover:text-emerald-300 transition-colors cursor-pointer",
												children: auth.has_mgmt_key ? "Mgmt Key ✓" : "+ Mgmt Key",
											}),
											jsx("button", {
												type: "button",
												onClick: async () => {
													const entered = prompt("Enter OpenRouter API Key (sk-or-v1-...):");
													if (entered && entered.trim().startsWith("sk-or-")) {
														await window.hermes?.invoke("terminal.exec", {
															command: `hermes openrouter config --set-key ${entered.trim()} --json`,
														});
														fetchStatus(true);
													}
												},
												className: "text-[0.6875rem] font-medium text-indigo-400 hover:text-indigo-300 transition-colors cursor-pointer",
												children: auth.label ? "Change Key" : "Set API Key",
											}),
										],
									}),
								],
							}),
							jsxs("div", {
								className: "flex items-baseline gap-2",
								children: [
									jsx("span", {
										className: "text-2xl font-bold tracking-tight text-(--ui-text-primary)",
										children: auth.credits_remaining != null
											? `$${auth.credits_remaining.toFixed(2)}`
											: auth.limit_usd != null
											? `$${Math.max(0, auth.limit_usd - (auth.usage_usd || 0)).toFixed(2)}`
											: "Unlimited",
									}),
									jsx("span", {
										className: "text-xs text-(--ui-text-tertiary)",
										children: auth.credits_remaining != null
											? "credits balance"
											: auth.limit_usd != null
											? "limit remaining"
											: "uncapped key",
									}),
								],
							}),
							jsxs("div", {
								className: "w-full bg-(--ui-stroke-secondary) h-1.5 rounded-full overflow-hidden flex",
								children: [
									jsx("div", {
										className: (auth.credits_remaining != null || auth.limit_usd == null)
											? "bg-emerald-500 h-full"
											: "bg-indigo-500 h-full",
										style: {
											width: auth.credits_remaining != null && auth.credits_total > 0
												? `${Math.min(100, Math.max(0, (auth.credits_remaining / auth.credits_total) * 100))}%`
												: auth.limit_usd != null && auth.limit_usd > 0
												? `${Math.min(100, Math.max(0, ((auth.usage_usd || 0) / auth.limit_usd) * 100))}%`
												: "100%",
										},
									}),
								],
							}),
							jsxs("div", {
								className: "flex justify-between text-[0.6875rem] text-(--ui-text-tertiary)",
								children: [
									jsx("span", { children: `Spend: $${auth.usage_usd?.toFixed(2) || "0.00"}` }),
									jsx("span", {
										children: auth.credits_remaining != null
											? `Total Credits: $${auth.credits_total?.toFixed(2) || "0.00"}`
											: auth.limit_usd != null
											? `Limit: $${auth.limit_usd.toFixed(2)}`
											: "Limit: None (Uncapped)",
									}),
								],
							}),
						],
					}),

					// Card 2: Routing Mode & Credentials Gateway
					jsxs("div", {
						className: "p-4 rounded-xl border border-(--ui-stroke-secondary) bg-(--card) flex flex-col justify-between space-y-3",
						children: [
							jsxs("div", {
								className: "flex items-center justify-between",
								children: [
									jsx("span", {
										className: "text-xs font-medium text-(--ui-text-tertiary) uppercase tracking-wider",
										children: "Connection & Gateway",
									}),
									jsx(Badge, {
										variant: "outline",
										className: cn(
											"text-[0.625rem]",
											omniroute.is_direct !== false
												? "border-sky-500/40 text-sky-400 bg-sky-500/10"
												: "border-emerald-500/30 text-emerald-400 bg-emerald-500/10",
										),
										children: omniroute.is_direct !== false ? "Direct OpenRouter" : "OmniRoute Gateway",
									}),
								],
							}),
							jsxs("div", {
								className: "flex items-baseline gap-2",
								children: [
									jsx("span", {
										className: "text-base font-semibold text-(--ui-text-primary) font-mono",
										children: omniroute.host || "openrouter.ai/api/v1",
									}),
								],
							}),
							jsx("p", {
								className: "text-xs text-(--ui-text-tertiary)",
								children:
									omniroute.is_direct !== false
										? "Default native dispatch: connects straight to OpenRouter API. No gateway or local proxy needed."
										: "OmniRoute AI Gateway: proxy mode with failover combos matching winning Arbiter provider order.",
							}),
							jsxs("div", {
								className: "flex items-center justify-between text-[0.6875rem] pt-1 border-t border-(--ui-stroke-secondary)/40",
								children: [
									jsxs("span", {
										className: "text-(--ui-text-tertiary) flex items-center gap-1",
										children: [
											jsx("span", {
												className: omniroute.status === "connected" ? "text-emerald-400" : "text-amber-400",
												children: "●",
											}),
											jsx("span", {
												children: omniroute.is_direct !== false ? "Direct / Zero-config" : "Self-hosted Gateway",
											}),
										],
									}),
									jsx("button", {
										type: "button",
										onClick: async () => {
											const nextMode = omniroute.is_direct !== false ? "omniroute" : "direct";
											await window.hermes?.invoke("terminal.exec", {
												command: `hermes openrouter config --set-mode ${nextMode} --sync-omniroute --json`,
											});
											fetchStatus(false);
										},
										className: "text-[0.6875rem] font-medium text-indigo-400 hover:text-indigo-300 underline underline-offset-2 transition-colors",
										children: omniroute.is_direct !== false ? "Switch to OmniRoute" : "Switch to Direct",
									}),
								],
							}),
						],
					}),

					// Card 3: Cache Scenario Controller
					jsxs("div", {
						className: "p-4 rounded-xl border border-(--ui-stroke-secondary) bg-(--card) flex flex-col justify-between space-y-3",
						children: [
							jsxs("div", {
								className: "flex items-center justify-between",
								children: [
									jsx("span", {
										className: "text-xs font-medium text-(--ui-text-tertiary) uppercase tracking-wider",
										children: "Prompt Cache Scenario",
									}),
									jsx(Badge, {
										variant: "outline",
										className: "text-[0.625rem] uppercase",
										children: scenario,
									}),
								],
							}),
							jsxs("div", {
								className: "grid grid-cols-3 gap-1 bg-(--chrome-action) p-1 rounded-lg border border-(--ui-stroke-secondary)",
								children: [
									{ id: "cold", label: "Cold (0%)" },
									{ id: "expected", label: "Norm (60%)" },
									{ id: "warm", label: "Warm (95%)" },
								].map((s) =>
									jsx(
										"button",
										{
											key: s.id,
											type: "button",
											className: cn(
												"py-1 text-[0.6875rem] font-medium rounded-md transition-all text-center",
												scenario === s.id
													? "bg-(--card) text-(--ui-text-primary) shadow-xs font-semibold"
													: "text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)",
											),
											onClick: () => currentScenarioAtom.set(s.id),
											children: s.label,
										},
										s.id,
									),
								),
							}),
							jsx("p", {
								className: "text-[0.6875rem] text-(--ui-text-tertiary)",
								children:
									scenario === "warm"
										? "Prioritizes providers with aggressive input_cache_read discounts."
										: scenario === "cold"
											? "Evaluates raw prompt token price without cache assumptions."
											: "Balances raw pricing with realistic 60% agentic cache hits.",
							}),
						],
					}),
				],
			}),

			// --- Model Selector & Quick Picks ---
			jsxs("div", {
				className: "p-4 rounded-xl border border-(--ui-stroke-secondary) bg-(--card) space-y-3",
				children: [
					jsxs("div", {
						className: "flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3",
						children: [
							jsxs("div", {
								className: "space-y-0.5",
								children: [
									jsx("span", {
										className: "text-xs font-semibold text-(--ui-text-primary)",
										children: "Target Model Slug",
									}),
									jsx("p", {
										className: "text-xs text-(--ui-text-tertiary)",
										children: "Compare competing providers across the entire OpenRouter catalog",
									}),
								],
							}),
							jsxs("div", {
								className: "flex items-center gap-2 w-full sm:w-auto",
								children: [
									jsx("input", {
										type: "text",
										className: cn(
											"px-3 py-1.5 rounded-lg text-xs font-mono border border-(--ui-stroke-secondary) bg-(--chrome-action)",
											"text-(--ui-text-primary) placeholder:text-(--ui-text-tertiary) focus:outline-hidden focus:border-indigo-500 w-full sm:w-80",
										),
										value: customModel,
										onChange: (e) => setCustomModel(e.target.value),
										onKeyDown: (e) => {
											if (e.key === "Enter") currentModelAtom.set(customModel);
										},
										placeholder: "e.g. deepseek/deepseek-v4.1-flash-1017",
									}),
									jsx("button", {
										type: "button",
										className: "px-3 py-1.5 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors",
										onClick: () => currentModelAtom.set(customModel),
										children: "Compare",
									}),
								],
							}),
						],
					}),
					jsxs("div", {
						className: "flex flex-wrap items-center gap-1.5 pt-1",
						children: [
							jsx("span", {
								className: "text-[0.6875rem] text-(--ui-text-tertiary) mr-1",
								children: "Quick presets:",
							}),
							QUICK_MODELS.map((qm) =>
								jsx(
									"button",
									{
										key: qm.id,
										type: "button",
										className: cn(
											"px-2.5 py-1 rounded-md text-[0.6875rem] font-medium border transition-colors",
											model === qm.id
												? "border-indigo-500/50 bg-indigo-500/10 text-indigo-400 font-semibold"
												: "border-(--ui-stroke-secondary) bg-(--chrome-action) text-(--ui-text-tertiary) hover:text-(--ui-text-secondary)",
										),
										onClick: () => handleModelSelect(qm.id),
										children: qm.label,
									},
									qm.id,
								),
							),
						],
					}),
				],
			}),

			// --- Provider Rates & Arbitrage Table ---
			jsxs("div", {
				className: "rounded-xl border border-(--ui-stroke-secondary) bg-(--card) overflow-hidden shadow-xs",
				children: [
					jsxs("div", {
						className: "p-4 border-b border-(--ui-stroke-secondary) flex flex-wrap items-center justify-between gap-3",
						children: [
							jsxs("div", {
								children: [
									jsxs("h2", {
										className: "text-sm font-semibold text-(--ui-text-primary) flex items-center gap-2",
										children: [
											jsx("span", { children: "Ranked Provider Rates" }),
											jsx(Badge, {
												variant: "secondary",
												className: "text-[0.625rem]",
												children: `${ranked.length} endpoints`,
											}),
										],
									}),
									jsx("p", {
										className: "text-xs text-(--ui-text-tertiary)",
										children: `Simulated cost based on 50,000 prompt tokens + 1,000 completion tokens (${scenario} scenario)`,
									}),
								],
							}),
							jsx("button", {
								type: "button",
								className: "px-3 py-1.5 rounded-lg text-xs font-medium border border-(--ui-stroke-secondary) bg-(--chrome-action) hover:bg-(--chrome-action-hover) text-(--ui-text-secondary) transition-colors flex items-center gap-1.5",
								onClick: handleCopyRecommendation,
								children: [
									jsx("span", { children: "📋" }),
									jsx("span", { children: copyStatus }),
								],
							}),
						],
					}),

					// Table
					isLoading
						? jsx("div", {
								className: "p-12 text-center text-xs text-(--ui-text-tertiary)",
								children: "Scraping OpenRouter provider rates & computing financial arbitrage…",
							})
						: isError
							? jsx("div", {
									className: "p-12 text-center text-xs text-rose-400",
									children: `Failed to load rates: ${error?.message || "Unknown error"}`,
								})
							: jsx("div", {
									className: "overflow-x-auto",
									children: jsxs("table", {
										className: "w-full text-left text-xs border-collapse",
										children: [
											jsx("thead", {
												className: "bg-(--chrome-action) text-(--ui-text-tertiary) border-b border-(--ui-stroke-secondary)",
												children: jsxs("tr", {
													children: [
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Provider" }),
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Prompt / 1M" }),
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Cache Read / 1M" }),
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Completion / 1M" }),
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Est. Cost (50k)" }),
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Spread" }),
														jsx("th", { className: "py-2.5 px-4 font-medium", children: "Routing Order" }),
													],
												}),
											}),
											jsx("tbody", {
												className: "divide-y divide-(--ui-stroke-secondary)",
												children: ranked.map((row, idx) => {
													const isWinner = idx === 0;
													return jsxs(
														"tr",
														{
															className: cn(
																"transition-colors",
																isWinner
																	? "bg-indigo-500/5 hover:bg-indigo-500/10"
																	: "hover:bg-(--chrome-action)",
															),
															children: [
																jsxs("td", {
																	className: "py-3 px-4 font-medium text-(--ui-text-primary) flex items-center gap-2",
																	children: [
																		jsx("span", { children: row.provider_name }),
																		isWinner
																			? jsx(Badge, {
																					className: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30 text-[0.625rem]",
																					children: "★ Lowest",
																				})
																			: null,
																		row.quantization && row.quantization !== "standard"
																			? jsx(Badge, {
																					variant: "outline",
																					className: "text-[0.5625rem] text-(--ui-text-tertiary)",
																					children: row.quantization.toUpperCase(),
																				})
																			: null,
																	],
																}),
																jsx("td", {
																	className: "py-3 px-4 font-mono text-(--ui-text-secondary)",
																	children: row.prompt_rate || "–",
																}),
																jsxs("td", {
																	className: "py-3 px-4 font-mono",
																	children: [
																		row.has_cache_discount ? (
																			jsxs("span", {
																				className: "text-emerald-400 font-medium",
																				children: [row.cache_read_rate, " ⚡"],
																			})
																		) : (
																			jsx("span", {
																				className: "text-(--ui-text-tertiary)",
																				children: "No discount",
																			})
																		),
																	],
																}),
																jsx("td", {
																	className: "py-3 px-4 font-mono text-(--ui-text-secondary)",
																	children: row.completion_rate || "–",
																}),
																jsx("td", {
																	className: "py-3 px-4 font-mono font-semibold text-(--ui-text-primary)",
																	children: row.cost_usd || "–",
																}),
																jsx("td", {
																	className: "py-3 px-4",
																	children:
																		row.diff_pct === 0 ? (
																			jsx("span", {
																				className: "text-emerald-400 font-medium",
																				children: "0% (best)",
																			})
																		) : (
																			jsx("span", {
																				className: "text-amber-400 font-medium",
																				children: `+${row.diff_pct}%`,
																			})
																		),
																}),
																jsx("td", {
																	className: "py-3 px-4",
																	children:
																		idx < fallbackOrder.length ? (
																			jsx(Badge, {
																				variant: "outline",
																				className: cn(
																					"text-[0.625rem]",
																					idx === 0
																						? "border-emerald-500/40 text-emerald-400"
																						: "border-(--ui-stroke-secondary) text-(--ui-text-tertiary)",
																				),
																				children: `#${idx + 1} Fallback`,
																			})
																		) : (
																			jsx("span", {
																				className: "text-(--ui-text-tertiary)",
																				children: "–",
																			})
																		),
																}),
															],
														},
														row.provider_name,
													);
												}),
											}),
										],
									}),
								}),
				],
			}),

			// --- Quick Integration Callout ---
			jsxs("div", {
				className: "p-4 rounded-xl border border-(--ui-stroke-secondary) bg-(--card) space-y-2",
				children: [
					jsx("h3", {
						className: "text-xs font-semibold text-(--ui-text-primary)",
						children: "Active Provider Fallback Chain (OmniRoute / OpenRouter API)",
					}),
					jsxs("div", {
						className: "flex flex-wrap items-center gap-2",
						children: [
							fallbackOrder.map((name, i) =>
								jsxs(
									"span",
									{
										className: "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-mono bg-(--chrome-action) border border-(--ui-stroke-secondary) text-(--ui-text-secondary)",
										children: [
											jsx("span", {
												className: "text-indigo-400 font-bold text-[0.625rem]",
												children: `${i + 1}.`,
											}),
											jsx("span", { children: name }),
										],
									},
									name,
								),
							),
						],
					}),
				],
			}),
		],
	});
}

// ---------------------------------------------------------------------------
// Exported Plugin Descriptor
// ---------------------------------------------------------------------------
export default {
	id: ID,
	name: "OpenRouter Arbiter",
	defaultEnabled: true,
	register(ctx) {
		// 1. Status bar chip (bottom-right)
		ctx.register({
			id: "statusbar",
			area: STATUSBAR_AREAS.right,
			order: 124,
			render: () => jsx(OpenRouterStatusBarChip, {}),
		});

		// 2. Full-page dedicated route (/openrouter)
		ctx.register({
			id: "page",
			area: ROUTES_AREA,
			data: { path: "/openrouter" },
			render: () => jsx(OpenRouterPage, {}),
		});

		// 3. Sidebar Navigation Button
		ctx.register({
			id: "nav",
			area: SIDEBAR_NAV_AREA,
			order: 78,
			data: { codicon: "dashboard", label: "OpenRouter", path: "/openrouter" },
		});

		// 4. Command Palette (⌘K)
		ctx.register({
			id: "open",
			area: PALETTE_AREA,
			data: {
				id: "openrouter.open",
				label: "Open OpenRouter Arbiter",
				keywords: ["openrouter", "pricing", "arbitrage", "cache", "rates", "models"],
				run: () => host.navigate?.("/openrouter"),
			},
		});

		// 5. Dockable Side Pane
		ctx.register({
			id: "pane",
			area: PANES_AREA,
			title: "OpenRouter",
			data: { placement: "right", width: "420px" },
			render: () => jsx(OpenRouterPage, {}),
		});
	},
};
