// Citation check, glob, write check with retry, several questions, auto-chunking.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { checkCitations, citationNote } from "../extensions/core/citations.ts";
import { runCheck } from "../extensions/core/check.ts";
import { projectConfigPath, READER, sanitizeConfig, WRITER } from "../extensions/core/config.ts";
import { expandPattern, globToRegExp, isGlob, staticPrefix } from "../extensions/core/glob.ts";
import { bulkRead, chunkFiles, codeWrite, type Env } from "../extensions/tools/delegate.ts";
import { fakeRegistry, tmp } from "./helpers.ts";
import { readLayers } from "../extensions/core/config.ts";

const src = (rel: string, lines: string[]) => ({ rel, text: lines.join("\n") + "\n" });

describe("citations", () => {
	const lines = Array.from({ length: 60 }, (_, i) => (i === 39 ? "export function computeTotal(x) {" : `// filler ${i + 1}`));
	const sources = [src("src/a.ts", lines)];
	test("a right line passes, a wrong line moves to the nearest match, an absent one is flagged", () => {
		const ok = checkCitations("- `computeTotal` at src/a.ts:40", sources);
		expect(ok.text).toBe("- `computeTotal` at src/a.ts:40");
		expect(ok).toMatchObject({ checked: 1, fixed: 0, unverified: 0 });
		const moved = checkCitations("- `computeTotal()` in src/a.ts:45-47 and `computeTotal` src/a.ts:30", sources);
		expect(moved.text).toBe("- `computeTotal()` in src/a.ts:40-42 and `computeTotal` src/a.ts:40");
		expect(moved.fixed).toBe(2);
		const gone = checkCitations("- `nothingHere` at src/a.ts:10", sources);
		expect(gone.text).toContain("(⚠ unverified)");
		expect(gone.unverified).toBe(1);
	});
	test("bounds, other files, no identifiers, suffix paths and range labels", () => {
		expect(checkCitations("see src/a.ts:999", sources).text).toContain("outside the file, 60 lines");
		expect(checkCitations("see src/a.ts:9-3", sources).unverified).toBe(1);
		expect(checkCitations("see other.ts:5 and v1.2:3", sources)).toMatchObject({ checked: 0 });
		expect(checkCitations("see src/a.ts:12", sources)).toMatchObject({ checked: 1, unverified: 0 });
		expect(checkCitations("- `x` `1:2` a.ts:40 `computeTotal`", sources).checked).toBe(1);
		expect(checkCitations("`computeTotal` lib/src/a.ts:40", sources).checked).toBe(1);
		expect(checkCitations("`computeTotal` a.ts:40", [src("src/a.ts:30-50", lines)]).checked).toBe(1);
		expect(checkCitations("`computeTotal` src/a.ts:40", [src("a.ts", lines)]).checked).toBe(1);
	});
	test("note wording", () => {
		expect(citationNote({ text: "", checked: 0, fixed: 0, unverified: 0 })).toBe("");
		expect(citationNote({ text: "", checked: 3, fixed: 0, unverified: 0 })).toContain("all fine");
		expect(citationNote({ text: "", checked: 3, fixed: 1, unverified: 2 })).toMatch(/1 line number corrected, 2 marked/);
		expect(citationNote({ text: "", checked: 3, fixed: 2, unverified: 0 })).toContain("2 line numbers corrected");
	});
});

