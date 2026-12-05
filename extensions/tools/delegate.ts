/** The two delegating tools, as plain functions: `bulkRead` and `codeWrite`. The extension wires them to pi. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Config, type Profile, READER, WRITER } from "../core/config.ts";
import { isSecretPath } from "../core/deny.ts";
import { BYTES_PER_CHAR, fileSize, isBinary } from "../core/files.ts";
import { display, isInside, realish, resolvePath } from "../core/paths.ts";
import { type Saving } from "../core/savings.ts";
import { refusedBy, stripFences, tokensOf } from "../core/text.ts";
import { type Registry, runWithFallback } from "../core/worker.ts";

export interface Env {
	cwd: string;
	config: Config;
	registry: Registry;
	signal?: AbortSignal;
	/** Called once per successful delegation (the extension logs and counts it). */
	record(s: Omit<Saving, "ts">): void;
	/** Called when a delegation fails (counted in the status). */
	failed(): void;
	/** Called while a worker runs, with what it is doing; the returned function says it is done. Shows "junior is working" in the UI. */
	working?(what: string, model: string): () => void;
	/** Answers of this session by (model, question, file contents): a repeat costs nothing. */
	cache?: Map<string, string>;
	/** Called when a worker model failed and the fallback answered. */
	fellBack?(from: string, to: string): void;
	home?: string;
}

/** Run a worker call and tell the UI while it is in flight. */
async function withWorking<T>(env: Env, what: string, model: string, run: () => Promise<T>): Promise<T> {
	const done = env.working?.(what, model);
	try {
		return await run();
	} finally {
		done?.();
	}
}

const OFF = "junior: off (/junior on enables it).";

export const REFUSAL = (what: string) =>
	`junior: not delegated. ${what} is reasoning work (debugging, concurrency, security), which stays with you. Read the relevant code yourself with read offset/limit.`;

const FALLBACK = "Fall back to reading the files yourself with read offset/limit or rg.";
const costOf = (r: { inputTokens: number; outputTokens: number; usd: number }) => ({ workerIn: r.inputTokens, workerOut: r.outputTokens, workerUsd: r.usd });

function profileOf(env: Env, name: string | undefined, kind: Profile["kind"], fallbackName: string): Profile {
	const key = name ?? fallbackName;
	const p = env.config.profiles[key];
	if (!p) throw new Error(`junior: no profile "${key}". Known: ${Object.keys(env.config.profiles).join(", ")}`);
	if (p.kind !== kind) throw new Error(`junior: profile "${key}" is a ${p.kind} profile, this tool needs a ${kind} profile`);
	return p;
}

interface Loaded {
	rel: string;
	text: string;
	/** What the worker sees instead of the whole numbered text: a line range or grep excerpt. */
	shown?: string;
}

const MAX_GREP_CONTEXT = 20;

/** `src/a.ts:100-200` into path and range; a plain path has no range. */
export function splitRange(raw: string): { path: string; from?: number; to?: number } {
	const m = /^(.*):(\d+)-(\d+)$/.exec(raw);
	if (!m || Number(m[3]) < Number(m[2])) return { path: raw };
	return { path: m[1]!, from: Number(m[2]), to: Number(m[3]) };
}

/** Numbered lines `from..to` (1-based, inclusive) of `text`. */
export function excerpt(text: string, from: number, to: number): string {
	const lines = text.replace(/\n$/, "").split("\n");
	return lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join("\n");
}

/** Numbered lines matching `re` with `context` lines around them; gaps shown as `...`. Undefined when nothing matches. */
export function grepExcerpt(text: string, re: RegExp, context: number): string | undefined {
	const lines = text.replace(/\n$/, "").split("\n");
	const keep = new Set<number>();
	lines.forEach((l, i) => {
		if (re.test(l)) for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep.add(k);
	});
	if (keep.size === 0) return undefined;
	const out: string[] = [];
	let prev = -2;
	for (const i of [...keep].sort((a, b) => a - b)) {
		if (i !== prev + 1) out.push("...");
		out.push(`${i + 1}\t${lines[i]}`);
		prev = i;
	}
	return out.join("\n");
}

interface Narrow {
	grep?: RegExp;
	context: number;
}

