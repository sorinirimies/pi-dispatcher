/**
 * pi-junior: Routes bulk file reading and pattern-based code generation to a cheaper worker model of your choice.
 *
 * Pure logic lives in core/, command/ and tools/ (tested directly). This file only wires it to pi:
 * the two tools (bulk_read, code_write), the hook that redirects big reads to them, the /junior command and
 * the status line. Settings persist in <agent dir>/junior.json and can be overridden per project in
 * .pi/junior.json. Enforcement lives in a tool_call hook, so it adds no prompt tokens.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ALL_PROFILES, completions, HELP, matchModel, parseCommand, resolveProfile } from "./command/parse.ts";
import { type Config, configPath, DEFAULT_CONFIG, READER, WRITER, readLayers, saveConfig, sanitizeConfig } from "./core/config.ts";
import { type Budget, checkToolCall } from "./core/guard.ts";
import { resolvePath } from "./core/paths.ts";
import { appendSaving, emptyStats, formatUsd, readSavings, savingsLogPath, savingsReport, summarize } from "./core/savings.ts";
import { compactNum } from "./core/text.ts";
import { resolveModel, runWorker, type WorkerResult } from "./core/worker.ts";
import { bulkRead, codeWrite, type Env } from "./tools/delegate.ts";

type Ui = { ui: { setStatus(key: string, text: string): void } };

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** The status line while a worker runs: a spinner, what it does, which model, how long. */
export const busyText = (what: string, model: string, ms: number, frame: number, more: number): string =>
	`junior ${FRAMES[frame % FRAMES.length]} ${what}${more > 0 ? ` (+${more} more)` : ""} · ${model || "worker"} · ${Math.round(ms / 1000)}s`;

const clone = (c: Config): Config => sanitizeConfig(JSON.parse(JSON.stringify(c)), DEFAULT_CONFIG);

export const statusText = (c: Config, saved: number): string => {
	const m = c.profiles[READER]?.model;
	const w = c.profiles[WRITER]?.model;
	return `junior: ${m ? m : "no worker"}${w && w !== m ? ` · writer ${w}` : ""}${saved > 0 ? ` · ~${compactNum(saved)} saved` : ""}`;
};

/** The result of `/junior test`: reachable or not, how fast, and a nudge when it is too slow to be worth delegating to. */
export function testSummary(name: string, r: WorkerResult, ms: number): { text: string; level: "info" | "warning" } {
	if (!r.ok) return { text: `junior: ${name}: ${r.error}`, level: "warning" };
	const slow = ms > SLOW_MS;
	const cost = r.usd > 0 ? ` · ${formatUsd(r.usd)}` : "";
	return {
		text: `junior: ${name} (${r.model}) answered in ${(ms / 1000).toFixed(1)}s · ${r.inputTokens} in / ${r.outputTokens} out${cost}${slow ? ". That is slow for a worker: choose a faster model, or set its reasoning to \"off\"." : ""}`,
		level: slow ? "warning" : "info",
	};
}
const SLOW_MS = 15_000;

/** Said after a setting was saved but the project file decides otherwise here. */
const OVERRIDDEN = " (saved for your other projects; here .pi/junior.json overrides it)";

