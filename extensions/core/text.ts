/** Small text helpers: fence stripping, token estimates, the refusal check. */

/**
 * Remove a markdown fence the worker wrapped around its answer (```ts … ```), and nothing else:
 * a fence inside the code is part of the code. If prose follows the closing fence it is dropped too. A trailing newline is kept so a file ends cleanly.
 */
export function stripFences(text: string): string {
	const t = text.replace(/\r\n/g, "\n").trim();
	const m = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/.exec(t) ?? /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*(?:\n|$)/.exec(t);
	const body = m ? m[2]! : t;
	return `${body.replace(/\n+$/, "")}\n`;
}

export const CHARS_PER_TOKEN = 3.5;
export const tokensOf = (chars: number): number => Math.max(0, Math.round(chars / CHARS_PER_TOKEN));

/** The first `refuse` pattern the text matches, or undefined. A broken pattern never matches. */
export function refusedBy(text: string, patterns: string[]): string | undefined {
	const head = text.slice(0, 4000); // bounds the cost of a user-supplied pattern
	for (const p of patterns) {
		try {
			if (new RegExp(p, "i").test(head)) return p;
		} catch {
			/* an invalid pattern was already dropped by sanitizeConfig; a stale one never blocks */
		}
	}
	return undefined;
}

export const compactNum = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
