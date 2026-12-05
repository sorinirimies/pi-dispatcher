/**
 * Benchmark of the worker models and of the savings features, on generated fixtures with known answers.
 * `lib.ts` is pure (tested offline with a fake registry); `main.ts` runs it against the real models: `just bench`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Config, READER, sanitizeConfig } from "../extensions/core/config.ts";
import { checkToolCall } from "../extensions/core/guard.ts";
import { type Registry } from "../extensions/core/worker.ts";
import { tokensOf } from "../extensions/core/text.ts";
import { bulkRead, type Env } from "../extensions/tools/delegate.ts";

export interface Fixture {
	dir: string;
	/** module file name -> its functions with the 1-based line of each definition */
	modules: Record<string, { name: string; line: number }[]>;
}

const VERBS = ["handle", "build", "parse", "render", "merge", "split", "load", "store"];
const NOUNS = ["Invoice", "Ticket", "Order", "Session", "Report", "Ledger", "Profile", "Queue"];

/** Six modules of about 300 lines, each with 20 uniquely named functions of 14 lines. Deterministic. */
export function makeFixture(dir: string, modules = 6, perModule = 20): Fixture {
	mkdirSync(dir, { recursive: true });
	const out: Fixture["modules"] = {};
	for (let m = 0; m < modules; m++) {
		const lines: string[] = [`// module ${m}: generated for the junior benchmark`, ""];
		const fns: { name: string; line: number }[] = [];
		for (let k = 0; k < perModule; k++) {
			const name = `${VERBS[(m + k) % VERBS.length]}${NOUNS[(m * 3 + k) % NOUNS.length]}M${m}K${k}`;
			fns.push({ name, line: lines.length + 1 });
			lines.push(`export function ${name}(input: number): number {`);
			for (let i = 0; i < 11; i++) lines.push(`\tconst step${i} = input * ${i + m + k} + ${k};`);
			lines.push(`\treturn step10;`, `}`, "");
		}
		const file = `mod${m}.ts`;
		writeFileSync(join(dir, file), lines.join("\n") + "\n");
		out[file] = fns;
	}
	return { dir, modules: out };
}

export interface Case {
	id: string;
	files: string[];
	questions: string[];
	/** Each must be cited as `file:line` (line exact) in the answer. */
	cites: { file: string; line: number }[];
	/** Each must appear in the answer. */
	mentions: string[];
}

export function makeCases(fx: Fixture): Case[] {
	const files = Object.keys(fx.modules);
	const pick = (m: number, k: number) => ({ file: files[m]!, ...fx.modules[files[m]!]![k]! });
	const cases: Case[] = [];
	for (const [m, k] of [[0, 3], [2, 11], [4, 17]] as const) {
		const t = pick(m, k);
		cases.push({ id: `locate-${t.name}`, files: [t.file], questions: [`On which line is \`${t.name}\` defined? Cite it as path:line.`], cites: [{ file: t.file, line: t.line }], mentions: [] });
	}
	const list = fx.modules[files[1]!]!.slice(0, 6);
	cases.push({ id: "list-exports", files: [files[1]!], questions: ["List the first six exported functions, names only."], cites: [], mentions: list.map((f) => f.name) });
	const t = [pick(1, 5), pick(3, 8), pick(5, 2)];
	cases.push({ id: "three-questions-two-files", files: [...new Set(t.map((x) => x.file))], questions: t.map((x) => `Where is \`${x.name}\` defined? Cite path:line.`), cites: t.map((x) => ({ file: x.file, line: x.line })), mentions: [] });
	return cases;
}

export interface Score {
	/** 0..1: the share of required citations and mentions found. */
	score: number;
	/** Citations the junior's own check had to move or flag. */
	corrected: number;
}

export function scoreAnswer(c: Case, answer: string): Score {
	const body = answer.split("\n[junior:")[0] ?? answer;
	let hit = 0;
	for (const cite of c.cites) {
		const re = new RegExp(`${cite.file.replace(/\./g, "\\.")}:(\\d+)(?:-(\\d+))?(?![\\w])`, "g");
		for (const m of body.matchAll(re)) {
			const from = Number(m[1]);
			const to = m[2] ? Number(m[2]) : from;
			if (cite.line >= from && cite.line <= to) {
				hit++;
				break;
			}
		}
	}
	for (const s of c.mentions) if (body.includes(s)) hit++;
	const total = c.cites.length + c.mentions.length;
	const corrected = Number(/(\d+) line numbers? corrected/.exec(answer)?.[1] ?? 0) + Number(/(\d+) marked ⚠/.exec(answer)?.[1] ?? 0);
	return { score: total === 0 ? 1 : hit / total, corrected };
}

export interface ModelRow {
	model: string;
	cases: number;
	score: number;
	corrected: number;
	failures: number;
	avgMs: number;
	workerIn: number;
	workerOut: number;
	usd: number;
	tokensKeptOut: number;
}

