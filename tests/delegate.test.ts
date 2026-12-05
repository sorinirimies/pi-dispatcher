import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, READER, sanitizeConfig, WRITER } from "../extensions/core/config.ts";
import { bulkRead, codeWrite, type Env, numbered } from "../extensions/tools/delegate.ts";
import { fakeRegistry, type Reply, tmp } from "./helpers.ts";

function env(reply: Reply = { text: "- found" }, over: Record<string, unknown> = {}) {
	const cwd = tmp();
	const recorded: any[] = [];
	let failures = 0;
	const registry = fakeRegistry(reply);
	const config = sanitizeConfig({ profiles: { [READER]: { model: "p/m" }, [WRITER]: { model: "p/m" } }, ...over });
	const e: Env = { cwd, config, registry, record: (s) => recorded.push(s), failed: () => failures++ };
	return { e, cwd, recorded, registry, failures: () => failures };
}

describe("bulkRead", () => {
	test("sends the files and the question, returns only the answer with a footer, records savings", async () => {
		const { e, cwd, recorded, registry } = env();
		await Bun.write(join(cwd, "a.ts"), "export const a = 1;\n".repeat(200));
		await Bun.write(join(cwd, "b.ts"), "export const b = 2;\n");
		const out = await bulkRead(e, { files: ["a.ts", "b.ts"], question: "What is exported?" });
		expect(out).toStartWith("- found");
		expect(out).toContain("2 files");
		expect(out).toContain("path:line references are the worker's");
		const sent = registry.calls[0]!.context.messages[0].content as string;
		expect(sent).toContain('<file path="a.ts">\n1\texport const a = 1;\n2\texport const a = 1;');
		expect(sent).toContain('<file path="b.ts">\n1\texport const b = 2;\n</file>');
		expect(sent).toContain("<question>\nWhat is exported?\n</question>");
		expect(recorded[0]).toMatchObject({ kind: "read", model: "p/m", files: 2, workerIn: 1000, workerOut: 50, workerUsd: 0 });
		expect(recorded[0].tokens).toBeGreaterThan(1000);
	});

	test("the same file listed twice is sent once", async () => {
		const { e, cwd, registry } = env();
		await Bun.write(join(cwd, "a.ts"), "x\n");
		await bulkRead(e, { files: ["a.ts", "./a.ts", join(cwd, "a.ts")], question: "q" });
		expect((registry.calls[0]!.context.messages[0].content as string).split("<file ").length - 1).toBe(1);
	});

	test("one file reads singular; a cut answer is flagged", async () => {
		const { e, cwd } = env({ text: "- x", stopReason: "length" });
		await Bun.write(join(cwd, "a.ts"), "x\n");
		const out = await bulkRead(e, { files: ["a.ts"], question: "q" });
		expect(out).toContain("1 file (");
		expect(out).toContain("cut at the worker's token limit");
	});

	test("reasoning questions are not delegated", async () => {
		const { e, cwd, registry } = env();
		await Bun.write(join(cwd, "a.ts"), "x\n");
		expect(await bulkRead(e, { files: ["a.ts"], question: "Find the race condition" })).toContain("not delegated");
		expect(registry.calls.length).toBe(0);
	});

	test("input problems are reported together, nothing is sent", async () => {
		const { e, cwd, registry } = env();
		await Bun.write(join(cwd, ".env"), "KEY=1");
		await Bun.write(join(cwd, "bin.dat"), Buffer.from([0, 1]));
		await expect(bulkRead(e, { files: [".env", "bin.dat", "missing.ts"], question: "q" })).rejects.toThrow(/secret[\s\S]*binary file[\s\S]*not a readable file/);
		expect(registry.calls.length).toBe(0);
	});

	test("limits: no files, too many, too big, wrong or unknown profile", async () => {
		const { e, cwd } = env({}, { maxFiles: 1, maxInputChars: 1000 });
		await Bun.write(join(cwd, "a.ts"), "x".repeat(2000));
		await Bun.write(join(cwd, "b.ts"), "x");
		await expect(bulkRead(e, { files: [], question: "q" })).rejects.toThrow("at least one file");
		await expect(bulkRead(e, { files: ["a.ts", "b.ts"], question: "q" })).rejects.toThrow("maxFiles=1");
		await expect(bulkRead(e, { files: ["a.ts"], question: "q" })).rejects.toThrow("maxInputChars=1000");
		await expect(bulkRead(e, { files: ["b.ts"], question: "q", profile: "nope" })).rejects.toThrow('no profile "nope"');
		await expect(bulkRead(e, { files: ["b.ts"], question: "q", profile: WRITER })).rejects.toThrow("needs a read profile");
	});

	test("a failing worker counts, and the error tells the agent to read it itself", async () => {
		const { e, cwd, failures, recorded } = env({ stopReason: "error", errorMessage: "503" });
		await Bun.write(join(cwd, "a.ts"), "x\n");
		await expect(bulkRead(e, { files: ["a.ts"], question: "q" })).rejects.toThrow(/503[\s\S]*Fall back/);
		expect(failures()).toBe(1);
		expect(recorded.length).toBe(0);
	});

	test("without a chosen model it explains how to choose one", async () => {
		const { e, cwd } = env();
		e.config = DEFAULT_CONFIG;
		await Bun.write(join(cwd, "a.ts"), "x\n");
		await expect(bulkRead(e, { files: ["a.ts"], question: "q" })).rejects.toThrow("/junior model");
	});

	test("a file far over the input limit is refused without being read", async () => {
		const { e, cwd, registry } = env({}, { maxInputChars: 1000 });
		await Bun.write(join(cwd, "huge.txt"), "x".repeat(4001));
		await expect(bulkRead(e, { files: ["huge.txt"], question: "q" })).rejects.toThrow("too large for a worker");
		expect(registry.calls.length).toBe(0);
	});

	test("an empty path list entry or directory is a problem, not a crash", async () => {
		const { e, cwd } = env();
		await Bun.write(join(cwd, "d", "f"), "x");
		await bulkRead(e, { files: ["d"], question: "q" });
		await Bun.write(join(cwd, "e", ".gitkeep.bin"), Buffer.from([0, 1, 2]));
		await expect(bulkRead(e, { files: ["e"], question: "q" })).rejects.toThrow("matched no readable text files");
	});
});

