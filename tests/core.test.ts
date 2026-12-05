import { describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isSecretPath } from "../extensions/core/deny.ts";
import { countLinesCapped, fileSize, isBinary } from "../extensions/core/files.ts";
import { display, isInside, matchesGlob, realish, resolvePath } from "../extensions/core/paths.ts";
import { appendSaving, emptyStats, formatUsd, readSavings, savingsLogPath, summarize } from "../extensions/core/savings.ts";
import { tokenize, wholeFileReads } from "../extensions/core/shell.ts";
import { compactNum, refusedBy, stripFences, tokensOf } from "../extensions/core/text.ts";
import { tmp } from "./helpers.ts";

describe("stripFences", () => {
	test("removes one wrapping fence, with or without a language", () => {
		expect(stripFences("```ts\nconst a = 1;\n```")).toBe("const a = 1;\n");
		expect(stripFences("```\nx\n```\n")).toBe("x\n");
		expect(stripFences("~~~py\nprint(1)\n~~~")).toBe("print(1)\n");
		expect(stripFences("````md\n```ts\ninner\n```\n````")).toBe("```ts\ninner\n```\n");
	});
	test("leaves unfenced text, and fences that do not wrap everything", () => {
		expect(stripFences("a\nb")).toBe("a\nb\n");
		expect(stripFences("intro\n```\nx\n```")).toBe("intro\n```\nx\n```\n");
		expect(stripFences("a\r\nb\r\n\r\n")).toBe("a\nb\n");
		expect(stripFences("")).toBe("\n");
		expect(stripFences("```ts\ncode\n```\nThis file does X.")).toBe("code\n");
		expect(stripFences("```ts\ncode\n```  \n")).toBe("code\n");
	});
});

describe("text helpers", () => {
	test("tokens, numbers, refusal", () => {
		expect(tokensOf(350)).toBe(100);
		expect(tokensOf(-5)).toBe(0);
		expect(compactNum(999)).toBe("999");
		expect(compactNum(1500)).toBe("1.5k");
		expect(refusedBy("find the root cause", ["root cause"])).toBe("root cause");
		expect(refusedBy("list the exports", ["root cause"])).toBeUndefined();
		expect(refusedBy("x", ["("])).toBeUndefined();
		expect(refusedBy(`${"a".repeat(5000)} debug`, ["debug"])).toBeUndefined(); // only the first 4000 characters are checked
	});
});

describe("paths", () => {
	test("resolve like pi", () => {
		expect(resolvePath("@a/b.ts", "/p")).toBe(resolve("/p", "a", "b.ts"));
		expect(resolvePath("~/x", "/p", "/h")).toBe(resolve("/h", "x"));
		expect(resolvePath("~", "/p", "/h")).toBe(resolve("/h"));
		expect(resolvePath("/abs/f", "/p")).toBe(resolve("/abs/f"));
		expect(resolvePath("a\u00A0b", "/p")).toBe(resolve("/p", "a b"));
		expect(resolvePath("~/y", "/p")).toBe(join(homedir(), "y"));
	});
	test("inside", () => {
		expect(display("/p", resolve("/p/a/b"))).toBe("a/b");
		expect(isInside("/p/a/b", "/p")).toBe(true);
		expect(isInside("/p", "/p")).toBe(true);
		expect(isInside("/q/a", "/p")).toBe(false);
		expect(isInside("/p/../q", "/p")).toBe(false);
	});
	test("realish resolves symlinks and missing tails", async () => {
		const d = tmp();
		const real = tmp();
		symlinkSync(real, join(d, "ln"), "dir");
		expect(await realish(join(d, "ln", "new", "f.ts"))).toBe(join(await realish(real), "new", "f.ts"));
		expect(await realish(join(d, "plain.ts"))).toBe(join(await realish(d), "plain.ts"));
	});
	test("globs", () => {
		expect(matchesGlob("src/a.ts", ["*.ts"])).toBe(true);
		expect(matchesGlob("src/a.ts", ["src/*.ts"])).toBe(true);
		expect(matchesGlob("src/x/a.ts", ["src/*.ts"])).toBe(false);
		expect(matchesGlob("src/x/a.ts", ["src/**"])).toBe(true);
		expect(matchesGlob("a.t", ["a.?"])).toBe(true);
		expect(matchesGlob("a.ts", ["x".repeat(300)])).toBe(false);
	});
});

describe("secrets", () => {
	test("keys and credentials are secrets, examples are not", () => {
		for (const p of [".env", "/p/.env.local", "a/server.pem", "id_rsa", "/home/u/.ssh/config", "/home/u/.aws/credentials", ".npmrc", "my-secrets.yml", "app.secret.json", "secrets.toml", "SECRET", "C:\\x\\.env", "auth.json"]) expect(isSecretPath(p), p).toBe(true);
		for (const p of ["src/secretary.ts", "src/main.ts", "docs/secretive-notes.md", ".env.example", "README.md", ".ENV.SAMPLE"]) expect(isSecretPath(p), p).toBe(false);
		expect(isSecretPath("conf/prod.toml", ["conf/*.toml"])).toBe(true);
	});
});