/** Run every case against one worker model (with an optional fallback). */
export async function benchModel(registry: Registry, fx: Fixture, model: string, fallback = "", base?: Partial<Config>): Promise<ModelRow> {
	const config = sanitizeConfig({ ...base, profiles: { [READER]: { model, fallback, timeoutMs: 120_000, maxTokens: 2000 } } });
	let score = 0;
	let corrected = 0;
	let failures = 0;
	let ms = 0;
	const row: ModelRow = { model, cases: 0, score: 0, corrected: 0, failures: 0, avgMs: 0, workerIn: 0, workerOut: 0, usd: 0, tokensKeptOut: 0 };
	for (const c of makeCases(fx)) {
		const env: Env = {
			cwd: fx.dir,
			config,
			registry,
			cache: new Map(),
			failed: () => failures++,
			record: (s) => {
				row.workerIn += s.workerIn ?? 0;
				row.workerOut += s.workerOut ?? 0;
				row.usd += s.workerUsd ?? 0;
				row.tokensKeptOut += s.tokens;
			},
		};
		const t0 = Date.now();
		row.cases++;
		try {
			const answer = await bulkRead(env, { files: c.files, questions: c.questions });
			const s = scoreAnswer(c, answer);
			score += s.score;
			corrected += s.corrected;
		} catch {
			failures++;
		}
		ms += Date.now() - t0;
	}
	return { ...row, score: row.cases ? score / row.cases : 0, corrected, failures, avgMs: row.cases ? ms / row.cases : 0 };
}

export interface FeatureRow {
	feature: string;
	without: string;
	with: string;
}

/** Savings of the features that need no model: guard budget, bytes, ranges, grep, cache. Deterministic. */
export async function benchFeatures(registry: Registry, fx: Fixture, model: string): Promise<FeatureRow[]> {
	const rows: FeatureRow[] = [];
	const config = sanitizeConfig({ profiles: { [READER]: { model } } });
	const files = Object.keys(fx.modules);
	const lineCount = 14 * 20 + 2;

	// Per-prompt budget: five 300-line files read one by one pass minLines; the budget stops them.
	const budget = { lines: 0, files: [] as string[] };
	let passed = 0;
	for (const f of files.slice(0, 5)) if (!(await checkToolCall("read", { path: f }, fx.dir, config, new Set(), undefined, budget))) passed++;
	rows.push({ feature: `budget: ${files.slice(0, 5).length} files × ${lineCount} lines read whole`, without: `${5 * lineCount} lines in context`, with: `${passed * lineCount} lines (the rest go through bulk_read)` });

	const env = (cache?: Map<string, string>): { e: Env; sent: () => number } => {
		let sent = 0;
		const wrapped: Registry = {
			find: (p, i) => registry.find(p, i),
			hasConfiguredAuth: (m) => registry.hasConfiguredAuth(m),
			getAvailable: () => registry.getAvailable(),
			streamSimple: (m: any, c: any, o: any) => ((sent += c.messages[0].content.length), registry.streamSimple(m, c, o)),
		};
		return { e: { cwd: fx.dir, config, registry: wrapped, cache, record() {}, failed() {} }, sent: () => sent };
	};
	const whole = env();
	await bulkRead(whole.e, { files: [files[0]!], question: "How many functions are exported?" });
	const range = env();
	await bulkRead(range.e, { files: [`${files[0]}:1-30`], question: "How many functions are exported?" });
	rows.push({ feature: "line range path:1-30", without: `${tokensOf(whole.sent())} tokens to the worker`, with: `${tokensOf(range.sent())} tokens` });
	const gr = env();
	await bulkRead(gr.e, { files: [files[0]!], question: "Where is it?", grep: Object.values(fx.modules)[0]![5]!.name, context: 3 });
	rows.push({ feature: "grep with context", without: `${tokensOf(whole.sent())} tokens to the worker`, with: `${tokensOf(gr.sent())} tokens` });

	const cached = env(new Map());
	const t0 = Date.now();
	await bulkRead(cached.e, { files: [files[0]!], question: "How many functions are exported?" });
	const first = Date.now() - t0;
	const before = cached.sent();
	const t1 = Date.now();
	await bulkRead(cached.e, { files: [files[0]!], question: "How many functions are exported?" });
	rows.push({ feature: "answer cache (same question twice)", without: `${first} ms, ${tokensOf(before)} tokens again`, with: `${Date.now() - t1} ms, ${tokensOf(cached.sent() - before)} tokens` });

	const multi = env();
	await bulkRead(multi.e, { files: [files[0]!], questions: ["q one?", "q two?", "q three?"] });
	const three = env();
	for (const q of ["q one?", "q two?", "q three?"]) await bulkRead(three.e, { files: [files[0]!], question: q });
	rows.push({ feature: "3 questions in one call", without: `${tokensOf(three.sent())} tokens (3 calls)`, with: `${tokensOf(multi.sent())} tokens (1 call)` });
	return rows;
}

export function formatReport(models: ModelRow[], features: FeatureRow[]): string {
	const pct = (n: number) => `${Math.round(n * 100)}%`;
	const pad = (s: string, n: number) => s.padEnd(n);
	const lines = ["", "Worker models (same cases, same files):", `${pad("model", 38)} ${pad("score", 6)} ${pad("fixed", 6)} ${pad("fail", 5)} ${pad("avg", 8)} ${pad("tok in/out", 14)} ${pad("cost", 9)} kept out`];
	for (const m of models) lines.push(`${pad(m.model, 38)} ${pad(pct(m.score), 6)} ${pad(String(m.corrected), 6)} ${pad(String(m.failures), 5)} ${pad(`${Math.round(m.avgMs)} ms`, 8)} ${pad(`${m.workerIn}/${m.workerOut}`, 14)} ${pad(`$${m.usd.toFixed(4)}`, 9)} ~${m.tokensKeptOut} tok`);
	lines.push("", "score: required citations and names found. fixed: citations the local check had to move or flag (lower = the worker cites better).", "", "Features (no model quality involved):");
	for (const f of features) lines.push(`  ${f.feature}\n    without: ${f.without}\n    with:    ${f.with}`);
	return lines.join("\n");
}