describe("codeWrite", () => {
	test("writes the stripped code to disk and returns only a summary", async () => {
		const { e, cwd, recorded, registry } = env({ text: "```ts\nimport x from 'y';\ntest('a', () => {});\n```" });
		await Bun.write(join(cwd, "ref.test.ts"), "// reference\n".repeat(50));
		const out = await codeWrite(e, { spec: "Test for foo", reference: ["ref.test.ts"], outPath: "src/new/foo.test.ts" });
		expect(readFileSync(join(cwd, "src/new/foo.test.ts"), "utf8")).toBe("import x from 'y';\ntest('a', () => {});\n");
		expect(out).toContain("wrote src/new/foo.test.ts (2 lines");
		expect(out).not.toContain("import x");
		expect(registry.calls[0]!.context.messages[0].content).toContain('<reference path="ref.test.ts">');
		expect(registry.calls[0]!.context.messages[0].content).toContain("<output_path>src/new/foo.test.ts</output_path>");
		expect(recorded[0]).toMatchObject({ kind: "write", files: 1 });
	});

	test("a reference is required, and the target must be safe", async () => {
		const { e, cwd, registry } = env();
		await Bun.write(join(cwd, "ref.ts"), "x\n");
		await Bun.write(join(cwd, "exists.ts"), "old\n");
		await expect(codeWrite(e, { spec: "s", reference: [], outPath: "a.ts" })).rejects.toThrow("at least one reference");
		await expect(codeWrite(e, { spec: "s", reference: ["ref.ts"], outPath: "../evil.ts" })).rejects.toThrow("outside the project");
		await expect(codeWrite(e, { spec: "s", reference: ["ref.ts"], outPath: ".env" })).rejects.toThrow("secret");
		await expect(codeWrite(e, { spec: "s", reference: ["ref.ts"], outPath: "exists.ts" })).rejects.toThrow("overwrite=true");
		expect(readFileSync(join(cwd, "exists.ts"), "utf8")).toBe("old\n");
		expect(registry.calls.length).toBe(0);
		await codeWrite(e, { spec: "s", reference: ["ref.ts"], outPath: "exists.ts", overwrite: true });
		expect(readFileSync(join(cwd, "exists.ts"), "utf8")).toBe("- found\n");
	});

	test("a directory as target and the off switch", async () => {
		const { e, cwd } = env();
		await Bun.write(join(cwd, "r.ts"), "x");
		await Bun.write(join(cwd, "dir", "f"), "x");
		await expect(codeWrite(e, { spec: "s", reference: ["r.ts"], outPath: "dir" })).rejects.toThrow("not a regular file");
		e.config = { ...e.config, enabled: false };
		await expect(codeWrite(e, { spec: "s", reference: ["r.ts"], outPath: "o.ts" })).rejects.toThrow("junior: off");
		await expect(bulkRead(e, { files: ["r.ts"], question: "q" })).rejects.toThrow("junior: off");
	});

	test("references are sent as they are, without line numbers", async () => {
		const { e, cwd, registry } = env();
		await Bun.write(join(cwd, "r.ts"), "first\nsecond\n");
		await codeWrite(e, { spec: "s", reference: ["r.ts"], outPath: "o.ts" });
		expect(registry.calls[0]!.context.messages[0].content).toContain('<reference path="r.ts">\nfirst\nsecond\n');
	});

	test("a write that fails is reported, not thrown raw", async () => {
		const { e, cwd } = env();
		await Bun.write(join(cwd, "r.ts"), "x");
		await expect(codeWrite(e, { spec: "s", reference: ["r.ts"], outPath: "r.ts/under-a-file.ts" })).rejects.toThrow(/could not write r\.ts\/under-a-file\.ts \(\w+\)\. Write the file yourself/);
	});

	test("numbered", () => {
		expect(numbered("a\nb\n")).toBe("1\ta\n2\tb");
		expect(numbered("a")).toBe("1\ta");
		expect(numbered("")).toBe("1\t");
	});

	test("a symlink cannot lead the write outside the project", async () => {
		const { e, cwd } = env();
		const outside = tmp();
		await Bun.write(join(cwd, "r.ts"), "x");
		symlinkSync(outside, join(cwd, "link"), "dir");
		await expect(codeWrite(e, { spec: "s", reference: ["r.ts"], outPath: "link/evil.ts" })).rejects.toThrow("outside the project");
		expect(existsSync(join(outside, "evil.ts"))).toBe(false);
	});

	test("limits and refusals", async () => {
		const { e, cwd } = env({}, { maxFiles: 1, maxInputChars: 1000 });
		await Bun.write(join(cwd, "big.ts"), "x".repeat(2000));
		await Bun.write(join(cwd, "r.ts"), "x");
		expect(await codeWrite(e, { spec: "work out why the parser crashes", reference: ["r.ts"], outPath: "a.ts" })).toContain("not delegated");
		await expect(codeWrite(e, { spec: "s", reference: ["r.ts", "r.ts"], outPath: "a.ts" })).rejects.toThrow("maxFiles=1");
		await expect(codeWrite(e, { spec: "s", reference: ["big.ts"], outPath: "a.ts" })).rejects.toThrow("maxInputChars");
		await expect(codeWrite(e, { spec: "s", reference: ["r.ts"], outPath: "a.ts", profile: READER })).rejects.toThrow("needs a write profile");
	});

	test("a worker failure or a cut-off file writes nothing", async () => {
		const bad = env({ stopReason: "error", errorMessage: "down" });
		await Bun.write(join(bad.cwd, "r.ts"), "x");
		await expect(codeWrite(bad.e, { spec: "s", reference: ["r.ts"], outPath: "o.ts" })).rejects.toThrow(/down[\s\S]*yourself/);
		expect(existsSync(join(bad.cwd, "o.ts"))).toBe(false);
		const cut = env({ text: "half", stopReason: "length" });
		await Bun.write(join(cut.cwd, "r.ts"), "x");
		await expect(codeWrite(cut.e, { spec: "s", reference: ["r.ts"], outPath: "o.ts" })).rejects.toThrow("cut off");
		expect(existsSync(join(cut.cwd, "o.ts"))).toBe(false);
		expect(cut.failures()).toBe(1);
	});
});
