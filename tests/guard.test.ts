import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../extensions/core/config.ts";
import { blockReason, checkFile, checkToolCall } from "../extensions/core/guard.ts";
import { tmp } from "./helpers.ts";

const cfg = { ...DEFAULT_CONFIG, minLines: 20 };

async function project() {
	const cwd = tmp();
	await Bun.write(join(cwd, "big.ts"), "x\n".repeat(50));
	await Bun.write(join(cwd, "small.ts"), "x\n".repeat(5));
	await Bun.write(join(cwd, "huge.ts"), "x\n".repeat(30_000));
	await Bun.write(join(cwd, ".env"), "A=1\n".repeat(50));
	await Bun.write(join(cwd, "pic.png"), "x\n".repeat(50));
	return cwd;
}

describe("checkFile", () => {
	test("big text files are redirected with usage in the reason", async () => {
		const cwd = await project();
		const hit = await checkFile("big.ts", cwd, cfg, new Set());
		expect(hit!.lines).toBe(50);
		expect(hit!.reason).toContain('bulk_read({files: ["big.ts"]');
		expect(hit!.reason).toContain("offset/limit");
		expect(hit!.reason).toContain("/dispatcher allow big.ts");
		expect((await checkFile("huge.ts", cwd, cfg, new Set()))!.reason).toContain("over ");
	});
	test("a file too large for the worker is sent to rg and slices, not to bulk_read", async () => {
		const cwd = await project();
		const hit = await checkFile("huge.ts", cwd, { ...cfg, maxInputChars: 1000 }, new Set());
		expect(hit!.reason).toContain("too large for the worker");
		expect(hit!.reason).not.toContain("bulk_read(");
		expect(hit!.reason).toContain("/dispatcher allow huge.ts");
	});
	test("small, missing, secret, binary and allowed files pass", async () => {
		const cwd = await project();
		expect(await checkFile("small.ts", cwd, cfg, new Set())).toBeUndefined();
		expect(await checkFile("nope.ts", cwd, cfg, new Set())).toBeUndefined();
		expect(await checkFile(".env", cwd, cfg, new Set())).toBeUndefined();
		expect(await checkFile("pic.png", cwd, cfg, new Set())).toBeUndefined();
		expect(await checkFile("big.ts", cwd, { ...cfg, deny: ["big.ts"] }, new Set())).toBeUndefined();
		expect(await checkFile("big.ts", cwd, cfg, new Set([join(cwd, "big.ts")]))).toBeUndefined();
	});
	test("directories and special files are never opened", async () => {
		const cwd = await project();
		expect(await checkFile(".", cwd, cfg, new Set())).toBeUndefined();
		if (process.platform !== "win32") {
			expect(await checkFile("/dev/zero", cwd, cfg, new Set())).toBeUndefined();
			expect(await checkToolCall("bash", { command: "cat /dev/zero" }, cwd, cfg, new Set())).toBeUndefined();
		}
	});
	test("an error while checking allows the read", async () => {
		const cwd = await project();
		expect(await checkFile("big.ts", cwd, null as any, new Set())).toBeUndefined();
	});
});

describe("checkToolCall", () => {
	test("read: whole big file blocked, targeted reads pass", async () => {
		const cwd = await project();
		expect(await checkToolCall("read", { path: "big.ts" }, cwd, cfg, new Set())).toContain("bulk_read");
		expect(await checkToolCall("read", { path: "big.ts", limit: 10 }, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("read", { path: "big.ts", limit: 20 }, cwd, cfg, new Set())).toBeUndefined();
		// a limit over the threshold is a whole read in disguise, with or without an offset
		expect(await checkToolCall("read", { path: "big.ts", limit: 100000 }, cwd, cfg, new Set())).toContain("bulk_read");
		expect(await checkToolCall("read", { path: "big.ts", offset: 1, limit: 21 }, cwd, cfg, new Set())).toContain("at most 20 lines");
		expect(await checkToolCall("read", { path: "big.ts", offset: 1 }, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("read", { path: "" }, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("read", {}, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("read", undefined, cwd, cfg, new Set())).toBeUndefined();
	});
	test("bash: plain cat of a big file is blocked, piped or small passes", async () => {
		const cwd = await project();
		expect(await checkToolCall("bash", { command: "cat big.ts" }, cwd, cfg, new Set())).toContain("bulk_read");
		expect(await checkToolCall("bash", { command: "cat small.ts big.ts" }, cwd, cfg, new Set())).toContain("big.ts");
		expect(await checkToolCall("bash", { command: "cat big.ts | rg x" }, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("bash", { command: "cat small.ts" }, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("bash", { command: "ls" }, cwd, cfg, new Set())).toBeUndefined();
		expect(await checkToolCall("bash", {}, cwd, cfg, new Set())).toBeUndefined();
	});
	test("other tools pass", async () => {
		expect(await checkToolCall("write", { path: "big.ts" }, tmp(), cfg, new Set())).toBeUndefined();
	});
	test("the reason names the threshold", () => {
		expect(blockReason("a", "30 lines", 20)).toContain("minLines=20");
	});
});