/** Validate and read the files a worker may see; collects every problem so one call reports them all. */
async function loadFiles(env: Env, paths: string[], what: string, narrow?: Narrow): Promise<{ files: Loaded[]; chars: number }> {
	const problems: string[] = [];
	const files: Loaded[] = [];
	let chars = 0;
	const seen = new Set<string>();
	for (const entry of paths) {
		const { path: raw, from, to } = narrow ? splitRange(entry) : { path: entry, from: undefined, to: undefined };
		const abs = resolvePath(raw, env.cwd, env.home);
		const key = from === undefined ? abs : `${abs}:${from}-${to}`;
		if (seen.has(key)) continue; // the same file twice would be paid for twice
		seen.add(key);
		if (isSecretPath(abs, env.config.deny)) {
			problems.push(`${raw}: looks like a secret, never sent to a worker`);
			continue;
		}
		const bytes = await fileSize(abs);
		if (bytes === undefined) {
			problems.push(`${raw}: not a readable file`);
			continue;
		}
		if (await isBinary(abs)) {
			problems.push(`${raw}: binary file`);
			continue;
		}
		// Checked before reading: a multi-gigabyte file must not be loaded just to be refused.
		if (bytes > env.config.maxInputChars * BYTES_PER_CHAR) {
			problems.push(`${raw}: too large for a worker (over ${env.config.maxInputChars * BYTES_PER_CHAR} bytes): find the part you need with rg and read it with read offset/limit`);
			continue;
		}
		const text = await readFile(abs, "utf8");
		let shown: string | undefined;
		let label = display(env.cwd, abs) || raw;
		if (from !== undefined && to !== undefined) {
			shown = excerpt(text, from, to);
			label = `${label}:${from}-${to}`;
		}
		if (narrow?.grep) {
			const g = grepExcerpt(shown ?? numbered(text), narrow.grep, narrow.context);
			if (g === undefined) continue; // nothing matched in this file: not worth sending
			shown = g;
		}
		chars += (shown ?? text).length;
		files.push({ rel: label, text, shown });
	}
	if (problems.length) throw new Error(`junior: cannot use these ${what} files:\n${problems.map((p) => `- ${p}`).join("\n")}\n${FALLBACK}`);
	return { files, chars };
}

/** `1\tfirst line`: with numbers the worker can say where something is, so the agent reads just that range. */
export const numbered = (text: string): string =>
	text
		.replace(/\n$/, "")
		.split("\n")
		.map((line, i) => `${i + 1}\t${line}`)
		.join("\n");

const wrap = (files: Loaded[], tag: string, lineNumbers = false): string => files.map((f) => `<${tag} path="${f.rel}">\n${f.shown ?? (lineNumbers ? numbered(f.text) : f.text)}\n</${tag}>`).join("\n");

export async function bulkRead(env: Env, p: { files: string[]; question: string; profile?: string; grep?: string; context?: number }): Promise<string> {
	if (!env.config.enabled) throw new Error(`${OFF} ${FALLBACK}`);
	const refused = refusedBy(p.question, env.config.refuse);
	if (refused) return REFUSAL("this question");
	const profile = profileOf(env, p.profile, "read", READER);
	if (p.files.length === 0) throw new Error("junior: bulk_read needs at least one file");
	if (p.files.length > env.config.maxFiles) throw new Error(`junior: ${p.files.length} files is over maxFiles=${env.config.maxFiles}: split the job`);
	let grep: RegExp | undefined;
	if (p.grep) {
		try {
			grep = new RegExp(p.grep, "i");
		} catch {
			throw new Error(`junior: grep "${p.grep}" is not a valid regular expression`);
		}
	}
	const context = Math.min(MAX_GREP_CONTEXT, Math.max(0, Math.round(p.context ?? 5)));
	const { files, chars } = await loadFiles(env, p.files, "bulk_read", { grep, context });
	if (files.length === 0) return `junior: nothing matched /${p.grep}/ in the given files. Try another pattern, or drop grep.`;
	if (chars + p.question.length > env.config.maxInputChars) {
		throw new Error(`junior: ${chars} characters is over maxInputChars=${env.config.maxInputChars}: split the files over several calls, or ask a narrower question`);
	}
	const prompt = `${wrap(files, "file", true)}\n<question>\n${p.question}\n</question>`;
	const cacheKey = createHash("sha1").update(`${profile.model}\0${profile.instructions}\0${prompt}`).digest("hex");
	const hit = env.cache?.get(cacheKey);
	if (hit !== undefined) return `${hit}\n\n[junior: same files and question as before: answered from this session's cache, no worker call.]`;
	const r = await withWorking(env, `reading ${files.length} file${files.length === 1 ? "" : "s"}`, profile.model, () => runWithFallback(env.registry, profile, prompt, env.signal));
	if (!r.ok) {
		env.failed();
		throw new Error(`junior: ${r.error}. ${FALLBACK}`);
	}
	if ("fellBackFrom" in r && r.fellBackFrom) env.fellBack?.(r.fellBackFrom, r.model);
	if (!r.truncated && env.cache) {
		if (env.cache.size >= 50) env.cache.delete(env.cache.keys().next().value!); // bounded: oldest out
		env.cache.set(cacheKey, r.text);
	}
	env.record({ tokens: Math.max(0, tokensOf(chars) - tokensOf(r.text.length)), kind: "read", model: r.model, files: files.length, ...costOf(r) });
	const note = r.truncated ? " The answer was cut at the worker's token limit: ask a narrower question." : "";
	return `${r.text}\n\n[junior: ${files.length} file${files.length === 1 ? "" : "s"} (${chars} chars) summarised by ${r.model}. The path:line references are the worker's: before editing, read that range with read offset/limit.${note}]`;
}

