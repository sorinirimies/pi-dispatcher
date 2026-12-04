/** The read guard: should this `read` or `bash cat` be redirected to the worker? Pure decisions plus the file checks. */
import { existsSync } from "node:fs";
import type { Config } from "./config.ts";
import { isSecretPath } from "./deny.ts";
import { countLinesCapped, isBinary } from "./files.ts";
import { matchesGlob, resolvePath } from "./paths.ts";
import { wholeFileReads } from "./shell.ts";

/** Lines counted exactly up to this many beyond the limit; past that the message says "over N". */
const HEADROOM = 10_000;

export const blockReason = (shown: string, size: string, minLines: number): string =>
	`"${shown}" has ${size} (over minLines=${minLines}). Reading it whole puts all of it in your context. ` +
	`To understand or summarise it: call bulk_read({files: ["${shown}"], question: "..."}): a cheaper worker model reads it and only its answer comes back. ` +
	`To edit it: read just the section you need with read offset/limit (or find it with rg / codegraph_search). ` +
	`Do not delegate debugging or design questions. To read the whole file anyway, ask the user to run /dispatcher allow ${shown}.`;

/** A reason to block reading `raw` whole, or undefined to let it through. Never throws: a bug here must not stop real work. */
export async function checkFile(raw: string, cwd: string, config: Config, allowed: Set<string>, home?: string): Promise<{ reason: string; lines: number } | undefined> {
	try {
		const abs = resolvePath(raw, cwd, home);
		if (allowed.has(abs) || !existsSync(abs)) return undefined;
		// A secret never goes to a worker, so there is nothing to redirect to: leave it to the normal read.
		if (isSecretPath(abs, config.deny) || matchesGlob(raw, config.deny)) return undefined;
		if (await isBinary(abs)) return undefined;
		const c = await countLinesCapped(abs, config.minLines + HEADROOM);
		if (c.lines <= config.minLines) return undefined;
		return { reason: blockReason(raw, c.capped ? `over ${c.lines} lines` : `${c.lines} lines`, config.minLines), lines: c.lines };
	} catch {
		return undefined;
	}
}

/** The reason to block a tool call, or undefined. `read` with offset/limit is a targeted read and always passes. */
export async function checkToolCall(toolName: string, input: Record<string, unknown> | undefined, cwd: string, config: Config, allowed: Set<string>, home?: string): Promise<string | undefined> {
	if (toolName === "read") {
		const raw = input?.path;
		if (typeof raw !== "string" || raw === "") return undefined;
		if (typeof input?.limit === "number" || typeof input?.offset === "number") return undefined;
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