export default function (pi: ExtensionAPI) {
	let user: Config = clone(DEFAULT_CONFIG);
	let config: Config = clone(DEFAULT_CONFIG);
	let projectRaw: unknown;
	let cwd = process.cwd();
	const stats = emptyStats();
	const allowed = new Set<string>();
	const budget: Budget = { lines: 0, files: [] };
	let modelIds: string[] = [];

	const showStatus = (ctx: Ui) => {
		if (busy.size === 0) ctx.ui.setStatus("junior", config.enabled && config.showStatus ? statusText(config, stats.tokens) : "");
	};

	/** Jobs in flight. While any runs the status line animates; one job started later shows as "+N more". */
	const busy = new Map<number, { what: string; model: string; since: number }>();
	let jobId = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let frame = 0;
	const paintBusy = (ctx: Ui) => {
		const jobs = [...busy.values()];
		const first = jobs[0];
		if (!first || !config.showStatus) return;
		ctx.ui.setStatus("junior", busyText(first.what, first.model, Date.now() - first.since, frame++, jobs.length - 1));
	};
	const working = (ctx: Ui, onUpdate?: (u: any) => void) => (what: string, model: string) => {
		const id = ++jobId;
		busy.set(id, { what, model, since: Date.now() });
		onUpdate?.({ content: [{ type: "text", text: `junior: ${what} with ${model || "the worker"}…` }], details: {} });
		paintBusy(ctx);
		timer ??= setInterval(() => paintBusy(ctx), 150);
		timer.unref?.();
		return () => {
			busy.delete(id);
			if (busy.size === 0 && timer) {
				clearInterval(timer);
				timer = undefined;
			}
			showStatus(ctx);
		};
	};

	const cache = new Map<string, string>();
	const envOf = (ctx: any, signal?: AbortSignal, onUpdate?: (u: any) => void): Env => ({
		cache,
		fellBack: (from, to) => ctx.hasUI && ctx.ui.notify(`junior: ${from} failed, ${to} answered instead`, "warning"),
		working: working(ctx, onUpdate),
		cwd: ctx.cwd ?? cwd,
		config,
		registry: ctx.modelRegistry,
		signal,
		record: (s) => {
			stats.calls++;
			stats.tokens += s.tokens;
			stats.usd += s.workerUsd ?? 0;
			if (config.logSavings) void appendSaving({ ts: new Date().toISOString(), session: ctx.sessionManager?.getSessionId?.() ?? "", ...s });
			showStatus(ctx);
		},
		failed: () => {
			stats.failed++;
		},
	});

	pi.on("agent_start", async () => {
		budget.lines = 0;
		budget.files = [];
	});

	pi.on("session_start", async (_event, ctx) => {
		cwd = ctx.cwd ?? cwd;
		const layers = await readLayers(cwd);
		user = layers.user;
		config = layers.effective;
		projectRaw = layers.projectRaw;
		allowed.clear();
		cache.clear();
		modelIds = ((ctx.modelRegistry?.getAvailable?.() ?? []) as { provider: string; id: string }[]).map((m) => `${m.provider}/${m.id}`);
		for (const p of layers.problems) ctx.ui.notify(`junior: ${p}; using the defaults for it`, "warning");
		if (config.enabled && !config.profiles[READER]?.model) ctx.ui.notify("junior: no worker model chosen yet. See /junior models, then /junior model bulk-reader <provider/id>", "info");
		showStatus(ctx);
	});

	/**
	 * pi BLOCKS the tool when a `tool_call` handler throws, so a bug here must never stop legitimate work:
	 * any unexpected error means "allow". Without a usable worker there is nothing to redirect to: allow.
	 */
	pi.on("tool_call", async (event, ctx: any) => {
		try {
			if (!config.enabled) return undefined;
			if (!pi.getActiveTools().includes("bulk_read")) return undefined;
			if ("error" in resolveModel(ctx.modelRegistry, config.profiles[READER]!)) return undefined;
			const reason = await checkToolCall(event.toolName, event.input as Record<string, unknown>, ctx.cwd ?? cwd, config, allowed, undefined, budget);
			if (!reason) return undefined;
			stats.redirects++;
			const shown = /^"([^"]+)"/.exec(reason)?.[1] ?? (/"([^"]+)" \(\d+ lines\) would pass/.exec(reason)?.[1] ?? "a file");
			if (ctx.hasUI && config.showStatus) {
				ctx.ui.notify(`junior: ${shown} is too big to read whole here, so the agent was sent to bulk_read (${config.profiles[READER]?.model})`, "info");
				showStatus(ctx);
			}
			return { block: true as const, reason };
		} catch {
			return undefined;
		}
	});

	pi.registerTool({
		name: "bulk_read",
		label: "Bulk read",
		description:
			"Have a cheaper worker model read one or more files and answer one question about them; only the answer comes back, the files never enter your context. Use for understanding large files or several files. Not for debugging or design questions. Before editing, read the range it cites with read offset/limit.",
		parameters: Type.Object({
			files: Type.Array(Type.String(), { description: "Paths, globs (src/**/*.ts), or directories; path:10-200 reads only those lines", minItems: 1 }),
			question: Type.Optional(Type.String({ description: "One precise question about the files" })),
			questions: Type.Optional(Type.Array(Type.String(), { description: "Several questions answered in ONE call (files are sent once); use instead of calling again" })),
			grep: Type.Optional(Type.String({ description: "Regex: send only matching lines plus context (cheaper)" })),
			context: Type.Optional(Type.Number({ description: "Lines of context around grep matches (default 5)" })),
			profile: Type.Optional(Type.String({ description: "Worker profile (default bulk-reader)" })),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			const text = await bulkRead(envOf(ctx, signal, onUpdate), params);
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	pi.registerTool({
		name: "code_write",
		label: "Code write",
		description:
			"Have a cheaper worker model write a file that follows existing patterns (tests, config, type stubs, boilerplate); the code goes straight to disk and does not enter your context. A reference file showing the conventions is required. Not for logic that needs design or debugging.",
		parameters: Type.Object({
			spec: Type.String({ description: "What the file must contain" }),
			reference: Type.Array(Type.String(), { description: "Existing files whose conventions to match", minItems: 1 }),
			outPath: Type.String({ description: "Where to write, inside the project" }),
			overwrite: Type.Optional(Type.Boolean({ description: "Replace the file if it exists" })),
			profile: Type.Optional(Type.String({ description: "Worker profile (default code-writer)" })),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			const text = await codeWrite(envOf(ctx, signal, onUpdate), params);
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	pi.registerCommand("junior", {
		description: "pi-junior: status, help, models [filter], model [reader|writer] <model>, test, on, off, min, allow",
		getArgumentCompletions: (prefix: string) => {
			return completions(prefix, { profiles: Object.keys(config.profiles), models: modelIds });
		},
		handler: async (args, ctx: any) => {
			const cmd = parseCommand(args);
			/** Lay the project file over the changed user settings again: it still wins where it says something. */
			const relayer = () => {
				config = sanitizeConfig(projectRaw, user, true);
			};
			// The setting applies to this session either way; a failed save only means it is not remembered.
			const persist = async () => {
				try {
					await saveConfig(user);
				} catch (error) {
					ctx.ui.notify(`junior: could not save the setting (${(error as Error)?.message ?? String(error)}); it applies to this session only`, "warning");
				}
				showStatus(ctx);
			};
			switch (cmd.kind) {
				case "status": {
					const log = await readSavings();
					const all = log.reduce((n, s) => n + s.tokens, 0);
					const usd = log.reduce((n, s) => n + (s.workerUsd ?? 0), 0);
					const profiles = Object.entries(config.profiles).map(([n, p]) => `  ${n} (${p.kind}): ${p.model || "no model"} · temp ${p.temperature} · reasoning ${p.reasoning} · ${p.timeoutMs / 1000}s${p.fallback ? ` · fallback ${p.fallback}` : ""}`);
					const workerOf = (n: string) => config.profiles[n]?.model || "none (not delegating)";
					ctx.ui.notify([`junior ${config.enabled ? "on" : "off"} · min ${config.minLines} lines${config.writeCheck ? ` · check: ${config.writeCheck}` : ""}${projectRaw === undefined ? "" : " · project file active"}`, `reader (bulk-reader): ${workerOf(READER)}`, `writer (code-writer): ${workerOf(WRITER)}`, "profiles:", ...profiles, `session: ${summarize(stats)}`, `all time: ${log.length} delegations · ~${compactNum(all)} tokens${usd > 0 ? ` · workers cost ${formatUsd(usd)}` : ""}`, "/junior help lists every command"].join("\n"), "info");
					return;
				}
				case "on":
				case "off": {
					user.enabled = cmd.kind === "on";
					relayer();
					await persist();
					const won = config.enabled === user.enabled;
					ctx.ui.notify(`junior ${config.enabled ? "on" : "off"}${won ? "" : OVERRIDDEN}`, won ? "info" : "warning");
					return;
				}
				case "min": {
					user.minLines = cmd.lines;
					relayer();
					await persist();
					const won = config.minLines === cmd.lines;
					ctx.ui.notify(`junior: reads over ${config.minLines} lines go to the worker${won ? "" : OVERRIDDEN}`, won ? "info" : "warning");
					return;
				}
				case "help":
					ctx.ui.notify(HELP, "info");
					return;
				case "models": {
					const avail = ctx.modelRegistry.getAvailable() as { provider: string; id: string; cost?: { input?: number; output?: number } }[];
					const all = avail.map((m) => `${m.provider}/${m.id}`);
					modelIds = all;
					const price = new Map(avail.map((m) => [`${m.provider}/${m.id}`, m.cost && typeof m.cost.input === "number" ? (m.cost.input === 0 ? " · free" : ` · $${m.cost.input}/M in`) : ""]));
					const f = cmd.filter?.toLowerCase();
					const ids = f ? all.filter((id) => id.toLowerCase().includes(f)) : all;
					const used = (id: string) => Object.entries(config.profiles).filter(([, p]) => p.model === id).map(([n]) => n);
					const line = (id: string) => `${id}${price.get(id) ?? ""}${used(id).length ? `   ← ${used(id).join(", ")}` : ""}`;
					const now = `Current: reader ${config.profiles[READER]?.model || "none"} · writer ${config.profiles[WRITER]?.model || "none"}`;
					ctx.ui.notify(ids.length ? `${now}\nModels you can choose (prefer a cheap, fast one)${f ? ` matching "${cmd.filter}"` : ""}:\n${ids.slice(0, 60).map(line).join("\n")}${ids.length > 60 ? `\n… and ${ids.length - 60} more (narrow with /junior models <filter>)` : ""}` : all.length ? `${now}\nNo model matches "${cmd.filter}".` : "No models with credentials configured.", "info");
					return;
				}
				case "model": {
					const names = Object.keys(config.profiles);
					const targets = cmd.profile === ALL_PROFILES ? names : [resolveProfile(cmd.profile, names) ?? ""];
					if (!targets[0]) {
						ctx.ui.notify(`junior: no profile "${cmd.profile}". Known: ${names.join(", ")} (aliases: reader, writer)`, "warning");
						return;
					}
					const field = cmd.fallback ? "fallback" : "model";
					let model = cmd.model;
					if (model) {
						const matched = matchModel(model, modelIds);
						if (!matched.ok) {
							ctx.ui.notify(`junior: ${matched.error}`, "warning");
							return;
						}
						model = matched.model;
					}
					const lines: string[] = [];
					let level: "info" | "warning" = "info";
					for (const name of targets) {
						const p = user.profiles[name];
						if (!p) {
							lines.push(`${name} is defined by this project; change its model in .pi/junior.json`);
							level = "warning";
							continue;
						}
						p[field] = model;
					}
					relayer();
					await persist();
					for (const name of targets) {
						if (!user.profiles[name]) continue;
						const e = config.profiles[name]!;
						const overridden = e[field] !== model;
						const unusable = !overridden && e[field] ? (resolveModel(ctx.modelRegistry, { ...e, model: e[field] }) as { error?: string }).error : undefined;
						const what = cmd.fallback ? (e.fallback ? `${name} falls back to ${e.fallback}` : `${name} has no fallback`) : e.model ? `${name} uses ${e.model}` : `${name} has no worker; delegation for it is off`;
						lines.push(`${what}${overridden ? OVERRIDDEN : unusable ? ` (warning: ${unusable})` : ""}`);
						if (overridden || unusable) level = "warning";
					}
					ctx.ui.notify(`junior: ${lines.join("\n")}`, level);
					return;
				}
				case "set": {
					const names = Object.keys(config.profiles);
					const targets = cmd.profile === ALL_PROFILES ? names : [resolveProfile(cmd.profile, names) ?? ""];
					if (!targets[0]) {
						ctx.ui.notify(`junior: no profile "${cmd.profile}". Known: ${names.join(", ")} (aliases: reader, writer)`, "warning");
						return;
					}
					const lines: string[] = [];
					for (const name of targets) {
						const p = user.profiles[name];
						if (p) (p as any)[cmd.field] = cmd.value;
						else lines.push(`${name} is defined by this project; change it in .pi/junior.json`);
					}
					relayer();
					await persist();
					const shown = cmd.field === "timeoutMs" ? `${(cmd.value as number) / 1000}s timeout` : `${cmd.field} ${cmd.value}`;
					let level: "info" | "warning" = lines.length ? "warning" : "info";
					for (const name of targets) {
						if (!user.profiles[name]) continue;
						const now = (config.profiles[name] as any)[cmd.field];
						if (now !== cmd.value) {
							lines.push(`${name}:${OVERRIDDEN}`);
							level = "warning";
						} else lines.push(`${name}: ${shown}`);
					}
					ctx.ui.notify(`junior: ${lines.join("\n")}`, level);
					return;
				}
				case "reset": {
					const names = Object.keys(config.profiles);
					const targets = cmd.profile === undefined ? names : [resolveProfile(cmd.profile, names) ?? ""];
					if (!targets[0]) {
						ctx.ui.notify(`junior: no profile "${cmd.profile}". Known: ${names.join(", ")} (aliases: reader, writer)`, "warning");
						return;
					}
					for (const name of targets) delete user.profiles[name];
					if (cmd.profile === undefined) {
						// everything: settings too
						for (const k of ["enabled", "showStatus", "minLines", "writeCheck", "minBytes", "turnBudgetLines", "maxInputChars", "maxFiles", "logSavings", "refuse", "deny"] as const) (user as any)[k] = (DEFAULT_CONFIG as any)[k];
					}
					relayer();
					await persist();
					const note = targets.some((n) => !DEFAULT_CONFIG.profiles[n]) ? " (custom profiles you added are removed)" : "";
					ctx.ui.notify(`junior: reset ${cmd.profile === undefined ? "all settings and profiles" : targets.join(", ")} to the built-in values${note}. Choose workers again with /junior model.`, "info");
					return;
				}
				case "quiet": {
					user.showStatus = cmd.on === undefined ? !user.showStatus : !cmd.on;
					relayer();
					await persist();
					showStatus(ctx);
					ctx.ui.notify(config.showStatus ? "junior: footer, spinner and notices on" : "junior: quiet. Footer, spinner and redirect notices are hidden (/junior quiet off brings them back)", "info");
					return;
				}
				case "check": {
					user.writeCheck = cmd.command;
					relayer();
					await persist();
					ctx.ui.notify(cmd.command ? `junior: code_write now runs \`${config.writeCheck}\` on each file and retries once with the errors` : "junior: code_write runs no check", "info");
					return;
				}
				case "savings": {
					const log = await readSavings(savingsLogPath(process.env.PI_CODING_AGENT_DIR));
					ctx.ui.notify(savingsReport(log), "info");
					return;
				}
				case "profile": {
					if (cmd.action === "remove") {
						if (!user.profiles[cmd.name] && !config.profiles[cmd.name]) {
							ctx.ui.notify(`junior: no profile "${cmd.name}". Known: ${Object.keys(config.profiles).join(", ")}`, "warning");
							return;
						}
						if (DEFAULT_CONFIG.profiles[cmd.name]) {
							ctx.ui.notify(`junior: ${cmd.name} is built in and cannot be removed; /junior reset ${cmd.name} restores it`, "warning");
							return;
						}
						delete user.profiles[cmd.name];
						relayer();
						await persist();
						ctx.ui.notify(`junior: profile ${cmd.name} removed`, "info");
						return;
					}
					if (config.profiles[cmd.name]) {
						ctx.ui.notify(`junior: profile ${cmd.name} exists already`, "warning");
						return;
					}
					const kind = cmd.profileKind ?? (/read|doc|review|sum/i.test(cmd.name) ? "read" : "write");
					const from = config.profiles[kind === "read" ? READER : WRITER]!;
					user.profiles[cmd.name] = { ...from };
					relayer();
					await persist();
					ctx.ui.notify(`junior: profile ${cmd.name} (${kind}) added, copied from ${kind === "read" ? READER : WRITER}. Edit its instructions in ${configPath()}; use it with profile: "${cmd.name}" in bulk_read or code_write.`, "info");
					return;
				}
				case "test": {
					if (cmd.profile?.toLowerCase() === "all") {
						const entries = Object.entries(config.profiles).filter(([, p]) => p.model);
						if (!entries.length) {
							ctx.ui.notify("junior: no worker model chosen. See /junior models", "warning");
							return;
						}
						const rows = await Promise.all(
							entries.map(async ([name, p]) => {
								const t0 = Date.now();
								const r = await runWorker(ctx.modelRegistry, p, "Reply with the single word: ok");
								return testSummary(name, r, Date.now() - t0);
							}),
						);
						ctx.ui.notify(rows.map((r) => r.text).join("\n"), rows.some((r) => r.level === "warning") ? "warning" : "info");
						return;
					}
					const name = cmd.profile === undefined ? READER : (resolveProfile(cmd.profile, Object.keys(config.profiles)) ?? cmd.profile);
					const p = config.profiles[name];
					if (!p) {
						ctx.ui.notify(`junior: no profile "${name}". Known: ${Object.keys(config.profiles).join(", ")}`, "warning");
						return;
					}
					const started = Date.now();
					const r = await runWorker(ctx.modelRegistry, p, "Reply with the single word: ok");
					const out = testSummary(name, r, Date.now() - started);
					ctx.ui.notify(out.text, out.level);
					return;
				}
				case "allow":
					allowed.add(resolvePath(cmd.path, ctx.cwd ?? cwd));
					ctx.ui.notify(`junior: full read of ${cmd.path} allowed this session`, "info");
					return;
				case "invalid":
					ctx.ui.notify(cmd.message, "warning");
					return;
			}
		},
	});
}
