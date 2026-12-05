/** `/junior ...`: parsing and argument completion. Pure: the handler in junior.ts acts on the result. */
import { isModelRef, REASONING_LEVELS } from "../core/config.ts";

export type Command =
	| { kind: "status" }
	| { kind: "on" }
	| { kind: "off" }
	| { kind: "min"; lines: number }
	| { kind: "models"; filter?: string }
	| { kind: "help" }
	| { kind: "model"; profile: string; model: string; fallback?: boolean }
	| { kind: "reset"; profile?: string }
	| { kind: "savings" }
	| { kind: "quiet"; on: boolean }
	| { kind: "check"; command: string }
	| { kind: "profile"; action: "add" | "remove"; name: string; profileKind?: "read" | "write"; model?: string }
	| { kind: "set"; profile: string; field: SettingField; value: string | number }
	| { kind: "test"; profile?: string }
	| { kind: "allow"; path: string }
	| { kind: "invalid"; message: string };

export type SettingField = "reasoning" | "temperature" | "maxTokens" | "timeoutMs";

const FIELD_ALIASES: Record<string, SettingField> = { reasoning: "reasoning", thinking: "reasoning", temperature: "temperature", temp: "temperature", tokens: "maxTokens", maxtokens: "maxTokens", timeout: "timeoutMs", timeoutms: "timeoutMs" };
export const SET_USAGE = `Usage: /junior set [profile] <reasoning|temperature|tokens|timeout> <value>   reasoning: ${REASONING_LEVELS.join(" | ")}; temperature 0-2; tokens 256-64000; timeout in seconds (1-600). Shortcut: /junior reasoning [profile] <level>`;

/** Validate one setting value; the number is already in the unit the config stores (timeout: ms). */
export function parseSetting(field: SettingField, raw: string): { ok: true; value: string | number } | { ok: false; error: string } {
	if (field === "reasoning") {
		const v = raw.toLowerCase();
		return (REASONING_LEVELS as readonly string[]).includes(v) ? { ok: true, value: v } : { ok: false, error: `reasoning must be one of: ${REASONING_LEVELS.join(", ")}` };
	}
	const n = Number(raw);
	const range = { temperature: [0, 2], maxTokens: [256, 64_000], timeoutMs: [1, 600] }[field];
	if (raw.trim() === "" || !Number.isFinite(n) || n < range[0] || n > range[1]) return { ok: false, error: `${field === "timeoutMs" ? "timeout" : field} must be a number from ${range[0]} to ${range[1]}${field === "timeoutMs" ? " seconds" : ""}` };
	return { ok: true, value: field === "temperature" ? n : field === "timeoutMs" ? Math.round(n * 1000) : Math.round(n) };
}

export const USAGE = "Usage: /junior [status] · on · off · min <lines> · models [filter] · model [profile] <provider/id|none> · reasoning [profile] <level> · set [profile] <field> <value> · fallback [profile] <model|none> · reset [profile] · quiet [on|off] · check <command|none> · savings · profile add|remove <name> [read|write] · test [profile|all] · allow <path> · help";

/** Profile argument meaning "every profile" (`/junior model <provider/id>`). */
export const ALL_PROFILES = "*";

