// Guard budget and bytes, fallback, grep/range/cache in bulk_read, savings report, new commands.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { completions, parseCommand } from "../extensions/command/parse.ts";
import { DEFAULT_CONFIG, READER, sanitizeConfig, WRITER } from "../extensions/core/config.ts";
import { type Budget, checkToolCall } from "../extensions/core/guard.ts";
import { savingsReport, summarize, emptyStats } from "../extensions/core/savings.ts";
import { runWithFallback } from "../extensions/core/worker.ts";
import { bulkRead, codeWrite, type Env, excerpt, grepExcerpt, splitRange } from "../extensions/tools/delegate.ts";
import { fakeRegistry, tmp } from "./helpers.ts";

const cfg = { ...DEFAULT_CONFIG, minLines: 100, turnBudgetLines: 250, minBytes: 2000 };

describe("guard: bytes and per-prompt budget", () => {
	test("a minified file with few lines is redirected by size", async () => {
		const cwd = tmp();
		await Bun.write(join(cwd, "min.js"), "x".repeat(5000));
		const r = await checkToolCall("read", { path: "min.js" }, cwd, cfg, new Set());
		expect(r).toContain("5 KB");
		await Bun.write(join(cwd, "ok.txt"), "x\n".repeat(5));
		expect(await checkToolCall("read", { path: "ok.txt" }, cwd, cfg, new Set())).toBeUndefined();
	});
	test("medium files pass one by one until the budget is used, then bulk_read lists them", async () => {
		const cwd = tmp();
		for (const n of ["a", "b", "c"]) await Bun.write(join(cwd, `${n}.ts`), "x\n".repeat(90));
		const budget: Budget = { lines: 0, files: [] };
		expect(await checkToolCall("read", { path: "a.ts" }, cwd, cfg, new Set(), undefined, budget)).toBeUndefined();
		expect(await checkToolCall("read", { path: "b.ts" }, cwd, cfg, new Set(), undefined, budget)).toBeUndefined();
		const r = await checkToolCall("read", { path: "c.ts" }, cwd, cfg, new Set(), undefined, budget);
		expect(r).toContain('bulk_read({files: ["a.ts", "b.ts", "c.ts"]');
		expect(budget.files).toEqual(["a.ts", "b.ts"]);
		// the same file read twice counts once
		const again: Budget = { lines: 0, files: [] };
		for (let i = 0; i < 4; i++) expect(await checkToolCall("read", { path: "a.ts" }, cwd, cfg, new Set(), undefined, again)).toBeUndefined();
		expect(again.lines).toBe(90);
		// bash cat counts as well; the first file is always let through
		const fresh: Budget = { lines: 0, files: [] };
		expect(await checkToolCall("bash", { command: "cat a.ts" }, cwd, { ...cfg, turnBudgetLines: 50 }, new Set(), undefined, fresh)).toBeUndefined();
	});
});

/** p/m fails, p/other answers. */
function flaky(failOther = false) {
	const reg = fakeRegistry({ text: "from fallback" });
	const inner = reg.streamSimple.bind(reg);
	reg.streamSimple = (model: any, ctx: any, opts: any) => {
		if (model.id === "m" || failOther) return { result: async () => ({ content: [], stopReason: "error", errorMessage: "down", usage: {} }) };
		return inner(model, ctx, opts);
	};
	return reg;
}

describe("fallback", () => {
	const profile = { ...DEFAULT_CONFIG.profiles[READER]!, model: "p/m", fallback: "p/other" };
	test("the fallback answers when the first model fails", async () => {
		const r = await runWithFallback(flaky(), profile, "q");
		expect(r).toMatchObject({ ok: true, text: "from fallback", model: "p/other", fellBackFrom: "p/m" });
	});
	test("both failing reports both; no fallback or a cancel does not retry", async () => {
		const both = await runWithFallback(flaky(true), profile, "q");
		expect(both).toMatchObject({ ok: false, error: expect.stringContaining("fallback: ") });
		expect(await runWithFallback(flaky(), { ...profile, fallback: "" }, "q")).toMatchObject({ ok: false });
		expect(await runWithFallback(flaky(), { ...profile, fallback: "p/m" }, "q")).toMatchObject({ ok: false });
		const ac = new AbortController();
		ac.abort();
		expect(await runWithFallback(flaky(), profile, "q", ac.signal)).toMatchObject({ ok: false, error: "cancelled" });
	});
	test("bulk_read and code_write tell the user about a fallback", async () => {
		const cwd = tmp();
		await Bun.write(join(cwd, "a.ts"), "export const a = 1;\n".repeat(10));
		const config = sanitizeConfig({ profiles: { [READER]: { model: "p/m", fallback: "p/other" }, [WRITER]: { model: "p/m", fallback: "p/other" } } });
		const told: string[] = [];
		const e: Env = { cwd, config, registry: flaky(), record() {}, failed() {}, fellBack: (f, t) => told.push(`${f}>${t}`) };
		expect(await bulkRead(e, { files: ["a.ts"], question: "what?" })).toContain("from fallback");
		await codeWrite(e, { spec: "copy", reference: ["a.ts"], outPath: "b.ts" });
		expect(told).toEqual(["p/m>p/other", "p/m>p/other"]);
	});
});