export async function codeWrite(env: Env, p: { spec: string; reference: string[]; outPath: string; overwrite?: boolean; profile?: string }): Promise<string> {
	if (!env.config.enabled) throw new Error(`${OFF} Write the file yourself.`);
	if (refusedBy(p.spec, env.config.refuse)) return REFUSAL("this spec");
	const profile = profileOf(env, p.profile, "write", WRITER);
	if (p.reference.length === 0) throw new Error("junior: code_write needs at least one reference file that shows the conventions to match");
	if (p.reference.length > env.config.maxFiles) throw new Error(`junior: ${p.reference.length} references is over maxFiles=${env.config.maxFiles}`);
	const out = resolvePath(p.outPath, env.cwd, env.home);
	if (!isInside(out, env.cwd) || !isInside(await realish(out), await realish(env.cwd))) throw new Error(`junior: ${p.outPath} is outside the project; code_write only writes inside ${env.cwd}`);
	if (isSecretPath(out, env.config.deny)) throw new Error(`junior: ${p.outPath} looks like a secret file; write it yourself`);
	if (existsSync(out) && (await fileSize(out)) === undefined) throw new Error(`junior: ${p.outPath} is not a regular file (a directory?)`);
	if ((await fileSize(out)) !== undefined && !p.overwrite) throw new Error(`junior: ${p.outPath} exists; pass overwrite=true to replace it`);
	const { files, chars } = await loadFiles(env, p.reference, "reference");
	if (chars + p.spec.length > env.config.maxInputChars) throw new Error(`junior: references are over maxInputChars=${env.config.maxInputChars}: use fewer or smaller references`);
	const rel = display(env.cwd, out);
	const r = await withWorking(env, `writing ${rel}`, profile.model, () => runWithFallback(env.registry, profile, `<spec>\n${p.spec}\n</spec>\n${wrap(files, "reference")}\n<output_path>${rel}</output_path>`, env.signal));
	if (!r.ok) {
		env.failed();
		throw new Error(`junior: ${r.error}. Write the file yourself.`);
	}
	if ("fellBackFrom" in r && r.fellBackFrom) env.fellBack?.(r.fellBackFrom, r.model);
	if (r.truncated) {
		env.failed();
		throw new Error(`junior: worker ${r.model} hit its token limit, so the file would be cut off and was not written: split the spec into smaller files, or raise maxTokens for the profile`);
	}
	const code = stripFences(r.text);
	try {
		await mkdir(dirname(out), { recursive: true });
		await writeFile(out, code, { encoding: "utf8", flag: p.overwrite ? "w" : "wx" });
	} catch (e) {
		throw new Error(`junior: could not write ${rel} (${(e as { code?: string })?.code ?? "error"}). Write the file yourself.`);
	}
	const lines = code.split("\n").length - 1;
	env.record({ tokens: tokensOf(code.length), kind: "write", model: r.model, files: files.length, ...costOf(r) });
	return `junior: wrote ${rel} (${lines} lines, ${Buffer.byteLength(code)} bytes) with ${r.model}. The code did not enter your context: read it with read offset/limit to review or adjust it.`;
}