export const HELP = [
	"/junior                           status: current reader and writer models, savings",
	"/junior models [filter]           models pi can reach (current workers are marked)",
	"/junior model <provider/id>       use one model for every profile",
	"/junior model reader <model>      bulk-reader only (alias: reader)",
	"/junior model writer <model>      code-writer only (alias: writer)",
	"/junior model <profile> none      clear a worker (turns its delegation off)",
	"/junior reasoning [reader|writer] <off|minimal|low|medium|high>   thinking level of a worker (none = all)",
	"/junior set [profile] <field> <v> field: reasoning, temperature, tokens, timeout (seconds)",
	"/junior fallback [reader|writer] <model|none>   second model tried once when the first fails or times out",
	"/junior reset [profile]           restore built-in settings of one profile (or all) and clear your overrides",
	"/junior quiet [on|off]            silent mode: hide the footer, the working spinner and redirect notices (toggles with no argument)",
	"/junior check <command|none>      run after code_write, e.g. bunx tsc --noEmit or prettier --check {file}; one retry on failure",
	"/junior savings                   tokens kept out of context by model, kind and day, with worker cost",
	"/junior profile add <name> [read|write]   new profile (e.g. docs) that copies reader/writer; remove <name> deletes it",
	"/junior test [profile|all]        ask a worker for one word; shows speed and cost",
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
		case "fallback": {
			const usage = "Usage: /junior fallback [profile] <provider/id|none>";
			if (rest.length < 1 || rest.length > 2) return { kind: "invalid", message: usage };
			const [profile, model] = rest.length === 1 ? [ALL_PROFILES, rest[0]!] : [rest[0]!, rest[1]!];
			return { kind: "model", profile, model: model.toLowerCase() === "none" ? "" : model, fallback: true };
		}
		case "reset":
			return rest.length <= 1 ? { kind: "reset", profile: rest[0] } : { kind: "invalid", message: "Usage: /junior reset [profile]" };
		case "quiet":
		case "silent": {
			const a = rest[0]?.toLowerCase();
			if (rest.length > 1 || (a !== undefined && a !== "on" && a !== "off")) return { kind: "invalid", message: "Usage: /junior quiet [on|off]" };
			return { kind: "quiet", on: a === "on" ? true : a === "off" ? false : (undefined as unknown as boolean) };
		}
		case "check":
			return rest.length > 0 ? { kind: "check", command: rest.join(" ").toLowerCase() === "none" ? "" : rest.join(" ") } : { kind: "invalid", message: "Usage: /junior check <command|none>   ({file} becomes the written path)" };
		case "savings":
			return rest.length === 0 ? { kind: "savings" } : { kind: "invalid", message: "Usage: /junior savings" };
		case "profile": {
			const [action, name, pk] = rest;
			const usage = "Usage: /junior profile add <name> [read|write]  |  /junior profile remove <name>   (names: letters, digits, . _ -)";
			if ((action !== "add" && action !== "remove") || !name || !/^[\w.-]{1,40}$/.test(name) || rest.length > 3) return { kind: "invalid", message: usage };
			if (action === "remove") return rest.length === 2 ? { kind: "profile", action, name } : { kind: "invalid", message: usage };
			if (pk !== undefined && pk !== "read" && pk !== "write") return { kind: "invalid", message: usage };
			return { kind: "profile", action, name, profileKind: pk };
		}
		case "reasoning":
		case "set": {
			const isSet = cmd.toLowerCase() === "set";
			// set: [profile] field value; reasoning: [profile] level
			const args = isSet ? rest : rest.length === 2 ? [rest[0]!, "reasoning", rest[1]!] : ["reasoning", rest[0]!];
			if (isSet ? rest.length < 2 || rest.length > 3 : rest.length < 1 || rest.length > 2) return { kind: "invalid", message: SET_USAGE };
			const [profile, field, value] = args.length === 3 ? [args[0]!, args[1]!, args[2]!] : [ALL_PROFILES, args[0]!, args[1]!];
			const f = FIELD_ALIASES[field.toLowerCase()];
			if (!f) return { kind: "invalid", message: `Unknown setting "${field}". ${SET_USAGE}` };
			const v = parseSetting(f, value);
			return v.ok ? { kind: "set", profile, field: f, value: v.value } : { kind: "invalid", message: v.error };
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
	{ value: "reasoning ", label: "reasoning", description: "Set the thinking level: /junior reasoning [reader|writer] <level>" },
	{ value: "set ", label: "set", description: "Set reasoning, temperature, tokens or timeout of a profile" },
	{ value: "fallback ", label: "fallback", description: "Second model tried when the worker fails: /junior fallback [reader|writer] <model>" },
	{ value: "reset", label: "reset", description: "Restore the built-in settings of a profile (or all)" },
	{ value: "quiet", label: "quiet", description: "Silent mode: hide the footer, spinner and notices (quiet off shows them)" },
	{ value: "check ", label: "check", description: "Command run after code_write; the worker gets one retry on failure" },
	{ value: "savings", label: "savings", description: "Savings by model, kind and day" },
	{ value: "profile ", label: "profile", description: "Add or remove a profile: /junior profile add <name> [read|write]" },
	{ value: "help", label: "help", description: "Show every command with examples" },
];

export interface CompletionContext {
	profiles: string[];
	models: string[];
}

/** `prefix` is the whole argument text typed so far (pi replaces it with `value`). */
export function completions(prefix: string, ctx: CompletionContext = { profiles: [], models: [] }): CompletionItem[] | null {
	const text = (prefix ?? "").replace(/^\s+/, "");
	const m = /^(model|fallback)\s+(\S*)(\s+(\S*))?$/i.exec(text);
	if (m) {
		const word = m[1]!.toLowerCase();
		const first = m[2]!;
		const modelItems = (profile: string, typed: string) =>
			["none", ...ctx.models]
				.filter((x) => x.toLowerCase().includes(typed.toLowerCase()))
				.map((x) => ({ value: profile === ALL_PROFILES ? `${word} ${x}` : `${word} ${profile} ${x}`, label: x, description: x === "none" ? "no worker (disables delegation)" : "model" }));
		if (m[3] === undefined) {
			// First word: a profile (or alias), or straight to a model for all profiles.
			const names = [...ctx.profiles, "reader", "writer"].filter((p, i, all) => all.indexOf(p) === i);
			const profiles = names.filter((p) => p.startsWith(first.toLowerCase())).map((p) => ({ value: `${word} ${p} `, label: p, description: p === "reader" || p === "writer" ? "alias" : "profile" }));
			const models = first ? modelItems(ALL_PROFILES, first).filter((i) => i.label !== "none").map((i) => ({ ...i, description: "model for all profiles" })) : [];
			const out = [...profiles, ...models];
			return out.length ? out : null;
		}
		const profile = resolveProfile(first, ctx.profiles) ?? first;
		const out = modelItems(profile, m[4] ?? "");
		return out.length ? out : null;
	}
	const pf = /^(reset|profile)\s+(\S*)(\s+(\S*))?$/i.exec(text);
	if (pf) {
		const word = pf[1]!.toLowerCase();
		if (word === "reset") {
			if (pf[3] !== undefined) return null;
			const out = [...ctx.profiles, "reader", "writer"].filter((p) => p.startsWith(pf[2]!.toLowerCase())).map((p) => ({ value: `reset ${p}`, label: p, description: "profile" }));
			return out.length ? out : null;
		}
		if (pf[3] === undefined) {
			const out = ["add", "remove"].filter((a) => a.startsWith(pf[2]!.toLowerCase())).map((a) => ({ value: `profile ${a} `, label: a, description: a === "add" ? "new profile" : "delete a profile" }));
			return out.length ? out : null;
		}
		if (pf[2]!.toLowerCase() === "remove") {
			const out = ctx.profiles.filter((p) => p.startsWith((pf[4] ?? "").toLowerCase())).map((p) => ({ value: `profile remove ${p}`, label: p, description: "profile" }));
			return out.length ? out : null;
		}
		return null;
	}
	const rs = /^reasoning\s+(\S*)(\s+(\S*))?$/i.exec(text);
	if (rs) {
		const levelItems = (prefix: string, typed: string) => REASONING_LEVELS.filter((l) => l.startsWith(typed.toLowerCase())).map((l) => ({ value: `${prefix}${l}`, label: l, description: "reasoning level" }));
		if (rs[2] === undefined) {
			const names = [...ctx.profiles, "reader", "writer"].filter((p, i, all) => all.indexOf(p) === i);
			const out = [...names.filter((p) => p.startsWith(rs[1]!.toLowerCase())).map((p) => ({ value: `reasoning ${p} `, label: p, description: "profile" })), ...levelItems("reasoning ", rs[1]!)];
			return out.length ? out : null;
		}
		const out = levelItems(`reasoning ${rs[1]} `, rs[3] ?? "");
		return out.length ? out : null;
	}
	const st = /^set\s+(\S*)(\s+(\S*))?$/i.exec(text);
	if (st) {
		if (st[2] === undefined) {
			const names = [...ctx.profiles, "reader", "writer"].filter((p, i, all) => all.indexOf(p) === i);
			const out = [...names, ...Object.keys(FIELD_ALIASES)].filter((p) => p.startsWith(st[1]!.toLowerCase())).map((p) => ({ value: `set ${p} `, label: p, description: p in FIELD_ALIASES ? "setting (all profiles)" : "profile" }));
			return out.length ? out : null;
		}
		const out = ["reasoning", "temperature", "tokens", "timeout"].filter((f) => f.startsWith((st[3] ?? "").toLowerCase())).map((f) => ({ value: `set ${st[1]} ${f} `, label: f, description: "setting" }));
		return out.length ? out : null;
	}
	const t = /^test\s+(\S*)$/i.exec(text);
	if (t) {
		const names = (ctx.profiles.length ? ["all", ...ctx.profiles] : []).filter((p) => p.startsWith(t[1]!)).map((p) => ({ value: `test ${p}`, label: p, description: "profile" }));
		return names.length ? names : null;
	}
	const out = TOP_LEVEL.filter((i) => i.value.startsWith(text.toLowerCase()));
	return out.length > 0 ? out : null;
}