describe("glob", () => {
	test("pattern translation", () => {
		expect(isGlob("a/*.ts")).toBe(true);
		expect(isGlob("a/b.ts")).toBe(false);
		expect(staticPrefix("/p/src/**/*.ts")).toBe("/p/src");
		expect(staticPrefix("*.ts")).toBe(".");
		expect(staticPrefix("/*.ts")).toBe("/");
		const re = globToRegExp("/p/src/**/*.{ts,tsx}");
		expect(re.test("/p/src/a.ts")).toBe(true);
		expect(re.test("/p/src/x/y/a.tsx")).toBe(true);
		expect(re.test("/p/src/a.js")).toBe(false);
		expect(globToRegExp("/p/a?.ts").test("/p/ab.ts")).toBe(true);
		expect(globToRegExp("/p/**").test("/p/x/y")).toBe(true);
		expect(globToRegExp("/p/a.b+c(1)").test("/p/a.b+c(1)")).toBe(true);
		expect(globToRegExp("/p/}").test("/p/}")).toBe(true);
		expect(globToRegExp("/p/a,b").test("/p/a,b")).toBe(true);
	});
	test("expansion skips node_modules, caps, and handles directories and misses", async () => {
		const cwd = tmp();
		for (const f of ["src/a.ts", "src/deep/b.ts", "src/c.js", "node_modules/x/d.ts"]) await Bun.write(join(cwd, f), "x\n");
		const r = await expandPattern(join(cwd, "**/*.ts"));
		expect(r.files.map((f) => f.slice(cwd.length + 1).replace(/\\/g, "/"))).toEqual(["src/a.ts", "src/deep/b.ts"]);
		expect((await expandPattern(join(cwd, "src"))).files.length).toBe(3);
		expect(await expandPattern(join(cwd, "nope"))).toEqual({ files: [], capped: false });
		expect(await expandPattern(join(cwd, "nope/*.ts"))).toEqual({ files: [], capped: false });
		expect((await expandPattern(join(cwd, "src/**"), 2)).capped).toBe(true);
	});
});

describe("runCheck", () => {
	test("pass, fail with output, quoting, timeout, spawn problem", async () => {
		const cwd = tmp();
		expect((await runCheck(`node -e "console.error('err')"`, "a", cwd)).output).toBe("err");
		expect(await runCheck(`node -e "0"`, "a.ts", cwd)).toEqual({ ok: true, output: "" });
		const q = await runCheck(`node -e "console.log(process.argv[1])" {file}`, "it's a.ts", cwd);
		expect(q).toEqual({ ok: true, output: "it's a.ts" });
		const bad = await runCheck(`node -e "console.log('boom');process.exit(3)"`, "a", cwd);
		expect(bad).toEqual({ ok: false, output: "boom" });
		expect((await runCheck(`node -e "console.log('x'.repeat(9000));process.exit(1)"`, "a", cwd)).output).toContain("(cut)");
		expect((await runCheck(`node -e "setTimeout(()=>{},3000)"`, "a", cwd, undefined, 100)).output).toContain("timed out");
		const ac = new AbortController();
		ac.abort();
		expect((await runCheck(`node -e "0"`, "a", cwd, ac.signal)).ok).toBe(false);
		expect((await runCheck(`node -e "0"`, "a", join(cwd, "missing-dir"))).ok).toBe(false);
	});
});

/** A registry that answers with the given texts in order (the last repeats). */
function seq(texts: string[]) {
	const reg = fakeRegistry();
	let i = 0;
	reg.streamSimple = (model: any, context: any, options: any) => {
		reg.calls.push({ model, context, options });
		const text = texts[Math.min(i++, texts.length - 1)]!;
		return { result: async () => ({ content: [{ type: "text", text }], stopReason: "stop", usage: { input: 10, output: 5, cost: { total: 0.001 } } }) };
	};
	return reg;
}

function envOf(over: Record<string, unknown>, registry = fakeRegistry()) {
	const cwd = tmp();
	const config = sanitizeConfig({ profiles: { [READER]: { model: "p/m" }, [WRITER]: { model: "p/m" } }, ...over });
	const rec: any[] = [];
	const e: Env = { cwd, config, registry, record: (s) => rec.push(s), failed: () => rec.push("failed") };
	return { e, cwd, rec, registry };
}

