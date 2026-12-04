/**
 * <agent dir>/dispatcher-savings.jsonl: one JSON line per delegation, `{"ts","tokens","kind","model",...}`.
 * pi-tokenburn reads `ts` and `tokens` (tokens that never entered the main model's context).
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agentDir } from "./config.ts";
import { compactNum } from "./text.ts";

export const savingsLogPath = (dir: string = agentDir()): string => join(dir, "dispatcher-savings.jsonl");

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
	calls: number;
	tokens: number;
	failed: number;
	/** Dollars the workers cost. */
	usd: number;
}
export const emptyStats = (): Stats => ({ calls: 0, tokens: 0, failed: 0, usd: 0 });

export const formatUsd = (usd: number): string => `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;

export const summarize = (s: Stats): string => (s.calls === 0 && s.failed === 0 ? "no delegations yet" : `${s.calls} delegations · ~${compactNum(s.tokens)} tokens kept out of context${s.usd > 0 ? ` · workers cost ${formatUsd(s.usd)}` : ""}${s.failed ? ` · ${s.failed} failed` : ""}`);
