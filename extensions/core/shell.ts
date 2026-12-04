/**
 * Which files does a bash command read whole? Only the plain forms: `cat a b`, `less f`, `more f`, `bat f`.
 * Anything piped, chained, redirected or substituted passes (`cat f | grep x` is a targeted read), and so do
 * `head` and `tail`, which read ten lines unless told otherwise.
 */

const WHOLE_FILE_READERS = new Set(["cat", "less", "more", "bat"]);

/** Split on whitespace, honouring simple quotes; undefined when a quote is left open. */
export function tokenize(command: string): string[] | undefined {
	const out: string[] = [];
	let cur = "";
	let quote: string | undefined;
	let any = false;
	for (const ch of command) {
		if (quote) {
			if (ch === quote) quote = undefined;
			else cur += ch;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			any = true;
		} else if (/\s/.test(ch)) {
			if (cur || any) out.push(cur);
			cur = "";
			any = false;
		} else cur += ch;
	}
	if (quote) return undefined;
	if (cur || any) out.push(cur);
	return out;
}

/** The files `command` would read whole, or null when it is anything else. */
export function wholeFileReads(command: string): string[] | null {
	if (/[|;&<>`$()\n]/.test(command)) return null;
	const all = tokenize(command.trim());
	const hash = all?.findIndex((t) => t.startsWith("#")) ?? -1;
	const tokens = hash >= 0 ? all!.slice(0, hash) : all;
	if (!tokens || tokens.length < 2 || !WHOLE_FILE_READERS.has(tokens[0]!)) return null;
	// `bat -r 1:5 f` and `bat --line-range=1:5 f` read a slice, like read with offset/limit.
	if (tokens[0] === "bat" && tokens.some((t) => t === "-r" || t.startsWith("--line-range"))) return null;
	const files: string[] = [];
	let flags = true;
	for (const t of tokens.slice(1)) {
		if (flags && t === "--") flags = false;
		else if (flags && (t.startsWith("-") || t.startsWith("+")) && t !== "-") continue;
		else files.push(t);
	}
	return files.length > 0 ? files : null;
}
