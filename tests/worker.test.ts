import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, READER } from "../extensions/core/config.ts";
import { resolveModel, runWorker } from "../extensions/core/worker.ts";
import { fakeRegistry } from "./helpers.ts";

const profile = (model = "p/m", timeoutMs = 30_000) => ({ ...DEFAULT_CONFIG.profiles[READER]!, model, timeoutMs });

describe("resolveModel", () => {
	test("explains each way it can fail", () => {
		expect(resolveModel(fakeRegistry(), profile(""))).toEqual({ error: expect.stringContaining("no worker model chosen") });
		expect(resolveModel(fakeRegistry({}, { known: false }), profile())).toEqual({ error: expect.stringContaining("not known to pi") });
		expect(resolveModel(fakeRegistry({}, { auth: false }), profile())).toEqual({ error: expect.stringContaining("no credentials") });
		expect(resolveModel(fakeRegistry(), profile())).toEqual({ model: { provider: "p", id: "m" } });
	});
});

describe("runWorker", () => {
	test("asks once with the profile's settings and reports usage", async () => {
		const reg = fakeRegistry({ text: "- ok" });
		const r = await runWorker(reg, profile(), "hello");
		expect(r).toEqual({ ok: true, text: "- ok", model: "p/m", inputTokens: 1000, outputTokens: 50, usd: 0, truncated: false });
		expect(await runWorker(fakeRegistry({ text: "x", usd: 0.004 }), profile(), "q")).toMatchObject({ usd: 0.004 });
		expect(reg.calls[0]!.context.systemPrompt).toContain("code analyst");
		expect(reg.calls[0]!.context.messages[0]).toMatchObject({ role: "user", content: "hello" });
		expect(reg.calls[0]!.options).toMatchObject({ temperature: 0.2, maxTokens: 4000, reasoning: "minimal" });
		const off = fakeRegistry();
		await runWorker(off, { ...profile(), reasoning: "off" }, "q");
		expect("reasoning" in off.calls[0]!.options).toBe(false);
	});
	test("reports a cut-off answer", async () => {
		expect(await runWorker(fakeRegistry({ text: "x", stopReason: "length" }), profile(), "q")).toMatchObject({ ok: true, truncated: true });
	});
	test("errors, empty answers and exceptions become results", async () => {
		expect(await runWorker(fakeRegistry({ stopReason: "error", errorMessage: "boom" }), profile(), "q")).toEqual({ ok: false, error: "worker p/m failed: boom" });
		expect(await runWorker(fakeRegistry({ stopReason: "aborted" }), profile(), "q")).toEqual({ ok: false, error: "worker p/m failed: aborted" });
		expect(await runWorker(fakeRegistry({ text: "  " }), profile(), "q")).toEqual({ ok: false, error: "worker p/m returned nothing" });
		expect(await runWorker(fakeRegistry({ throws: new Error("net") }), profile(), "q")).toEqual({ ok: false, error: "worker p/m failed: net" });
		expect(await runWorker(fakeRegistry({ throws: "plain" as any }), profile(), "q")).toEqual({ ok: false, error: "worker p/m failed: plain" });
		expect(await runWorker(fakeRegistry(), profile(""), "q")).toMatchObject({ ok: false });
	});
	test("a slow worker times out with advice to split", async () => {
		const r = await runWorker(fakeRegistry({ text: "late", delayMs: 3000 }), profile("p/m", 1000), "q");
		expect(r).toEqual({ ok: false, error: expect.stringContaining("timed out after 1s") });
	});
	test("a timeout that surfaces as an exception is still a timeout", async () => {
		const reg = fakeRegistry();
		reg.streamSimple = (_m: any, _c: any, o: any) => ({ result: () => new Promise((_res, rej) => o.signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true })) });
		expect(await runWorker(reg, profile("p/m", 1000), "q")).toEqual({ ok: false, error: expect.stringContaining("timed out") });
	});
	test("the caller's abort stops the call", async () => {
		const ac = new AbortController();
		const reg = fakeRegistry();
		reg.streamSimple = (_m: any, _c: any, o: any) => ({ result: () => new Promise((_res, rej) => o.signal.addEventListener("abort", () => rej(new Error("stopped")), { once: true })) });
		const p = runWorker(reg, profile(), "q", ac.signal);
		ac.abort();
		expect(await p).toEqual({ ok: false, error: "worker p/m failed: stopped" });
		const done = new AbortController();
		done.abort();
		expect(await runWorker(reg, profile(), "q", done.signal)).toEqual({ ok: false, error: "cancelled" });
	});
});
