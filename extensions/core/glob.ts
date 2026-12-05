/** Small glob expansion for bulk_read: `src/**\/*.ts`, `*.{ts,tsx}`, a directory. No dependency, no shell. */
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const fwd = (p: string): string => p.replace(/\\/g, "/");

export const isGlob = (s: string): boolean => /[*?{]/.test(s);

const SKIP = new Set(["node_modules", ".git", "target", "dist", "build", ".next", "coverage", ".venv", "__pycache__"]);

/** `**` any depth, `*` within a segment, `?` one char, `{a,b}` alternatives. */
export function globToRegExp(pattern: string): RegExp {
	let out = "";
	let braces = 0;
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i]!;
		if (c === "*") {
			if (pattern[i + 1] === "*") {
				i++;
				if (pattern[i + 1] === "/") {
					i++;
					out += "(?:.*/)?";
				} else out += ".*";
			} else out += "[^/]*";
		} else if (c === "?") out += "[^/]";
		else if (c === "{") {
			braces++;
			out += "(?:";
		} else if (c === "}" && braces > 0) {
			braces--;
			out += ")";
		} else if (c === "," && braces > 0) out += "|";
		else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

/** The directory part before the first glob character: where the walk starts. */
export function staticPrefix(pattern: string): string {
	const segs = pattern.split("/");
	const keep: string[] = [];
	for (const s of segs) {
		if (isGlob(s)) break;
		keep.push(s);
	}
	return keep.join("/") || (pattern.startsWith("/") ? "/" : ".");
}

/** Files under `root` whose full path matches `re`, sorted, at most `limit` (the walk stops there). */
async function walk(root: string, re: RegExp, limit: number): Promise<{ files: string[]; capped: boolean }> {
	const files: string[] = [];
	let capped = false;
	const visit = async (dir: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const e of entries) {
			if (capped) return;
			const full = join(dir, e.name);
			if (e.isDirectory()) {
				if (!SKIP.has(e.name)) await visit(full);
			} else if (e.isFile() && re.test(fwd(full))) {
				if (files.length >= limit) {
					capped = true;
					return;
				}
				files.push(full);
			}
		}
	};
	await visit(root);
	return { files, capped };
}

/** Absolute pattern (already resolved) to absolute file paths. A plain directory means everything under it. */
export async function expandPattern(absPattern: string, limit = 300): Promise<{ files: string[]; capped: boolean }> {
	if (!isGlob(absPattern)) {
		const st = await stat(absPattern).catch(() => undefined);
		if (st?.isDirectory()) return walk(absPattern, /.*/, limit);
		return { files: [], capped: false };
	}
	const pat = fwd(absPattern);
	return walk(staticPrefix(pat), globToRegExp(pat), limit);
}

export async function isDirectory(abs: string): Promise<boolean> {
	return (await stat(abs).catch(() => undefined))?.isDirectory() ?? false;
}
