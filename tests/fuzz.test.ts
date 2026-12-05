// Randomised robustness tests ("fuzzing" without extra dependencies).
//
// The generator is seeded, so a failure prints a seed that reproduces it exactly:
//
//   FUZZ_SEED=12345 bun test tests/fuzz.test.ts --config=bunfig.fuzz.toml
//   FUZZ_ITERS=200000 bun test tests/fuzz.test.ts --config=bunfig.fuzz.toml   (the nightly workflow)
//
// One property per parser or pure function: assert what must ALWAYS hold, not one example.
import { describe, expect, it } from "bun:test";
import { parseCommand } from "../extensions/command/parse.ts";
import { compactConfig, sanitizeConfig } from "../extensions/core/config.ts";
import { isSecretPath } from "../extensions/core/deny.ts";
import { matchesGlob } from "../extensions/core/paths.ts";
import { wholeFileReads } from "../extensions/core/shell.ts";
import { refusedBy, stripFences } from "../extensions/core/text.ts";
import { numbered } from "../extensions/tools/delegate.ts";

const ITERS = Number(process.env.FUZZ_ITERS ?? 400);
const SEED = Number(process.env.FUZZ_SEED ?? Math.floor(Math.random() * 2 ** 31));

/** mulberry32: small, fast, seedable. */
function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Printable ASCII, mostly; sometimes control characters and lone surrogates. */
function text(r: () => number, max = 24): string {
	const len = Math.floor(r() * max);
	let s = "";
	for (let i = 0; i < len; i++) s += String.fromCharCode(r() < 0.8 ? 32 + Math.floor(r() * 95) : Math.floor(r() * 0xd800));
	return s;
}

/** Run `fn` ITERS times; on failure say which iteration and how to reproduce it. */
function fuzz(name: string, fn: (r: () => number) => void, iters = ITERS) {
	it(`${name} (seed ${SEED}, ${iters} runs)`, () => {
		const r = rng(SEED);
		for (let i = 0; i < iters; i++) {
			try {
				fn(r);
			} catch (e) {
				throw new Error(`iteration ${i}, reproduce with FUZZ_SEED=${SEED}: ${(e as Error).message}`);
			}
		}
	});
}

describe("fuzz", () => {
	fuzz("parseCommand never throws and always returns a known kind", (r) => {
		const kind = parseCommand(text(r, 40)).kind;
		expect(["status", "on", "off", "min", "models", "help", "model", "set", "reset", "quiet", "check", "savings", "profile", "test", "allow", "invalid"]).toContain(kind);
	});

	fuzz("sanitizeConfig turns any JSON into a valid config", (r) => {
		const junk = (): unknown => (r() < 0.3 ? text(r) : r() < 0.5 ? r() * 1e7 - 300 : r() < 0.7 ? [text(r), 3] : { kind: text(r), model: text(r), temperature: r() * 9 });
		const raw = r() < 0.2 ? text(r) : { enabled: junk(), minLines: junk(), maxFiles: junk(), refuse: junk(), deny: junk(), profiles: { [text(r, 8)]: junk(), "bulk-reader": junk() } };
		const c = sanitizeConfig(raw);
		expect(typeof c.enabled).toBe("boolean");
		expect(Number.isInteger(c.minLines) && c.minLines >= 20 && c.minLines <= 100000).toBe(true);
		expect(Number.isInteger(c.maxFiles) && c.maxFiles >= 1).toBe(true);
		for (const p of Object.values(c.profiles)) {
			expect(["read", "write"]).toContain(p.kind);
			expect(p.model === "" || /^[^/\s]+\/\S+$/.test(p.model)).toBe(true);
			expect(p.temperature >= 0 && p.temperature <= 2 && p.timeoutMs >= 1000 && p.instructions.length > 0).toBe(true);
		}
		for (const re of c.refuse) new RegExp(re, "i");
	});

	fuzz("a saved config reads back unchanged", (r) => {
		const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
		const profile = () => ({ kind: pick(["read", "write"]), model: pick(["", "p/m", "ollama/q:latest"]), temperature: Math.round(r() * 20) / 10, reasoning: pick(["off", "minimal", "high"]), maxTokens: 256 + Math.floor(r() * 9000), instructions: pick(["", "Mine.", text(r, 20)]) });
		const c = sanitizeConfig({ enabled: r() < 0.5, minLines: 20 + Math.floor(r() * 900), deny: r() < 0.5 ? ["*.x"] : [], refuse: r() < 0.3 ? ["abc"] : undefined, profiles: { "bulk-reader": profile(), [pick(["docs", "code-writer", "x1"])]: profile() } });
		expect(sanitizeConfig(JSON.parse(JSON.stringify(compactConfig(c))))).toEqual(c);
	});

	fuzz("numbered keeps every line and its order", (r) => {
		const src = text(r, 80);
		const lines = numbered(src).split("\n");
		expect(lines.map((l) => l.slice(l.indexOf("\t") + 1)).join("\n")).toBe(src.replace(/\n$/, ""));
		lines.forEach((l, i) => expect(l.startsWith(`${i + 1}\t`)).toBe(true));
	});

	fuzz("stripFences never throws, always ends in exactly one newline", (r) => {
		const body = text(r, 60).replace(/\n+$/, "");
		const wrapped = r() < 0.5 ? `\`\`\`${text(r, 6).replace(/\n/g, "")}\n${body}\n\`\`\`` : body;
		const out = stripFences(wrapped);
		expect(out.endsWith("\n")).toBe(true);
		expect(out.endsWith("\n\n")).toBe(false);
	});

	fuzz("wholeFileReads never throws and only returns non-empty lists", (r) => {
		const cmd = r() < 0.5 ? `cat ${text(r, 20)}` : text(r, 40);
		const files = wholeFileReads(cmd);
		if (files !== null) expect(files.length).toBeGreaterThan(0);
	});

	fuzz("path matching never throws; a secret check is stable", (r) => {
		const p = text(r, 30);
		expect(typeof matchesGlob(p, [text(r, 10), "*.ts"])).toBe("boolean");
		expect(isSecretPath(p)).toBe(isSecretPath(p));
		expect(isSecretPath(".env")).toBe(true);
	});

	fuzz("refusedBy never throws on any pattern", (r) => {
		const out = refusedBy(text(r, 30), [text(r, 8), "debug"]);
		expect(out === undefined || typeof out === "string").toBe(true);
	});
});
