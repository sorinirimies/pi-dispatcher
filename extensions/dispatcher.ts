/**
 * pi-dispatcher: Routes bulk file reading and pattern-based code generation to a cheaper worker model of your choice.
 *
 * Pure logic lives in core/, command/ and tools/ (tested directly). This file only wires it to pi:
 * the two tools (bulk_read, code_write), the hook that redirects big reads to them, the /dispatcher command and
 * the status line. Settings persist in <agent dir>/dispatcher.json and can be overridden per project in
 * .pi/dispatcher.json. Enforcement lives in a tool_call hook, so it adds no prompt tokens.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { completions, parseCommand } from "./command/parse.ts";
import { type Config, DEFAULT_CONFIG, READER, readLayers, saveConfig, sanitizeConfig } from "./core/config.ts";
import { checkToolCall } from "./core/guard.ts";
import { resolvePath } from "./core/paths.ts";
import { appendSaving, emptyStats, readSavings, summarize } from "./core/savings.ts";
import { compactNum } from "./core/text.ts";
import { resolveModel } from "./core/worker.ts";
import { bulkRead, codeWrite, type Env } from "./tools/delegate.ts";

type Ui = { ui: { setStatus(key: string, text: string): void } };

const clone = (c: Config): Config => sanitizeConfig(JSON.parse(JSON.stringify(c)), DEFAULT_CONFIG);

export const statusText = (c: Config, saved: number): string => {
	const m = c.profiles[READER]?.model;
	return `dispatcher: ${m ? m : "no worker"}${saved > 0 ? ` · ~${compactNum(saved)} saved` : ""}`;
};

export default function (pi: ExtensionAPI) {
	let user: Config = clone(DEFAULT_CONFIG);
	let config: Config = clone(DEFAULT_CONFIG);
	let cwd = process.cwd();
	const stats = emptyStats();
	const allowed = new Set<string>();
	let modelIds: string[] = [];

	const showStatus = (ctx: Ui) => ctx.ui.setStatus("dispatcher", config.enabled && config.showStatus ? statusText(config, stats.tokens) : "");

	const envOf = (ctx: any, signal?: AbortSignal): Env => ({
		cwd: ctx.cwd ?? cwd,
		config,
		registry: ctx.modelRegistry,
		signal,
		record: (s) => {
			stats.calls++;
			stats.tokens += s.tokens;
			if (config.logSavings) void appendSaving({ ts: new Date().toISOString(), session: ctx.sessionManager?.getSessionId?.() ?? "", ...s });
			showStatus(ctx);
		},
		failed: () => {
			stats.failed++;
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		cwd = ctx.cwd ?? cwd;
		const layers = await readLayers(cwd);
		user = layers.user;
		config = layers.effective;
		allowed.clear();
		modelIds = ((ctx.modelRegistry?.getAvailable?.() ?? []) as { provider: string; id: string }[]).map((m) => `${m.provider}/${m.id}`);
		for (const p of layers.problems) ctx.ui.notify(`dispatcher: ${p}; using the defaults for it`, "warning");
		if (config.enabled && !config.profiles[READER]?.model) ctx.ui.notify("dispatcher: no worker model chosen yet. See /dispatcher models, then /dispatcher model bulk-reader <provider/id>", "info");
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
			const reason = await checkToolCall(event.toolName, event.input as Record<string, unknown>, ctx.cwd ?? cwd, config, allowed);
			if (!reason) return undefined;
			if (ctx.hasUI) ctx.ui.notify("dispatcher: redirected a full read to bulk_read", "info");
			return { block: true as const, reason };
		} catch {
			return undefined;
		}
	});

	pi.registerTool({
		name: "bulk_read",
		label: "Bulk read",
		description:
			"Have a cheaper worker model read one or more files and answer one question about them; only the answer comes back, the files never enter your context. Use for understanding large files or several files. Not for debugging or design questions, and not before editing (there are no line numbers: read the exact section with read offset/limit).",
		parameters: Type.Object({
			files: Type.Array(Type.String(), { description: "Paths of the files to read", minItems: 1 }),
			question: Type.String({ description: "One precise question about the files" }),
			profile: Type.Optional(Type.String({ description: "Worker profile (default bulk-reader)" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const text = await bulkRead(envOf(ctx, signal), params);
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
		async execute(_id, params, signal, _onUpdate, ctx) {
			const text = await codeWrite(envOf(ctx, signal), params);
			return { content: [{ type: "text", text }], details: {} };
		},
	});

	pi.registerCommand("dispatcher", {
		description: "pi-dispatcher: status, on, off, min <lines>, models, model <profile> <provider/id>, allow <path>",
		getArgumentCompletions: (prefix: string) => {
			return completions(prefix, { profiles: Object.keys(config.profiles), models: modelIds });
		},
		handler: async (args, ctx: any) => {
			const cmd = parseCommand(args);
			// The setting applies to this session either way; a failed save only means it is not remembered.
			const persist = async () => {
				try {
					await saveConfig(user);
				} catch (error) {
					ctx.ui.notify(`dispatcher: could not save the setting (${(error as Error)?.message ?? String(error)}); it applies to this session only`, "warning");
				}
				showStatus(ctx);
			};
			switch (cmd.kind) {
				case "status": {
					const log = await readSavings();
					const all = log.reduce((n, s) => n + s.tokens, 0);
					const profiles = Object.entries(config.profiles).map(([n, p]) => `  ${n} (${p.kind}): ${p.model || "no model"} · temp ${p.temperature} · ${p.timeoutMs / 1000}s`);
					ctx.ui.notify([`dispatcher ${config.enabled ? "on" : "off"} · min ${config.minLines} lines`, ...profiles, `session: ${summarize(stats)}`, `all time: ${log.length} delegations · ~${compactNum(all)} tokens`].join("\n"), "info");
					return;
				}
				case "on":
				case "off":
					user.enabled = config.enabled = cmd.kind === "on";
					await persist();
					ctx.ui.notify(`dispatcher ${cmd.kind}`, "info");
					return;
				case "min":
					user.minLines = config.minLines = cmd.lines;
					await persist();
					ctx.ui.notify(`dispatcher: reads over ${cmd.lines} lines go to the worker`, "info");
					return;
				case "models": {
					const ids = (ctx.modelRegistry.getAvailable() as { provider: string; id: string }[]).map((m) => `${m.provider}/${m.id}`);
					modelIds = ids;
					ctx.ui.notify(ids.length ? `Models you can choose (prefer a cheap, fast one):\n${ids.slice(0, 60).join("\n")}${ids.length > 60 ? `\n… and ${ids.length - 60} more` : ""}` : "No models with credentials configured.", "info");
					return;
				}
				case "model": {
					const p = user.profiles[cmd.profile];
					const e = config.profiles[cmd.profile];
					if (!p || !e) {
						ctx.ui.notify(`dispatcher: no profile "${cmd.profile}". Known: ${Object.keys(config.profiles).join(", ")}`, "warning");
						return;
					}
					p.model = e.model = cmd.model;
					await persist();
					const check = cmd.model ? resolveModel(ctx.modelRegistry, e) : undefined;
					ctx.ui.notify(cmd.model ? `dispatcher: ${cmd.profile} uses ${cmd.model}${check && "error" in check ? ` (warning: ${check.error})` : ""}` : `dispatcher: ${cmd.profile} has no worker; delegation for it is off`, check && "error" in check ? "warning" : "info");
					return;
				}
				case "allow":
					allowed.add(resolvePath(cmd.path, ctx.cwd ?? cwd));
					ctx.ui.notify(`dispatcher: full read of ${cmd.path} allowed this session`, "info");
					return;
				case "invalid":
					ctx.ui.notify(cmd.message, "warning");
					return;
			}
		},
	});
}
