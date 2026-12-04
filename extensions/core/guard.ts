/** The read guard: should this `read` or `bash cat` be redirected to the worker? Pure decisions plus the file checks. */
import { existsSync } from "node:fs";
import type { Config } from "./config.ts";
import { isSecretPath } from "./deny.ts";
import { BYTES_PER_CHAR, countLinesCapped, fileSize, isBinary } from "./files.ts";
import { matchesGlob, resolvePath } from "./paths.ts";
import { wholeFileReads } from "./shell.ts";

/** Lines counted exactly up to this many beyond the limit; past that the message says "over N". */
const HEADROOM = 10_000;

export const blockReason = (shown: string, size: string, minLines: number): string =>
	`"${shown}" has ${size} (over minLines=${minLines}). Reading it whole puts all of it in your context. ` +
	`To understand or summarise it: call bulk_read({files: ["${shown}"], question: "..."}): a cheaper worker model reads it and only its answer comes back. ` +
	`To edit it: read just the section you need with read offset/limit, at most ${minLines} lines (or find it with rg / codegraph_search). ` +
	`Do not delegate debugging or design questions. To read the whole file anyway, ask the user to run /dispatcher allow ${shown}.`;

/** For a file bulk_read would refuse as well: the only cheap way in is a search and a slice. */
export const tooLargeReason = (shown: string, size: string, minLines: number): string =>
	`"${shown}" has ${size} (over minLines=${minLines}) and is too large for the worker model as well. Do not read it whole: ` +
	`find the part you need with rg / codegraph_search, then read it with read offset/limit, at most ${minLines} lines. ` +
	`To read the whole file anyway, ask the user to run /dispatcher allow ${shown}.`;

/** A reason to block reading `raw` whole, or undefined to let it through. Never throws: a bug here must not stop real work. */
export async function checkFile(raw: string, cwd: string, config: Config, allowed: Set<string>, home?: string): Promise<{ reason: string; lines: number } | undefined> {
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
		if (c.lines <= config.minLines) return undefined;
		const size = c.capped ? `over ${c.lines} lines` : `${c.lines} lines`;
		const reason = bytes > config.maxInputChars * BYTES_PER_CHAR ? tooLargeReason(raw, size, config.minLines) : blockReason(raw, size, config.minLines);
		return { reason, lines: c.lines };
	} catch {
		return undefined;
	}
}

/** The reason to block a tool call, or undefined. `read` with offset/limit is a targeted read and always passes. */
export async function checkToolCall(toolName: string, input: Record<string, unknown> | undefined, cwd: string, config: Config, allowed: Set<string>, home?: string): Promise<string | undefined> {
	if (toolName === "read") {
		const raw = input?.path;
		if (typeof raw !== "string" || raw === "") return undefined;
		// A slice is a targeted read, unless its limit is itself over the threshold: limit=100000 is a whole read.
		const limit = input?.limit;
		const slice = typeof limit === "number" ? limit <= config.minLines : typeof input?.offset === "number";
		if (slice) return undefined;
		return (await checkFile(raw, cwd, config, allowed, home))?.reason;
	}
	if (toolName === "bash") {
		const command = input?.command;
		if (typeof command !== "string") return undefined;
		for (const f of wholeFileReads(command) ?? []) {
			const hit = await checkFile(f, cwd, config, allowed, home);
			if (hit) return hit.reason;
		}
	}
	return undefined;
}
