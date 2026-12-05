/**
 * The settings: built-in defaults, then <agent dir>/junior.json (user), then <cwd>/.pi/junior.json
 * (project). Each layer overrides the one before field by field, so a project can change one
 * worker's model and keep everything else.
 *
 * A hand-edited file can hold anything, so `sanitizeConfig` keeps valid values and defaults the
 * rest. A missing file is not a problem (defaults); a broken one is reported, never thrown.
 * Only the user file is ever written by the extension.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { READER_INSTRUCTIONS, WRITER_INSTRUCTIONS } from "./prompts.ts";

export type ProfileKind = "read" | "write";
export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
export type Reasoning = (typeof REASONING_LEVELS)[number];

/** A worker: which cheap model, how it is asked and how long it may take. Like a Portal "mode". */
export interface Profile {
	kind: ProfileKind;
	/** `provider/id` of a model pi can reach, or "" while none is chosen. */
	model: string;
	temperature: number;
	/** How much a reasoning model may think: a worker should think little ("minimal"); "off" sends no setting. */
	reasoning: Reasoning;
	maxTokens: number;
	timeoutMs: number;
	/** `provider/id` tried once when the model above fails or times out; "" means no fallback. */
	fallback: string;
	instructions: string;
}

export interface Config {
	/** Master switch: when false the extension does nothing. */
	enabled: boolean;
	showStatus: boolean;
	/** `read` of a text file longer than this (without offset/limit) is redirected to the worker. */
	minLines: number;
	/**
	 * Shell command run after code_write, with {file} replaced by the written path (e.g. "bunx tsc --noEmit", "prettier --check {file}").
	 * Honoured from the USER file only: a project file you cloned must not choose a command to run.
	 */
	writeCheck: string;
	/** ...or a file larger than this many bytes (minified JSON/JS has few, very long lines). */
	minBytes: number;
	/** Whole-file reads allowed per prompt, in lines, summed over files that each pass minLines. Past it, bulk_read. */
	turnBudgetLines: number;
	/** Most characters sent to a worker in one call (files plus question). */
	maxInputChars: number;
	maxFiles: number;
	/** Write one line per delegation to <agent dir>/junior-savings.jsonl (pi-tokenburn reads it). */
	logSavings: boolean;
	/** Regular expressions: a question or spec matching one is not delegated (reasoning stays with the main model). */
	refuse: string[];
	/** Extra path globs never sent to a worker, on top of the built-in secret patterns. */
	deny: string[];
	profiles: Record<string, Profile>;
}

export const READER = "bulk-reader";
export const WRITER = "code-writer";

export const DEFAULT_CONFIG: Config = {
	enabled: true,
	showStatus: true,
	minLines: 350,
	writeCheck: "",
	minBytes: 40_000,
	turnBudgetLines: 900,
	maxInputChars: 400_000,
	maxFiles: 20,
	logSavings: true,
	refuse: ["\\b(root cause|race condition|deadlock|thread[- ]?safe\\w*|vulnerabilit\\w*)\\b", "\\bwhy\\b[^.?!]{0,80}\\b(fail|crash|break|hang|leak)\\w*"],
	deny: [],
	profiles: {
		[READER]: { kind: "read", model: "", temperature: 0.2, reasoning: "minimal", maxTokens: 4000, timeoutMs: 30_000, fallback: "", instructions: READER_INSTRUCTIONS },
		[WRITER]: { kind: "write", model: "", temperature: 0.2, reasoning: "minimal", maxTokens: 8000, timeoutMs: 30_000, fallback: "", instructions: WRITER_INSTRUCTIONS },
	},
};

export const clampInt = (v: unknown, min: number, max: number, fallback: number): number =>
	typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;

const clampNum = (v: unknown, min: number, max: number, fallback: number): number =>
	typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `provider/id` (the id may contain further slashes or colons), or "" for none. */
export const isModelRef = (v: unknown): v is string => typeof v === "string" && /^[^/\s]+\/\S+$/.test(v);

export const splitModelRef = (ref: string): { provider: string; id: string } => {
	const i = ref.indexOf("/");
	return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
};

const validRegex = (s: unknown): s is string => {
	if (typeof s !== "string" || s.length === 0 || s.length > 300) return false;
	try {
		new RegExp(s, "i");
		return true;
	} catch {
		return false;
	}
};

const strings = (v: unknown, fallback: string[], ok: (s: unknown) => boolean = (s) => typeof s === "string" && s.length > 0): string[] =>
	Array.isArray(v) ? v.filter(ok).map(String) : fallback;

function sanitizeProfile(raw: unknown, base: Profile | undefined): Profile | undefined {
	if (!isRecord(raw)) return base;
	const kind = raw.kind === "read" || raw.kind === "write" ? raw.kind : base?.kind;
	if (!kind) return undefined; // a new profile must say what it is
	const b: Profile = base ?? { kind, model: "", temperature: 0.2, reasoning: "minimal", maxTokens: 4000, timeoutMs: 30_000, fallback: "", instructions: kind === "read" ? READER_INSTRUCTIONS : WRITER_INSTRUCTIONS };
	return {
		kind,
		model: raw.model === "" || isModelRef(raw.model) ? (raw.model as string) : b.model,
		temperature: clampNum(raw.temperature, 0, 2, b.temperature),
		reasoning: (REASONING_LEVELS as readonly unknown[]).includes(raw.reasoning) ? (raw.reasoning as Reasoning) : b.reasoning,
		maxTokens: clampInt(raw.maxTokens, 256, 64_000, b.maxTokens),
		timeoutMs: clampInt(raw.timeoutMs, 1000, 600_000, b.timeoutMs),
		fallback: raw.fallback === "" || isModelRef(raw.fallback) ? (raw.fallback as string) : b.fallback,
		instructions: typeof raw.instructions === "string" && raw.instructions.trim() ? raw.instructions : b.instructions,
	};
}

