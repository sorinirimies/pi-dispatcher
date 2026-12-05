/**
 * Zero-token check of the worker's `path:line` citations against the files it was given.
 * A citation whose line does not hold the quoted identifier is moved to the nearest line that does, or flagged.
 * The agent then trusts the references and reads tight ranges instead of re-reading files.
 */

export interface Source {
	/** Path as shown to the worker (may carry a `:from-to` range label). */
	rel: string;
	/** The whole file. */
	text: string;
}

export interface CitationReport {
	text: string;
	checked: number;
	fixed: number;
	unverified: number;
}

const REF = /([\w@./-]+\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?/g;
const WINDOW = 25;

const baseOf = (rel: string): string => rel.replace(/:\d+-\d+$/, "");

/** First identifier of each backticked span on the line, minus the citation itself. */
function tokensOf(line: string): string[] {
	const out: string[] = [];
	for (const m of line.matchAll(/`([^`]+)`/g)) {
		if (/:\d+/.test(m[1]!) && m[1]!.match(REF)) continue;
		const id = /[A-Za-z_$][\w$]{1,}/.exec(m[1]!)?.[0];
		if (id) out.push(id);
	}
	return out;
}

function findSource(path: string, sources: Source[]): { lines: string[] } | undefined {
	const hit = sources.find((s) => baseOf(s.rel) === path) ?? sources.find((s) => baseOf(s.rel).endsWith(`/${path}`) || path.endsWith(`/${baseOf(s.rel)}`));
	return hit ? { lines: hit.text.replace(/\n$/, "").split("\n") } : undefined;
}

export function checkCitations(answer: string, sources: Source[]): CitationReport {
	let checked = 0;
	let fixed = 0;
	let unverified = 0;
	const text = answer
		.split("\n")
		.map((line) => {
			const tokens = tokensOf(line);
			return line.replace(REF, (whole, path: string, a: string, b?: string) => {
				const src = findSource(path, sources);
				if (!src) return whole; // not one of the files sent (a URL, a version number): not ours to judge
				checked++;
				const from = Number(a);
				const to = b ? Number(b) : from;
				if (from < 1 || to > src.lines.length || to < from) {
					unverified++;
					return `${whole} (⚠ outside the file, ${src.lines.length} lines)`;
				}
				if (tokens.length === 0) return whole; // bounds are all we can check
				const has = (i: number) => tokens.some((t) => src.lines[i - 1]!.includes(t));
				for (let i = from; i <= to; i++) if (has(i)) return whole;
				// Not there: the nearest line holding one of the identifiers, searched outward.
				for (let d = 1; d <= WINDOW; d++) {
					for (const i of [from - d, from + d]) {
						if (i >= 1 && i <= src.lines.length && has(i)) {
							fixed++;
							const shift = i - from;
							return `${path}:${from + shift}${b ? `-${to + shift}` : ""}`;
						}
					}
				}
				unverified++;
				return `${whole} (⚠ unverified)`;
			});
		})
		.join("\n");
	return { text, checked, fixed, unverified };
}

export const citationNote = (r: CitationReport): string =>
	r.checked === 0 ? "" : ` Citations checked locally: ${r.checked}${r.fixed ? `, ${r.fixed} line number${r.fixed === 1 ? "" : "s"} corrected` : ""}${r.unverified ? `, ${r.unverified} marked ⚠ (read that range yourself)` : ""}${!r.fixed && !r.unverified ? ", all fine" : ""}.`;
