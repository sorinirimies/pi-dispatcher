/** `/junior ...`: parsing and argument completion. Pure: the handler in junior.ts acts on the result. */
import { isModelRef } from "../core/config.ts";

export type Command =
	| { kind: "status" }
	| { kind: "on" }
	| { kind: "off" }
	| { kind: "min"; lines: number }
	| { kind: "models"; filter?: string }
	| { kind: "help" }
	| { kind: "model"; profile: string; model: string }
	| { kind: "test"; profile?: string }
	| { kind: "allow"; path: string }
	| { kind: "invalid"; message: string };

export const USAGE = "Usage: /junior [status] · on · off · min <lines> · models [filter] · model [profile] <provider/id|none> · test [profile] · allow <path> · help";

/** Profile argument meaning "every profile" (`/junior model <provider/id>`). */
export const ALL_PROFILES = "*";

export const HELP = [
	"/junior                           status: current reader and writer models, savings",
	"/junior models [filter]           models pi can reach (current workers are marked)",
	"/junior model <provider/id>       use one model for every profile",
	"/junior model reader <model>      bulk-reader only (alias: reader)",
	"/junior model writer <model>      code-writer only (alias: writer)",
	"/junior model <profile> none      clear a worker (turns its delegation off)",
	"/junior test [profile]            ask a worker for one word; shows speed and cost",
	"/junior on | off                  enable or disable delegation",
	"/junior min <lines>               reads longer than this go to the reader",
	"/junior allow <path>              allow one full read of a file this session",
	"Models may be typed loosely: haiku, claude-haiku-5-5 or claude-haiku-5.5 all match if unique.",
].join("\n");

const ALIASES: Record<string, string> = { reader: "bulk-reader", read: "bulk-reader", writer: "code-writer", write: "code-writer" };

/** A profile typed by the user: exact name, alias (reader/writer), or a unique prefix. */
export function resolveProfile(input: string, names: string[]): string | undefined {
	if (names.includes(input)) return input;
	const aliased = ALIASES[input.toLowerCase()];
	if (aliased && names.includes(aliased)) return aliased;
	const pre = names.filter((n) => n.startsWith(input.toLowerCase()));
	return pre.length === 1 ? pre[0] : undefined;
}

const norm = (s: string) => s.toLowerCase().replace(/[\s._:]+/g, "-");

export type ModelMatch = { ok: true; model: string } | { ok: false; error: string };

/** Match a loosely typed model (`haiku`, `claude-haiku-5-5`) against the ids pi can reach. With no known ids, a full provider/id is trusted. */
export function matchModel(input: string, ids: string[]): ModelMatch {
	if (ids.includes(input)) return { ok: true, model: input };
	const n = norm(input);
	const same = ids.filter((id) => norm(id) === n);
	if (same.length === 1) return { ok: true, model: same[0]! };
	if (ids.length === 0) return isModelRef(input) ? { ok: true, model: input } : { ok: false, error: `"${input}" is not provider/id (for example ollama/qwen3.8:latest). Run /junior models to list them.` };
	const part = ids.filter((id) => norm(id).includes(n));
	if (part.length === 1) return { ok: true, model: part[0]! };
	if (part.length > 1) return { ok: false, error: `"${input}" matches ${part.length} models; be more specific:\n${part.slice(0, 12).join("\n")}${part.length > 12 ? "\n…" : ""}` };
	return { ok: false, error: `No model matches "${input}". Run /junior models to list what pi can reach.` };
}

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
			return Number.isInteger(n) && n >= 20 && n <= 100_000 ? { kind: "min", lines: n } : { kind: "invalid", message: "Usage: /junior min <20-100000>" };
		}
		case "help":
		case "?":
			return { kind: "help" };
		case "models":
			return { kind: "models", filter: rest.length ? rest.join(" ") : undefined };
		case "model": {
			const usage = "Usage: /junior model [profile] <provider/id|none>   (profile: reader, writer or a profile name; omit it to set all). /junior help lists examples.";
			if (rest.length === 0 || rest.length > 2) return { kind: "invalid", message: usage };
			// One argument: the model for every profile. Two: profile and model.
			const [profile, model] = rest.length === 1 ? [ALL_PROFILES, rest[0]!] : [rest[0]!, rest[1]!];
			if (model.toLowerCase() === "none") return { kind: "model", profile, model: "" };
			// The handler matches it loosely against the models pi knows; a lone argument must at least look like a model.
			if (rest.length === 1 && !isModelRef(model)) return { kind: "invalid", message: `${usage}\n"${model}" is not provider/id; to pick a profile too, give both: /junior model reader ${model}` };
			return { kind: "model", profile, model };
		}
		case "test":
			return rest.length <= 1 ? { kind: "test", profile: rest[0] } : { kind: "invalid", message: "Usage: /junior test [profile]" };
		case "allow":
			return rest.length > 0 ? { kind: "allow", path: rest.join(" ") } : { kind: "invalid", message: "Usage: /junior allow <path>" };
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
	{ value: "on", label: "on", description: "Turn Junior on" },
	{ value: "off", label: "off", description: "Turn Junior off" },
	{ value: "min ", label: "min", description: "Lines above which a read goes to the worker" },
	{ value: "models", label: "models", description: "List the models you can choose as workers" },
	{ value: "model ", label: "model", description: "Choose the worker model: /junior model [reader|writer] <model>" },
	{ value: "test ", label: "test", description: "Ask a worker for a one-word answer: is it reachable, and how fast" },
	{ value: "allow ", label: "allow", description: "Allow one full read of a file this session" },
	{ value: "help", label: "help", description: "Show every command with examples" },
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
		const first = m[1]!;
		const modelItems = (profile: string, typed: string) =>
			["none", ...ctx.models]
				.filter((x) => x.toLowerCase().includes(typed.toLowerCase()))
				.map((x) => ({ value: profile === ALL_PROFILES ? `model ${x}` : `model ${profile} ${x}`, label: x, description: x === "none" ? "no worker (disables delegation)" : "model" }));
		if (m[2] === undefined) {
			// First word: a profile (or alias), or straight to a model for all profiles.
			const names = [...ctx.profiles, "reader", "writer"].filter((p, i, all) => all.indexOf(p) === i);
			const profiles = names.filter((p) => p.startsWith(first.toLowerCase())).map((p) => ({ value: `model ${p} `, label: p, description: p === "reader" || p === "writer" ? "alias" : "profile" }));
			const models = first ? modelItems(ALL_PROFILES, first).filter((i) => i.label !== "none").map((i) => ({ ...i, description: "model for all profiles" })) : [];
			const out = [...profiles, ...models];
			return out.length ? out : null;
		}
		const profile = resolveProfile(first, ctx.profiles) ?? first;
		const out = modelItems(profile, m[3] ?? "");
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