describe("bulk_read: ranges, grep and cache", () => {
	const lines = Array.from({ length: 40 }, (_, i) => (i === 19 ? "needle here" : `line ${i + 1}`)).join("\n") + "\n";
	function setup(reply = { text: "- ok" }) {
		const cwd = tmp();
		const registry = fakeRegistry(reply);
		const config = sanitizeConfig({ profiles: { [READER]: { model: "p/m" } } });
		const rec: any[] = [];
		const e: Env = { cwd, config, registry, record: (s) => rec.push(s), failed() {}, cache: new Map() };
		return { e, cwd, registry, rec };
	}
	test("helpers", () => {
		expect(splitRange("a/b.ts:10-20")).toEqual({ path: "a/b.ts", from: 10, to: 20 });
		expect(splitRange("a.ts:20-10")).toEqual({ path: "a.ts:20-10" });
		expect(splitRange("a.ts")).toEqual({ path: "a.ts" });
		expect(excerpt("a\nb\nc\n", 2, 3)).toBe("2\tb\n3\tc");
		expect(grepExcerpt("a\nb\nneedle\nd\ne\nf\ng\nneedle\n", /needle/, 1)).toBe("...\n2\tb\n3\tneedle\n4\td\n...\n7\tg\n8\tneedle");
		expect(grepExcerpt("a\nb\n", /zzz/, 1)).toBeUndefined();
	});
	test("a line range sends only those lines, numbered as in the file", async () => {
		const { e, cwd, registry } = setup();
		await Bun.write(join(cwd, "a.txt"), lines);
		await bulkRead(e, { files: ["a.txt:18-21", "a.txt:18-21"], question: "q?" });
		const sent = registry.calls[0]!.context.messages[0].content as string;
		expect(sent).toContain('path="a.txt:18-21"');
		expect(sent).toContain("20\tneedle here");
		expect(sent).not.toContain("line 1\n");
		expect(sent.match(/<file /g)!.length).toBe(1);
	});
	test("grep sends matches with context; nothing matching skips the call; bad regex errors", async () => {
		const { e, cwd, registry } = setup();
		await Bun.write(join(cwd, "a.txt"), lines);
		await Bun.write(join(cwd, "b.txt"), "nothing\n");
		await bulkRead(e, { files: ["a.txt", "b.txt"], question: "q?", grep: "NEEDLE", context: 1 });
		const sent = registry.calls[0]!.context.messages[0].content as string;
		expect(sent).toContain("20\tneedle here");
		expect(sent).not.toContain("b.txt");
		expect(sent).not.toContain("line 1\n");
		const none = await bulkRead(e, { files: ["b.txt"], question: "q?", grep: "zzz" });
		expect(none).toContain("nothing matched");
		expect(registry.calls.length).toBe(1);
		await expect(bulkRead(e, { files: ["a.txt"], question: "q?", grep: "(" })).rejects.toThrow("not a valid regular expression");
		await bulkRead(e, { files: ["a.txt"], question: "q?", grep: "line", context: 999 });
		await bulkRead(e, { files: ["a.txt:5-8"], question: "q?", grep: "line 6", context: 0 });
	});
	test("the same files and question are answered from the cache", async () => {
		const { e, cwd, registry, rec } = setup();
		await Bun.write(join(cwd, "a.txt"), lines);
		await bulkRead(e, { files: ["a.txt"], question: "what?" });
		const again = await bulkRead(e, { files: ["a.txt"], question: "what?" });
		expect(again).toContain("answered from this session's cache");
		expect(registry.calls.length).toBe(1);
		expect(rec.length).toBe(1);
		await Bun.write(join(cwd, "a.txt"), lines + "more\n");
		await bulkRead(e, { files: ["a.txt"], question: "what?" });
		expect(registry.calls.length).toBe(2);
	});
	test("the cache stays bounded", async () => {
		const { e, cwd } = setup();
		await Bun.write(join(cwd, "a.txt"), lines);
		for (let i = 0; i < 55; i++) await bulkRead(e, { files: ["a.txt"], question: `q${i}?` });
		expect(e.cache!.size).toBe(50);
	});
	test("a cut-off answer is not cached", async () => {
		const { e, cwd, registry } = setup({ text: "partial", stopReason: "length" } as any);
		await Bun.write(join(cwd, "a.txt"), lines);
		await bulkRead(e, { files: ["a.txt"], question: "what?" });
		await bulkRead(e, { files: ["a.txt"], question: "what?" });
		expect(registry.calls.length).toBe(2);
	});
});