describe("shell", () => {
	test("tokenize honours quotes", () => {
		expect(tokenize("cat 'a b' \"c d\" e")).toEqual(["cat", "a b", "c d", "e"]);
		expect(tokenize("cat ''")).toEqual(["cat", ""]);
		expect(tokenize("cat 'oops")).toBeUndefined();
		expect(tokenize("")).toEqual([]);
	});
	test("whole-file reads", () => {
		expect(wholeFileReads("cat a.ts b.ts")).toEqual(["a.ts", "b.ts"]);
		expect(wholeFileReads("cat -n a.ts")).toEqual(["a.ts"]);
		expect(wholeFileReads("less 'my file.ts'")).toEqual(["my file.ts"]);
		expect(wholeFileReads("bat -- -odd")).toEqual(["-odd"]);
		expect(wholeFileReads("more -")).toEqual(["-"]);
		expect(wholeFileReads("cat a.ts # why")).toEqual(["a.ts"]);
		expect(wholeFileReads("less +G a.ts")).toEqual(["a.ts"]);
	});
	test("targeted or compound commands pass", () => {
		for (const c of ["cat a | rg x", "cat a > b", "cat a; ls", "cat a && ls", "cat $(echo a)", "head a.ts", "tail -n 5 a.ts", "cat", "cat -n", "ls a", "rg x a.ts", "cat 'a", "cat a\nls", "bat -r 1:5 a.ts", "bat --line-range=1:5 a.ts", "cat # only a comment", ""]) expect(wholeFileReads(c), c).toBeNull();
	});
});

describe("files", () => {
	test("line counts, caps and binary detection", async () => {
		const d = tmp();
		await Bun.write(join(d, "a.txt"), "1\n2\n3\n");
		await Bun.write(join(d, "b.txt"), "1\n2\n3");
		await Bun.write(join(d, "empty"), "");
		await Bun.write(join(d, "big.txt"), "x\n".repeat(50_000));
		await Bun.write(join(d, "bin.dat"), Buffer.from([1, 0, 2]));
		await Bun.write(join(d, "p.png"), "x");
		expect(await countLinesCapped(join(d, "a.txt"), 100)).toEqual({ lines: 3, capped: false });
		expect(await countLinesCapped(join(d, "b.txt"), 100)).toEqual({ lines: 3, capped: false });
		expect(await countLinesCapped(join(d, "empty"), 100)).toEqual({ lines: 0, capped: false });
		expect(await countLinesCapped(join(d, "a.txt"), 2)).toEqual({ lines: 2, capped: true });
		expect(await countLinesCapped(join(d, "b.txt"), 2)).toEqual({ lines: 2, capped: true });
		expect(await countLinesCapped(join(d, "big.txt"), 10)).toEqual({ lines: 10, capped: true });
		expect(await isBinary(join(d, "bin.dat"))).toBe(true);
		expect(await isBinary(join(d, "p.png"))).toBe(true);
		expect(await isBinary(join(d, "a.txt"))).toBe(false);
		expect(await fileSize(join(d, "a.txt"))).toBe(6);
		expect(await fileSize(d)).toBeUndefined();
		expect(await fileSize(join(d, "nope"))).toBeUndefined();
		mkdirSync(join(d, "dir"));
		symlinkSync(join(d, "a.txt"), join(d, "ln"));
		expect(await fileSize(join(d, "ln"))).toBe(6);
	});
});

describe("savings log", () => {
	test("append, read back, skip torn lines, never throw", async () => {
		const path = join(tmp(), "log", "junior-savings.jsonl");
		const s = { ts: "2026-01-01T00:00:00.000Z", tokens: 1200, kind: "read" as const, model: "p/m", files: 2, workerIn: 10, workerOut: 5 };
		await appendSaving(s, path);
		await appendSaving({ ...s, tokens: 300 }, path);
		await Bun.write(path, `${await Bun.file(path).text()}{torn\n\n{"tokens":"x"}\n`);
		expect((await readSavings(path)).map((r) => r.tokens)).toEqual([1200, 300]);
		expect(await readSavings(join(tmp(), "none"))).toEqual([]);
		const blocker = join(tmp(), "f");
		await Bun.write(blocker, "x");
		await appendSaving(s, join(blocker, "x", "y.jsonl")); // must not throw
		expect(savingsLogPath("/a")).toBe(join("/a", "junior-savings.jsonl"));
	});
	test("summary", () => {
		expect(summarize(emptyStats())).toBe("no delegations yet");
		expect(summarize({ redirects: 0, calls: 2, tokens: 2500, failed: 0, usd: 0 })).toBe("2 delegations · ~2.5k tokens kept out of context");
		expect(summarize({ redirects: 0, calls: 1, tokens: 10, failed: 0, usd: 0.0031 })).toContain("workers cost $0.0031");
		expect(formatUsd(1.234)).toBe("$1.23");
		expect(summarize({ redirects: 0, calls: 0, tokens: 0, failed: 1, usd: 0 })).toContain("1 failed");
	});
});
