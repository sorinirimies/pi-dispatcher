/** `/dispatcher ...`: parsing and argument completion. Pure: the handler in dispatcher.ts acts on the result. */
import { isModelRef } from "../core/config.ts";

export type Command =
	| { kind: "status" }
	| { kind: "on" }
	| { kind: "off" }
	| { kind: "min"; lines: number }
	| { kind: "models" }
	| { kind: "model"; profile: string; model: string }
	| { kind: "test"; profile?: string }
	| { kind: "allow"; path: string }
	| { kind: "invalid"; message: string };

export const USAGE = "Usage: /dispatcher [status] · on · off · min <lines> · models · model <profile> <provider/id|none> · test [profile] · allow <path>";

export function parseCommand(args: string | undefined): Command {
	const [cmd, ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
	switch (cmd?.toLowerCase()) {
		case undefined:
		case "status":
			return { kind: "status" };
		case "on":
		case "enable":
			return { kind: "on" };
		case "off":
		case "disable":
			return { kind: "off" };
		case "min": {
			const n = Number(rest[0]);
			return Number.isInteger(n) && n >= 20 && n <= 100_000 ? { kind: "min", lines: n } : { kind: "invalid", message: "Usage: /dispatcher min <20-100000>" };
		}
		case "models":
			return { kind: "models" };
		case "model": {
			const [profile, model] = rest;
			if (!profile || !model) return { kind: "invalid", message: "Usage: /dispatcher model <profile> <provider/id|none>" };
			if (model.toLowerCase() === "none") return { kind: "model", profile, model: "" };
			return isModelRef(model) ? { kind: "model", profile, model } : { kind: "invalid", message: `"${model}" is not provider/id (for example ollama/qwen3.8:latest). Run /dispatcher models to list them.` };
		}
		case "test":
			return rest.length <= 1 ? { kind: "test", profile: rest[0] } : { kind: "invalid", message: "Usage: /dispatcher test [profile]" };
		case "allow":
			return rest.length > 0 ? { kind: "allow", path: rest.join(" ") } : { kind: "invalid", message: "Usage: /dispatcher allow <path>" };
		default:
			return { kind: "invalid", message: `Unknown option "${cmd}". ${USAGE}` };
	}
}

export interface CompletionItem {
	value: string;
	/** Required by pi: it calls `label.endsWith(...)` when applying a completion. */
	label: string;
	description?: string;
}

const TOP_LEVEL: CompletionItem[] = [
	{ value: "status", label: "status", description: "Show the settings and savings" },
	{ value: "on", label: "on", description: "Turn Dispatcher on" },
	{ value: "off", label: "off", description: "Turn Dispatcher off" },
	{ value: "min ", label: "min", description: "Lines above which a read goes to the worker" },
	{ value: "models", label: "models", description: "List the models you can choose as workers" },
	{ value: "model ", label: "model", description: "Choose the worker model of a profile" },
	{ value: "test ", label: "test", description: "Ask a worker for a one-word answer: is it reachable, and how fast" },
	{ value: "allow ", label: "allow", description: "Allow one full read of a file this session" },
];

export interface CompletionContext {
	profiles: string[];
	models: string[];
}

/** `prefix` is the whole argument text typed so far (pi replaces it with `value`). */
export function completions(prefix: string, ctx: CompletionContext = { profiles: [], models: [] }): CompletionItem[] | null {
	const text = (prefix ?? "").replace(/^\s+/, "");
	const m = /^model\s+(\S*)(\s+(\S*))?$/i.exec(text);
	if (m) {
		if (m[2] === undefined) {
			const out = ctx.profiles.filter((p) => p.startsWith(m[1]!)).map((p) => ({ value: `model ${p} `, label: p, description: "profile" }));
			return out.length ? out : null;
		}
		const typed = m[3] ?? "";
		const out = ["none", ...ctx.models].filter((x) => x.toLowerCase().startsWith(typed.toLowerCase())).map((x) => ({ value: `model ${m[1]} ${x}`, label: x, description: x === "none" ? "no worker (disables delegation)" : "model" }));
		return out.length ? out : null;
	}
	const t = /^test\s+(\S*)$/i.exec(text);
	if (t) {
		const names = ctx.profiles.filter((p) => p.startsWith(t[1]!)).map((p) => ({ value: `test ${p}`, label: p, description: "profile" }));
		return names.length ? names : null;
	}
	const out = TOP_LEVEL.filter((i) => i.value.startsWith(text.toLowerCase()));
	return out.length > 0 ? out : null;
}
