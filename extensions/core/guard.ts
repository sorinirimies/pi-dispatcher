/** The read guard: should this `read` or `bash cat` be redirected to the worker? Pure decisions plus the file checks. */
import { existsSync } from "node:fs";
import type { Config } from "./config.ts";
import { isSecretPath } from "./deny.ts";
import { BYTES_PER_CHAR, countLinesCapped, fileSize, isBinary } from "./files.ts";
import { matchesGlob, resolvePath } from "./paths.ts";
import { wholeFileReads } from "./shell.ts";

/** Lines counted exactly up to this many beyond the limit; past that the message says "over N". */
const HEADROOM = 10_000;

/** Whole-file reads of one prompt: lines so far and which files. Reset when a new prompt starts. */
export interface Budget {
	lines: number;
	files: string[];
}

export const budgetReason = (shown: string, lines: number, b: Budget, limit: number): string =>
	`Whole-file reads this prompt are at ${b.lines} lines (${b.files.join(", ")}); "${shown}" (${lines} lines) would pass the budget of ${limit}. ` +
	`Several medium files fill your context as fast as one big one. Put them in one call: bulk_read({files: [${[...b.files, shown].map((f) => `"${f}"`).join(", ")}], question: "..."}). ` +
	`To edit, read just the section you need with read offset/limit. To read it whole anyway, ask the user to run /junior allow ${shown}.`;

export const blockReason = (shown: string, size: string, minLines: number): string =>
	`"${shown}" has ${size} (over minLines=${minLines}). Reading it whole puts all of it in your context. ` +
	`To understand or summarise it: call bulk_read({files: ["${shown}"], question: "..."}): a cheaper worker model reads it and only its answer comes back. ` +
	`To edit it: read just the section you need with read offset/limit, at most ${minLines} lines (or find it with rg / codegraph_search). ` +
	`Do not delegate debugging or design questions. To read the whole file anyway, ask the user to run /junior allow ${shown}.`;

/** For a file bulk_read would refuse as well: the only cheap way in is a search and a slice. */
export const tooLargeReason = (shown: string, size: string, minLines: number): string =>
	`"${shown}" has ${size} (over minLines=${minLines}) and is too large for the worker model as well. Do not read it whole: ` +
	`find the part you need with rg / codegraph_search, then read it with read offset/limit, at most ${minLines} lines. ` +
	`To read the whole file anyway, ask the user to run /junior allow ${shown}.`;

/** A reason to block reading `raw` whole, or undefined to let it through. Never throws: a bug here must not stop real work. */
export async function checkFile(raw: string, cwd: string, config: Config, allowed: Set<string>, home?: string, budget?: Budget): Promise<{ reason: string; lines: number } | undefined> {
	try {
		const abs = resolvePath(raw, cwd, home);
		if (allowed.has(abs) || !existsSync(abs)) return undefined;
		// Only regular files: /dev/zero, a FIFO or a directory must never be opened for counting (it could run forever).
		const bytes = await fileSize(abs);
		if (bytes === undefined) return undefined;
		// A secret never goes to a worker, so there is nothing to redirect to: leave it to the normal read.
		if (isSecretPath(abs, config.deny) || matchesGlob(raw, config.deny)) return undefined;
		if (await isBinary(abs)) return undefined;
		const c = await countLinesCapped(abs, config.minLines + HEADROOM);
		const bigBytes = bytes > config.minBytes;
		if (c.lines <= config.minLines && !bigBytes) {
			if (budget && !budget.files.includes(raw)) {
				if (budget.lines + c.lines > config.turnBudgetLines && budget.files.length > 0) return { reason: budgetReason(raw, c.lines, budget, config.turnBudgetLines), lines: c.lines };
				budget.lines += c.lines;
				budget.files.push(raw);
			}
			return undefined;
		}
		const size = c.capped ? `over ${c.lines} lines` : bigBytes && c.lines <= config.minLines ? `${c.lines} lines but ${Math.round(bytes / 1000)} KB` : `${c.lines} lines`;
		const reason = bytes > config.maxInputChars * BYTES_PER_CHAR ? tooLargeReason(raw, size, config.minLines) : blockReason(raw, size, config.minLines);
		return { reason, lines: c.lines };
	} catch {
		return undefined;
	}
}

/** The reason to block a tool call, or undefined. `read` with offset/limit is a targeted read and always passes. */
export async function checkToolCall(toolName: string, input: Record<string, unknown> | undefined, cwd: string, config: Config, allowed: Set<string>, home?: string, budget?: Budget): Promise<string | undefined> {
	if (toolName === "read") {
		const raw = input?.path;
		if (typeof raw !== "string" || raw === "") return undefined;
		// A slice is a targeted read, unless its limit is itself over the threshold: limit=100000 is a whole read.
		const limit = input?.limit;
		const slice = typeof limit === "number" ? limit <= config.minLines : typeof input?.offset === "number";
		if (slice) return undefined;
		return (await checkFile(raw, cwd, config, allowed, home, budget))?.reason;
	}
	if (toolName === "bash") {
		const command = input?.command;
		if (typeof command !== "string") return undefined;
		for (const f of wholeFileReads(command) ?? []) {
			const hit = await checkFile(f, cwd, config, allowed, home, budget);
			if (hit) return hit.reason;
		}
	}
	return undefined;
}