/** `raw` laid over `base` (the defaults, or a lower layer): valid fields win, the rest is inherited. */
export function sanitizeConfig(raw: unknown, base: Config = DEFAULT_CONFIG, fromProject = false): Config {
	const r = isRecord(raw) ? raw : {};
	// Copies, never the base objects: a caller that edits one layer must not change the defaults.
	const profiles: Record<string, Profile> = Object.fromEntries(Object.entries(base.profiles).map(([k, v]) => [k, { ...v }]));
	if (isRecord(r.profiles)) {
		for (const [name, p] of Object.entries(r.profiles)) {
			if (!/^[\w.-]{1,40}$/.test(name)) continue;
			const next = sanitizeProfile(p, profiles[name]);
			if (next) profiles[name] = next;
		}
	}
	return {
		enabled: typeof r.enabled === "boolean" ? r.enabled : base.enabled,
		showStatus: typeof r.showStatus === "boolean" ? r.showStatus : base.showStatus,
		minLines: clampInt(r.minLines, 20, 100_000, base.minLines),
		writeCheck: !fromProject && typeof r.writeCheck === "string" ? r.writeCheck.trim().slice(0, 500) : base.writeCheck,
		minBytes: clampInt(r.minBytes, 1000, 50_000_000, base.minBytes),
		turnBudgetLines: clampInt(r.turnBudgetLines, 50, 1_000_000, base.turnBudgetLines),
		maxInputChars: clampInt(r.maxInputChars, 1000, 5_000_000, base.maxInputChars),
		maxFiles: clampInt(r.maxFiles, 1, 100, base.maxFiles),
		logSavings: typeof r.logSavings === "boolean" ? r.logSavings : base.logSavings,
		refuse: strings(r.refuse, base.refuse, validRegex),
		deny: strings(r.deny, base.deny),
		profiles,
	};
}

/** Where pi keeps its config: PI_CODING_AGENT_DIR, then $XDG_CONFIG_HOME/pi/agent, then ~/.pi/agent. */
export function resolveAgentDir(env: Record<string, string | undefined>, home: string): string {
	if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR;
	if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "pi", "agent");
	return join(home, ".pi", "agent");
}

export const agentDir = (env: Record<string, string | undefined> = process.env, home = homedir()): string => resolveAgentDir(env, home);
export const configPath = (env: Record<string, string | undefined> = process.env, home = homedir()): string => join(resolveAgentDir(env, home), "junior.json");
export const projectConfigPath = (cwd: string): string => join(cwd, ".pi", "junior.json");

/** One layer's raw JSON: `undefined` when the file is absent, `problem` when it exists but cannot be used. */
async function readLayer(path: string): Promise<{ raw?: unknown; problem?: string }> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		const code = (e as { code?: string } | null)?.code;
		return code === "ENOENT" ? {} : { problem: `cannot read ${path} (${code ?? "error"})` };
	}
	try {
		return { raw: JSON.parse(text) };
	} catch {
		return { problem: `${path} is not valid JSON` };
	}
}

export interface Layers {
	/** The user layer alone: what `/junior` edits and saves. */
	user: Config;
	/** Defaults, user and project laid over each other: what the extension uses. */
	effective: Config;
	/** The project file's raw JSON (undefined when there is none), to lay over the user layer again after a change. */
	projectRaw: unknown;
	problems: string[];
}

export async function readLayers(cwd: string, userPath = configPath()): Promise<Layers> {
	const [u, p] = await Promise.all([readLayer(userPath), readLayer(projectConfigPath(cwd))]);
	const user = sanitizeConfig(u.raw);
	const effective = sanitizeConfig(p.raw, user, true);
	return { user, effective, projectRaw: p.raw, problems: [u.problem, p.problem].filter((x): x is string => !!x) };
}

/**
 * What differs from the defaults: the file stays small and readable, and a later improvement to a built-in
 * default (a better worker prompt, a new refuse pattern) still reaches users who never changed it.
 */
export function compactConfig(config: Config, base: Config = DEFAULT_CONFIG): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of ["enabled", "showStatus", "minLines", "writeCheck", "minBytes", "turnBudgetLines", "maxInputChars", "maxFiles", "logSavings", "refuse", "deny"] as const) {
		if (JSON.stringify(config[key]) !== JSON.stringify(base[key])) out[key] = config[key];
	}
	const profiles: Record<string, unknown> = {};
	for (const [name, p] of Object.entries(config.profiles)) {
		const b = base.profiles[name];
		if (!b) {
			profiles[name] = p;
			continue;
		}
		const diff = Object.fromEntries(Object.entries(p).filter(([k, v]) => v !== (b as unknown as Record<string, unknown>)[k]));
		if (Object.keys(diff).length) profiles[name] = diff;
	}
	if (Object.keys(profiles).length) out.profiles = profiles;
	return out;
}

/** Atomic: written to a temp file and renamed, so a crash or a second pi session never leaves half a file. */
export async function saveConfig(config: Config, path = configPath()): Promise<void> {
	await mkdir(join(path, ".."), { recursive: true });
	const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(compactConfig(config), null, 2)}\n`, "utf8");
		await rename(tmp, path);
	} catch (e) {
		await Promise.allSettled([rm(tmp, { force: true })]); // the original error matters more
		throw e;
	}
}
