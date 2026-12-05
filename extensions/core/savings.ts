/**
 * <agent dir>/junior-savings.jsonl: one JSON line per delegation, `{"ts","tokens","kind","model",...}`.
 * pi-tokenburn reads `ts` and `tokens` (tokens that never entered the main model's context).
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentDir } from "./config.ts";
import { compactNum } from "./text.ts";

export const savingsLogPath = (dir: string = agentDir()): string => join(dir, "junior-savings.jsonl");

export interface Saving {
	ts: string;
	/** Tokens kept out of the main model's context (net of what it reads back). */
	tokens: number;
	kind: "read" | "write";
	model: string;
	files: number;
	/** What the worker itself used, for cost accounting. */
	workerIn: number;
	workerOut: number;
	/** What the worker call cost in dollars, when the provider prices it (0 for local models). */
	workerUsd?: number;
	session?: string;
}

export async function appendSaving(s: Saving, path = savingsLogPath()): Promise<void> {
	try {
		await mkdir(dirname(path), { recursive: true });
		await appendFile(path, `${JSON.stringify(s)}\n`, "utf8");
	} catch {
		/* a log that cannot be written must never fail a delegation */
	}
}

export async function readSavings(path = savingsLogPath()): Promise<Saving[]> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return [];
	}
	const out: Saving[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const s = JSON.parse(line) as Saving;
			if (typeof s.tokens === "number" && Number.isFinite(s.tokens)) out.push(s);
		} catch {
			/* a torn line */
		}
	}
	return out;
}

export interface Stats {
	/** Full reads sent to bulk_read by the guard. */
	redirects: number;
	calls: number;
	tokens: number;
	failed: number;
	/** Dollars the workers cost. */
	usd: number;
}
export const emptyStats = (): Stats => ({ redirects: 0, calls: 0, tokens: 0, failed: 0, usd: 0 });

export const formatUsd = (usd: number): string => `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;

export const summarize = (s: Stats): string => (s.calls === 0 && s.failed === 0 && s.redirects === 0 ? "no delegations yet" : `${s.calls} delegations · ~${compactNum(s.tokens)} tokens kept out of context${s.usd > 0 ? ` · workers cost ${formatUsd(s.usd)}` : ""}${s.failed ? ` · ${s.failed} failed` : ""}${s.redirects ? ` · ${s.redirects} reads redirected` : ""}`);

const day = (ts: string): string => (ts || "").slice(0, 10) || "unknown";

/** A readable breakdown of the log: by model (what each earns and costs), by kind and by day (last 7). */
export function savingsReport(log: Saving[]): string {
	if (log.length === 0) return "junior: no delegations logged yet";
	const group = (key: (s: Saving) => string) => {
		const m = new Map<string, { n: number; tokens: number; usd: number }>();
		for (const s of log) {
			const g = m.get(key(s)) ?? { n: 0, tokens: 0, usd: 0 };
			g.n++;
			g.tokens += s.tokens;
			g.usd += s.workerUsd ?? 0;
			m.set(key(s), g);
		}
		return [...m.entries()];
	};
	const line = (name: string, g: { n: number; tokens: number; usd: number }) =>
		`  ${name}: ${g.n} × · ~${compactNum(g.tokens)} tokens kept out${g.usd > 0 ? ` · cost ${formatUsd(g.usd)}` : ""}`;
	const total = log.reduce((a, s) => a + s.tokens, 0);
	const usd = log.reduce((a, s) => a + (s.workerUsd ?? 0), 0);
	return [
		`junior savings: ${log.length} delegations · ~${compactNum(total)} tokens kept out of context${usd > 0 ? ` · workers cost ${formatUsd(usd)}` : ""}`,
		"by model:",
		...group((s) => s.model || "unknown").sort((a, b) => b[1].tokens - a[1].tokens).map(([k, g]) => line(k, g)),
		"by kind:",
		...group((s) => (s.kind === "write" ? "write (code_write)" : "read (bulk_read)")).map(([k, g]) => line(k, g)),
		"by day (latest 7):",
		...group((s) => day(s.ts)).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 7).map(([k, g]) => line(k, g)),
	].join("\n");
}