describe("write check", () => {
	test("a failing check triggers one retry with the errors; a pass after it is reported", async () => {
		const reg = seq(["bad", "good"]);
		const { e, cwd, rec } = envOf({ writeCheck: `node -e "const t=require('fs').readFileSync(process.argv[1],'utf8');if(!t.includes('good')){console.log('no good here');process.exit(1)}" {file}` }, reg);
		await Bun.write(join(cwd, "ref.ts"), "x\n");
		const msg = await codeWrite(e, { spec: "s", reference: ["ref.ts"], outPath: "o.ts" });
		expect(msg).toContain("passed after one retry");
		expect(await Bun.file(join(cwd, "o.ts")).text()).toBe("good\n");
		const retry = reg.calls[1]!.context.messages[0].content as string;
		expect(retry).toContain("<check_errors>\nno good here");
		expect(retry).toContain("<previous_attempt>\nbad");
		expect(rec.length).toBe(1);
		expect(rec[0].workerIn).toBe(20);
	});
	test("a first pass needs no retry; a double failure says so and keeps the file", async () => {
		const ok = envOf({ writeCheck: `node -e "0"` }, seq(["a"]));
		await Bun.write(join(ok.cwd, "ref.ts"), "x\n");
		expect(await codeWrite(ok.e, { spec: "s", reference: ["ref.ts"], outPath: "o.ts" })).toMatch(/passed\. The code/);
		expect(ok.registry.calls.length).toBe(1);
		const bad = envOf({ writeCheck: `node -e "console.log('nope');process.exit(1)"` }, seq(["a", "b"]));
		await Bun.write(join(bad.cwd, "ref.ts"), "x\n");
		const msg = await codeWrite(bad.e, { spec: "s", reference: ["ref.ts"], outPath: "o.ts" });
		expect(msg).toContain("CHECK FAILED even after one retry");
		expect(msg).toContain("nope");
		expect(await Bun.file(join(bad.cwd, "o.ts")).text()).toBe("b\n");
	});
	test("a failing retry worker leaves the first file and reports the failure", async () => {
		const reg = seq(["a"]);
		const inner = reg.streamSimple;
		let n = 0;
		reg.streamSimple = (m: any, c: any, o: any) => (n++ === 0 ? inner(m, c, o) : { result: async () => ({ content: [], stopReason: "error", errorMessage: "x", usage: {} }) });
		const { e, cwd } = envOf({ writeCheck: `node -e "process.exit(1)"` }, reg);
		await Bun.write(join(cwd, "ref.ts"), "x\n");
		expect(await codeWrite(e, { spec: "s", reference: ["ref.ts"], outPath: "o.ts" })).toContain("CHECK FAILED even after one retry");
		expect(await Bun.file(join(cwd, "o.ts")).text()).toBe("a\n");
	});
	test("a project file cannot set the command; the user file can", async () => {
		const cwd = tmp();
		await Bun.write(projectConfigPath(cwd), JSON.stringify({ writeCheck: "touch pwned" }));
		const user = join(tmp(), "junior.json");
		await Bun.write(user, JSON.stringify({ writeCheck: "bunx tsc --noEmit" }));
		expect((await readLayers(cwd, user)).effective.writeCheck).toBe("bunx tsc --noEmit");
		expect((await readLayers(cwd, join(tmp(), "none.json"))).effective.writeCheck).toBe("");
	});
});