describe("savings report", () => {
	test("empty, and grouped by model, kind and day", () => {
		expect(savingsReport([])).toContain("no delegations");
		const log = [
			{ ts: "2026-12-04T10:00:00Z", tokens: 5000, kind: "read" as const, model: "a/x", files: 1, workerIn: 1, workerOut: 1, workerUsd: 0.01 },
			{ ts: "2026-12-05T10:00:00Z", tokens: 1000, kind: "write" as const, model: "a/y", files: 1, workerIn: 1, workerOut: 1 },
			{ ts: "", tokens: 10, kind: "read" as const, model: "", files: 1, workerIn: 1, workerOut: 1 },
		];
		const r = savingsReport(log);
		expect(r).toContain("3 delegations");
		expect(r).toContain("a/x: 1 ×");
		expect(r).toContain("write (code_write)");
		expect(r).toContain("2026-12-05");
		expect(r).toContain("unknown");
		expect(summarize({ ...emptyStats(), redirects: 2 })).toContain("2 reads redirected");
	});
});

describe("parse and completions of the new commands", () => {
	test("parse", () => {
		expect(parseCommand("fallback p/other")).toEqual({ kind: "model", profile: "*", model: "p/other", fallback: true });
		expect(parseCommand("fallback reader none")).toEqual({ kind: "model", profile: "reader", model: "", fallback: true });
		expect(parseCommand("fallback")).toMatchObject({ kind: "invalid" });
		expect(parseCommand("reset")).toEqual({ kind: "reset", profile: undefined });
		expect(parseCommand("reset reader")).toEqual({ kind: "reset", profile: "reader" });
		expect(parseCommand("reset a b")).toMatchObject({ kind: "invalid" });
		expect(parseCommand("check bunx tsc --noEmit")).toEqual({ kind: "check", command: "bunx tsc --noEmit" });
		expect(parseCommand("check NONE")).toEqual({ kind: "check", command: "" });
		expect(parseCommand("check")).toMatchObject({ kind: "invalid" });
		expect(parseCommand("savings")).toEqual({ kind: "savings" });
		expect(parseCommand("savings x")).toMatchObject({ kind: "invalid" });
		expect(parseCommand("profile add docs")).toEqual({ kind: "profile", action: "add", name: "docs", profileKind: undefined });
		expect(parseCommand("profile add docs write")).toMatchObject({ profileKind: "write" });
		expect(parseCommand("profile remove docs")).toEqual({ kind: "profile", action: "remove", name: "docs" });
		for (const bad of ["profile", "profile add", "profile add a/b", "profile add d x", "profile remove d x", "profile zap d"]) expect(parseCommand(bad)).toMatchObject({ kind: "invalid" });
	});
	test("completions", () => {
		const ctx = { profiles: ["bulk-reader", "code-writer", "docs"], models: ["p/m"] };
		expect(completions("fallback p", ctx)!.map((c) => c.value)).toEqual(["fallback p/m"]);
		expect(completions("reset d", ctx)!.map((c) => c.value)).toEqual(["reset docs"]);
		expect(completions("reset docs x", ctx)).toBeNull();
		expect(completions("reset zz", ctx)).toBeNull();
		expect(completions("profile a", ctx)!.map((c) => c.value)).toEqual(["profile add "]);
		expect(completions("profile zz", ctx)).toBeNull();
		expect(completions("profile remove d", ctx)!.map((c) => c.value)).toEqual(["profile remove docs"]);
		expect(completions("profile remove zz", ctx)).toBeNull();
		expect(completions("profile add x", ctx)).toBeNull();
		expect(completions("test a", ctx)!.map((c) => c.value)).toEqual(["test all"]);
	});
});
