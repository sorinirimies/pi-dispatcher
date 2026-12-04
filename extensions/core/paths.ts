/** Path handling that mirrors how pi's own tools resolve a path, so the hook and the tools look at the same file. */
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** `@file`, `~/file`, Unicode spaces: normalised the way pi does, then made absolute against `cwd`. */
export function resolvePath(input: string, cwd: string, home: string = homedir()): string {
	let p = input.replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") p = home;
	else if (p.startsWith("~/")) p = join(home, p.slice(2));
	return isAbsolute(p) ? resolve(p) : resolve(cwd, p);
}

/** A path as shown to the agent and the worker: relative, always with forward slashes. */
export const display = (from: string, abs: string): string => relative(from, abs).replace(/\\/g, "/");

/** Is `abs` inside `dir` (or `dir` itself)? */
export function isInside(abs: string, dir: string): boolean {
	const rel = relative(resolve(dir), resolve(abs));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The real location of `abs`: symlinks resolved as far as the path exists (the rest is appended as is). */
export async function realish(abs: string): Promise<string> {
	let head = resolve(abs);
	const tail: string[] = [];
	for (;;) {
		try {
			return join(await realpath(head), ...tail.reverse());
		} catch {
			const parent = dirname(head);
			if (parent === head) return resolve(abs);
			tail.push(basename(head));
			head = parent;
		}
	}
}

/** Minimal glob (`*` = anything but `/`, `**` = anything, `?` = one character) against the path or its basename. */
export function matchesGlob(path: string, patterns: string[]): boolean {
	return patterns.some((pat) => {
		if (pat.length > 256) return false; // absurd pattern: skip it rather than risk slow matching
		const body = pat
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*\*/g, "\u0000")
			.replace(/\*/g, "[^/]*")
			.replace(/\u0000/g, ".*")
			.replace(/\?/g, "[^/]");
		const re = new RegExp(`^${body}$`);
		return re.test(path) || re.test(basename(path));
	});
}