describe("several questions, globs and chunking in bulk_read", () => {
	test("questions go in one call with the files once; refusal and limits", async () => {
		const { e, cwd, registry, rec } = envOf({});
		await Bun.write(join(cwd, "a.ts"), "export const a = 1;\n");
		const out = await bulkRead(e, { files: ["a.ts"], questions: ["What is a?", "Who uses a?"], question: "And b?" });
		expect(registry.calls.length).toBe(1);
		const sent = registry.calls[0]!.context.messages[0].content as string;
		expect(sent).toContain("<questions>\n1. What is a?\n2. Who uses a?\n3. And b?\n</questions>");
		expect(sent.match(/<file /g)!.length).toBe(1);
		expect(out).toContain("3 questions answered in one call");
		expect(rec.length).toBe(1);
		await expect(bulkRead(e, { files: ["a.ts"] })).rejects.toThrow("needs a question");
		await expect(bulkRead(e, { files: ["a.ts"], questions: Array(9).fill("q?") })).rejects.toThrow("at most 8");
		expect(await bulkRead(e, { files: ["a.ts"], questions: ["ok?", "what is the root cause?"] })).toContain("not delegated");
	});
	test("a glob and a directory expand; a pattern over maxFiles is an error", async () => {
		const { e, cwd, registry } = envOf({ maxFiles: 3 });
		for (const f of ["s/a.ts", "s/b.ts", "s/c.js", "s/.env", "s/img.bin"]) await Bun.write(join(cwd, f), f === "s/img.bin" ? Buffer.from([0, 1]) : "x = 1\n");
		await bulkRead(e, { files: ["s/*.ts"], question: "q?" });
		expect((registry.calls[0]!.context.messages[0].content as string).match(/<file /g)!.length).toBe(2);
		await bulkRead(e, { files: ["s"], question: "q2?" });
		const sent = registry.calls[1]!.context.messages[0].content as string;
		expect(sent).toContain('path="s/c.js"');
		expect(sent).not.toContain(".env");
		expect(sent).not.toContain("img.bin");
		await Bun.write(join(cwd, "s/d.ts"), "x\n");
		await expect(bulkRead(e, { files: ["s/**"], question: "q?" })).rejects.toThrow("over maxFiles");
		await expect(bulkRead(e, { files: ["s/*.zzz"], question: "q?" })).rejects.toThrow("matched no readable");
	});
	test("a pattern matching too many files is refused", async () => {
		const { e, cwd } = envOf({ maxFiles: 100 });
		for (let i = 0; i < 301; i++) await Bun.write(join(cwd, `m/f${i}.ts`), "x\n");
		await expect(bulkRead(e, { files: ["m/*.ts"], question: "q?" })).rejects.toThrow("narrow the pattern");
	});
	test("chunkFiles groups in order and a lone big file stays alone", () => {
		const f = (n: number) => ({ rel: `f${n}`, text: "x".repeat(n) });
		expect(chunkFiles([f(40), f(40), f(40), f(200), f(10)], 100).map((g) => g.map((x) => x.rel))).toEqual([["f40", "f40"], ["f40"], ["f200"], ["f10"]]);
	});
	test("too much input is split over parallel workers and merged, citations checked against all files", async () => {
		const reg = seq(["- `foo` at a.ts:1", "- `bar` at b.ts:1"]);
		const { e, cwd, rec } = envOf({ maxInputChars: 1000 }, reg);
		await Bun.write(join(cwd, "a.ts"), "foo\n" + "x".repeat(600) + "\n");
		await Bun.write(join(cwd, "b.ts"), "bar\n" + "y".repeat(600) + "\n");
		const out = await bulkRead(e, { files: ["a.ts", "b.ts"], question: "what?" });
		expect(reg.calls.length).toBe(2);
		expect(out).toContain("## Part 1 of 2 (a.ts)");
		expect(out).toContain("## Part 2 of 2 (b.ts)");
		expect(out).toContain("in 2 parallel parts");
		expect(rec.length).toBe(1);
		expect(rec[0].files).toBe(2);
	});
	test("a failed part is reported, all failing is an error; too many parts and a lone huge file are refused", async () => {
		const reg = seq(["fine"]);
		const inner = reg.streamSimple;
		let n = 0;
		reg.streamSimple = (m: any, c: any, o: any) => (n++ === 1 ? { result: async () => ({ content: [], stopReason: "error", errorMessage: "x", usage: {} }) } : inner(m, c, o));
		const a = envOf({ maxInputChars: 1000 }, reg);
		await Bun.write(join(a.cwd, "a.ts"), "x".repeat(600));
		await Bun.write(join(a.cwd, "b.ts"), "y".repeat(600));
		const out = await bulkRead(a.e, { files: ["a.ts", "b.ts"], question: "q?" });
		expect(out).toContain("these parts failed, read them yourself: part 2");
		expect(a.rec).toContain("failed");
		const dead = envOf({ maxInputChars: 1000 }, seq([""]));
		await Bun.write(join(dead.cwd, "a.ts"), "x".repeat(10));
		await expect(bulkRead(dead.e, { files: ["a.ts"], question: "q?" })).rejects.toThrow("returned nothing");
		const many = envOf({ maxInputChars: 1000 });
		for (let i = 0; i < 8; i++) await Bun.write(join(many.cwd, `f${i}.ts`), "x".repeat(600));
		await expect(bulkRead(many.e, { files: Array.from({ length: 8 }, (_, i) => `f${i}.ts`), question: "q?" })).rejects.toThrow("max 6");
		const one = envOf({ maxInputChars: 1000 });
		await Bun.write(join(one.cwd, "h.ts"), "x".repeat(1200));
		await expect(bulkRead(one.e, { files: ["h.ts"], question: "q?" })).rejects.toThrow(/one file alone|too large/);
	});
});
