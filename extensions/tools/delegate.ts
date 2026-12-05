/** The two delegating tools, as plain functions: `bulkRead` and `codeWrite`. The extension wires them to pi. */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Config, type Profile, READER, WRITER } from "../core/config.ts";
import { isSecretPath } from "../core/deny.ts";
import { BYTES_PER_CHAR, fileSize, isBinary } from "../core/files.ts";
import { display, isInside, realish, resolvePath } from "../core/paths.ts";
import { type Saving } from "../core/savings.ts";
import { refusedBy, stripFences, tokensOf } from "../core/text.ts";
import { type Registry, runWorker } from "../core/worker.ts";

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
}

/** Validate and read the files a worker may see; collects every problem so one call reports them all. */
async function loadFiles(env: Env, paths: string[], what: string): Promise<{ files: Loaded[]; chars: number }> {
	const problems: string[] = [];
	const files: Loaded[] = [];
	let chars = 0;
	const seen = new Set<string>();
	for (const raw of paths) {
		const abs = resolvePath(raw, env.cwd, env.home);
		if (seen.has(abs)) continue; // the same file twice would be paid for twice
		seen.add(abs);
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
		chars += text.length;
		files.push({ rel: display(env.cwd, abs) || raw, text });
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

const wrap = (files: Loaded[], tag: string, lineNumbers = false): string => files.map((f) => `<${tag} path="${f.rel}">\n${lineNumbers ? numbered(f.text) : f.text}\n</${tag}>`).join("\n");

export async function bulkRead(env: Env, p: { files: string[]; question: string; profile?: string }): Promise<string> {
	if (!env.config.enabled) throw new Error(`${OFF} ${FALLBACK}`);
	const refused = refusedBy(p.question, env.config.refuse);
	if (refused) return REFUSAL("this question");
	const profile = profileOf(env, p.profile, "read", READER);
	if (p.files.length === 0) throw new Error("junior: bulk_read needs at least one file");
	if (p.files.length > env.config.maxFiles) throw new Error(`junior: ${p.files.length} files is over maxFiles=${env.config.maxFiles}: split the job`);
	const { files, chars } = await loadFiles(env, p.files, "bulk_read");
	if (chars + p.question.length > env.config.maxInputChars) {
		throw new Error(`junior: ${chars} characters is over maxInputChars=${env.config.maxInputChars}: split the files over several calls, or ask a narrower question`);
	}
	const r = await withWorking(env, `reading ${files.length} file${files.length === 1 ? "" : "s"}`, profile.model, () => runWorker(env.registry, profile, `${wrap(files, "file", true)}\n<question>\n${p.question}\n</question>`, env.signal));
	if (!r.ok) {
		env.failed();
		throw new Error(`junior: ${r.error}. ${FALLBACK}`);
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
	const r = await withWorking(env, `writing ${rel}`, profile.model, () => runWorker(env.registry, profile, `<spec>\n${p.spec}\n</spec>\n${wrap(files, "reference")}\n<output_path>${rel}</output_path>`, env.signal));
	if (!r.ok) {
		env.failed();
		throw new Error(`junior: ${r.error}. Write the file yourself.`);
	}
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
