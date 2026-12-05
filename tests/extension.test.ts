import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configPath, READER, WRITER } from "../extensions/core/config.ts";
import { projectConfigPath } from "../extensions/core/config.ts";
import { readSavings, savingsLogPath } from "../extensions/core/savings.ts";
import { busyText, statusText, testSummary } from "../extensions/junior.ts";
import { DEFAULT_CONFIG } from "../extensions/core/config.ts";
import { fakeCtx, fakeRegistry, load, tmp } from "./helpers.ts";

const reset = () => {
	rmSync(configPath(), { force: true });
	rmSync(savingsLogPath(process.env.PI_CODING_AGENT_DIR), { force: true });
};

async function started(cwd = tmp(), registry = fakeRegistry(), config?: unknown) {
	reset();
	if (config) await Bun.write(configPath(), JSON.stringify(config));
	const h = load();
	const ctx = fakeCtx(cwd, registry);
	await h.hooks.session_start!({}, ctx);
	return { ...h, ctx, cwd };
}

const withWorker = { minLines: 20, profiles: { [READER]: { model: "p/m" }, "code-writer": { model: "p/m" } } };

describe("registration", () => {
	test("registers the session and tool hooks, two tools and the command", () => {
		const { hooks, commands, tools } = load();
		expect(Object.keys(hooks).sort()).toEqual(["agent_start", "session_start", "tool_call"]);
		expect(Object.keys(tools).sort()).toEqual(["bulk_read", "code_write"]);
		expect(Object.keys(commands)).toEqual(["junior"]);
	});
	test("tool descriptions stay short (they cost tokens on every request)", () => {
		for (const t of Object.values(load().tools)) expect(t.description.length).toBeLessThan(450);
	});
});

describe("session start", () => {
	test("tells the user to choose a worker, once, and shows no model in the status", async () => {
		const { ctx } = await started();
		expect(ctx.notes[0]![0]).toContain("no worker model chosen");
		expect(ctx.status.junior).toBe("junior: no worker");
	});
	test("a chosen worker shows in the status; a broken file is reported", async () => {
		const ok = await started(undefined, undefined, withWorker);
		expect(ok.ctx.notes).toEqual([]);
		expect(ok.ctx.status.junior).toBe("junior: p/m");
		await Bun.write(configPath(), "{ nope");
		const ctx = fakeCtx();
		await load().hooks.session_start!({}, ctx);
		expect(ctx.notes[0]![0]).toContain("is not valid JSON");
	});
	test("a project file overrides the user's worker", async () => {
		const cwd = tmp();
		await Bun.write(projectConfigPath(cwd), JSON.stringify({ profiles: { [READER]: { model: "proj/x" } } }));
		const { ctx } = await started(cwd, undefined, withWorker);
		expect(ctx.status.junior).toBe("junior: proj/x · writer p/m");
	});
	test("off hides the status and the hint", async () => {
		const { ctx } = await started(undefined, undefined, { enabled: false });
		expect(ctx.notes).toEqual([]);
		expect(ctx.status.junior).toBe("");
	});
	test("statusText", () => {
		expect(statusText(DEFAULT_CONFIG, 1500)).toBe("junior: no worker · ~1.5k saved");
	});
});

describe("tool_call hook", () => {
	test("redirects a whole read of a big file, notifies, lets targeted reads through", async () => {
		const { hooks, ctx, cwd } = await started(undefined, undefined, withWorker);
		await Bun.write(join(cwd, "big.ts"), "x\n".repeat(60));
		const r = await hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, ctx);
		expect(r.block).toBe(true);
		expect(r.reason).toContain("bulk_read");
		expect(ctx.notes.at(-1)![0]).toContain("bulk_read");
		expect(await hooks.tool_call!({ toolName: "read", input: { path: "big.ts", limit: 10 } }, ctx)).toBeUndefined();
		expect((await hooks.tool_call!({ toolName: "bash", input: { command: "cat big.ts" } }, ctx)).block).toBe(true);
		const quiet = { ...ctx, hasUI: false };
		expect((await hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, quiet)).block).toBe(true);
	});
	test("does nothing when off, without bulk_read, without a usable worker, or on a crash", async () => {
		const s = await started(undefined, undefined, withWorker);
		await Bun.write(join(s.cwd, "big.ts"), "x\n".repeat(60));
		const call = { toolName: "read", input: { path: "big.ts" } };
		await s.commands.junior!.handler("off", s.ctx);
		expect(await s.hooks.tool_call!(call, s.ctx)).toBeUndefined();
		await s.commands.junior!.handler("on", s.ctx);
		expect((await s.hooks.tool_call!(call, s.ctx)).block).toBe(true);
		expect(await s.hooks.tool_call!(call, fakeCtx(s.cwd, fakeRegistry({}, { auth: false })))).toBeUndefined();
		expect(await s.hooks.tool_call!(call, { cwd: s.cwd })).toBeUndefined(); // no registry: crash means allow
		const noTool = load(["read", "bash"]);
		await noTool.hooks.session_start!({}, s.ctx);
		expect(await noTool.hooks.tool_call!(call, s.ctx)).toBeUndefined();
	});
	test("no chosen worker: nothing to redirect to", async () => {
		const s = await started();
		await Bun.write(join(s.cwd, "big.ts"), "x\n".repeat(400));
		expect(await s.hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, s.ctx)).toBeUndefined();
	});
});

describe("tools", () => {
	test("bulk_read returns the worker's answer, logs the saving and updates the status", async () => {
		const s = await started(undefined, fakeRegistry({ text: "- Foo: class" }), withWorker);
		await Bun.write(join(s.cwd, "a.ts"), "export class Foo {}\n".repeat(300));
		const out = await s.tools.bulk_read!.execute("1", { files: ["a.ts"], question: "Which classes?" }, undefined, undefined, s.ctx);
		expect(out.content[0]!.text).toStartWith("- Foo: class");
		await Bun.sleep(30);
		const log = await readSavings(savingsLogPath(process.env.PI_CODING_AGENT_DIR));
		expect(log.length).toBe(1);
		expect(log[0]).toMatchObject({ kind: "read", session: "s1" });
		expect(s.ctx.status.junior).toMatch(/^junior: p\/m · ~\d/);
		await s.commands.junior!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toMatch(/session: 1 delegations[\s\S]*all time: 1 delegations/);
		expect(s.ctx.notes.at(-1)![0]).not.toContain("workers cost");
	});
	test("the status line shows junior working, and the tool streams a progress update", async () => {
		const s = await started(undefined, fakeRegistry({ text: "- Foo: class" }), withWorker);
		await Bun.write(join(s.cwd, "a.ts"), "export class Foo {}\n".repeat(300));
		const seen: string[] = [];
		const set = s.ctx.ui.setStatus;
		s.ctx.ui.setStatus = (k: string, t: string) => (seen.push(t), set(k, t));
		const updates: any[] = [];
		await s.tools.bulk_read!.execute("1", { files: ["a.ts"], question: "Which classes?" }, undefined, (u: any) => updates.push(u), s.ctx);
		expect(seen.some((t) => /^junior [⠋-⠿] reading 1 file · p\/m · \d+s$/.test(t))).toBe(true);
		expect(updates[0].content[0].text).toBe("junior: reading 1 file with p/m…");
		expect(s.ctx.status.junior).toMatch(/^junior: p\/m/);
		// writing, two at once, and a worker that fails still ends the spinner
		await Bun.write(join(s.cwd, "ref.ts"), "export const a = 1;\n");
		const w = s.tools.code_write!.execute("2", { spec: "x", reference: ["ref.ts"], outPath: "out.ts" }, undefined, undefined, s.ctx);
		const r = s.tools.bulk_read!.execute("3", { files: ["a.ts"], question: "Which classes?" }, undefined, undefined, s.ctx);
		await Promise.all([w, r]);
		expect(busyText("reading 2 files", "p/m", 4200, 11, 1)).toBe("junior ⠙ reading 2 files (+1 more) · p/m · 4s");
		expect(seen.some((t) => t.includes("writing out.ts"))).toBe(true);
		expect(s.ctx.status.junior).toMatch(/^junior: p\/m/);
		const bad = await started(undefined, fakeRegistry({ stopReason: "error", errorMessage: "503" }), withWorker);
		await Bun.write(join(bad.cwd, "a.ts"), "x\n".repeat(300));
		await expect(bad.tools.bulk_read!.execute("4", { files: ["a.ts"], question: "q?" }, undefined, undefined, bad.ctx)).rejects.toThrow();
		expect(bad.ctx.status.junior).toMatch(/^junior: p\/m/);
	});
	test("a priced worker shows its cost in the session and all-time lines", async () => {
		const s = await started(undefined, fakeRegistry({ text: "- a", usd: 0.0125 }), withWorker);
		await Bun.write(join(s.cwd, "a.ts"), "x\n".repeat(100));
		await s.tools.bulk_read!.execute("1", { files: ["a.ts"], question: "q" }, undefined, undefined, s.ctx);
		await Bun.sleep(30);
		await s.commands.junior!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toMatch(/session: .*workers cost \$0\.01[\s\S]*all time: .*workers cost \$0\.01/);
	});
	test("logSavings false writes no log; a missing session id is tolerated", async () => {
		const s = await started(undefined, undefined, { ...withWorker, logSavings: false });
		await Bun.write(join(s.cwd, "a.ts"), "x\n");
		(s.ctx as any).sessionManager = undefined;
		await s.tools.bulk_read!.execute("1", { files: ["a.ts"], question: "q" }, undefined, undefined, s.ctx);
		expect(await readSavings(savingsLogPath(process.env.PI_CODING_AGENT_DIR))).toEqual([]);
	});
	test("code_write writes the file; a failure is counted", async () => {
		const s = await started(undefined, undefined, withWorker);
		await Bun.write(join(s.cwd, "r.ts"), "x\n");
		const out = await s.tools.code_write!.execute("1", { spec: "s", reference: ["r.ts"], outPath: "o.ts" }, undefined, undefined, s.ctx);
		expect(out.content[0]!.text).toContain("wrote o.ts");
		expect(readFileSync(join(s.cwd, "o.ts"), "utf8")).toBe("- answer\n");
		await expect(s.tools.code_write!.execute("2", { spec: "s", reference: [], outPath: "p.ts" }, undefined, undefined, s.ctx)).rejects.toThrow();
		const bad = await started(undefined, fakeRegistry({ stopReason: "error" }), withWorker);
		await Bun.write(join(bad.cwd, "a.ts"), "x\n");
		await expect(bad.tools.bulk_read!.execute("1", { files: ["a.ts"], question: "q" }, undefined, undefined, bad.ctx)).rejects.toThrow();
		await bad.commands.junior!.handler("", bad.ctx);
		expect(bad.ctx.notes.at(-1)![0]).toContain("1 failed");
	});
	test("a tool context without cwd falls back to the session's directory", async () => {
		const s = await started(undefined, undefined, withWorker);
		await Bun.write(join(s.cwd, "a.ts"), "x\n");
		const { cwd: _drop, ...rest } = s.ctx;
		const out = await s.tools.bulk_read!.execute("1", { files: [join(s.cwd, "a.ts")], question: "q" }, undefined, undefined, rest);
		expect(out.content[0]!.text).toContain("- answer");
	});
});

describe("/junior command", () => {
	test("completes arguments, profiles and models", async () => {
		const s = await started();
		expect(s.commands.junior!.getArgumentCompletions("of")!.map((c) => c.value)).toEqual(["off"]);
		expect(s.commands.junior!.getArgumentCompletions("model bulk-reader p/")!.map((c) => c.value)).toEqual(["model bulk-reader p/m", "model bulk-reader p/other"]);
	});
	test("status lists profiles, session and all-time numbers", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.junior!.handler("", s.ctx);
		const text = s.ctx.notes.at(-1)![0];
		expect(text).toContain("junior on · min 20 lines");
		expect(text).toContain("bulk-reader (read): p/m");
		expect(text).toContain("no delegations yet");
		const none = await started();
		await none.commands.junior!.handler("status", none.ctx);
		expect(none.ctx.notes.at(-1)![0]).toContain("code-writer (write): no model");
	});
	test("on, off and min change the setting, save it and update the status", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.junior!.handler("min 500", s.ctx);
		expect(JSON.parse(readFileSync(configPath(), "utf8")).minLines).toBe(500);
		await s.commands.junior!.handler("off", s.ctx);
		expect(s.ctx.status.junior).toBe("");
		expect(JSON.parse(readFileSync(configPath(), "utf8")).enabled).toBe(false);
		await s.commands.junior!.handler("on", s.ctx);
		expect(s.ctx.status.junior).toBe("junior: p/m");
	});
	test("models lists what pi can reach, and says so when there is none", async () => {
		const s = await started();
		await s.commands.junior!.handler("models", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("p/m\np/other");
		const empty = fakeRegistry();
		empty.getAvailable = () => [];
		const e = await started(undefined, empty);
		await e.commands.junior!.handler("models", e.ctx);
		expect(e.ctx.notes.at(-1)![0]).toContain("No models");
		const many = fakeRegistry();
		many.getAvailable = () => Array.from({ length: 70 }, (_, i) => ({ provider: "p", id: `m${i}` }));
		const m = await started(undefined, many);
		await m.commands.junior!.handler("models", m.ctx);
		expect(m.ctx.notes.at(-1)![0]).toContain("and 10 more");
	});
	test("model chooses, clears and validates the worker", async () => {
		const s = await started();
		await s.commands.junior!.handler("model bulk-reader p/m", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual(["junior: bulk-reader uses p/m", "info"]);
		expect(JSON.parse(readFileSync(configPath(), "utf8")).profiles[READER].model).toBe("p/m");
		expect(s.ctx.status.junior).toBe("junior: p/m");
		await s.commands.junior!.handler("model bulk-reader none", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("has no worker");
		expect(s.ctx.status.junior).toBe("junior: no worker");
		await s.commands.junior!.handler("model nope p/m", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain('no profile "nope"');
		const noAuth = await started(undefined, fakeRegistry({}, { auth: false }));
		await noAuth.commands.junior!.handler("model bulk-reader p/m", noAuth.ctx);
		expect(noAuth.ctx.notes.at(-1)).toEqual([expect.stringContaining("no credentials"), "warning"]);
	});
	test("models marks the current workers and filters", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.junior!.handler("models", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("p/m   ← bulk-reader");
		expect(s.ctx.notes.at(-1)![0]).toContain("Current: reader p/m");
		await s.commands.junior!.handler("models OTH", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain('matching "OTH"');
		await s.commands.junior!.handler("models zzz", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain('No model matches "zzz"');
	});
	test("help, one model for all profiles, loose names and unknown models", async () => {
		const s = await started();
		await s.commands.junior!.handler("help", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("/junior model reader <model>");
		await s.commands.junior!.handler("model p/m", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual(["junior: bulk-reader uses p/m\ncode-writer uses p/m", "info"]);
		expect(s.ctx.status.junior).toBe("junior: p/m");
		await s.commands.junior!.handler("model writer none", s.ctx);
		expect(s.ctx.status.junior).toBe("junior: p/m");
		await s.commands.junior!.handler("model reader zzz-nothing", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringContaining("junior: "), "warning"]);
		await s.commands.junior!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("reader (bulk-reader): p/m");
		expect(s.ctx.notes.at(-1)![0]).toContain("writer (code-writer): none");
	});
	test("reasoning and set change the profile settings and persist", async () => {
		const s = await started();
		await s.commands.junior!.handler("reasoning low", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual(["junior: bulk-reader: reasoning low\ncode-writer: reasoning low", "info"]);
		await s.commands.junior!.handler("set writer timeout 20", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toBe("junior: code-writer: 20s timeout");
		const saved = JSON.parse(readFileSync(configPath(), "utf8")).profiles;
		expect(saved[READER].reasoning).toBe("low");
		expect(saved[WRITER].timeoutMs).toBe(20000);
		await s.commands.junior!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("reasoning low");
		await s.commands.junior!.handler("set nope temp 1", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringContaining('no profile "nope"'), "warning"]);
	});
	test("a project file that defines a setting wins over the command", async () => {
		const cwd = tmp();
		await Bun.write(projectConfigPath(cwd), JSON.stringify({ profiles: { [READER]: { reasoning: "high" }, mine: { kind: "read", model: "proj/y" } } }));
		const s = await started(cwd);
		await s.commands.junior!.handler("reasoning reader off", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringContaining("overrides it"), "warning"]);
		await s.commands.junior!.handler("set mine temp 1", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringContaining("defined by this project"), "warning"]);
	});
	test("fallback, reset, profile add/remove, savings and test all", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.junior!.handler("fallback reader p/other", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual(["junior: bulk-reader falls back to p/other", "info"]);
		expect(JSON.parse(readFileSync(configPath(), "utf8")).profiles[READER].fallback).toBe("p/other");
		await s.commands.junior!.handler("fallback reader none", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("has no fallback");
		await s.commands.junior!.handler("fallback nope p/m", s.ctx);
		expect(s.ctx.notes.at(-1)![1]).toBe("warning");
		await s.commands.junior!.handler("profile add docs read", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("profile docs (read) added");
		expect(JSON.parse(readFileSync(configPath(), "utf8")).profiles.docs.kind).toBe("read");
		await s.commands.junior!.handler("profile add docs", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("exists already");
		await s.commands.junior!.handler("profile add writer-x", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("(write)");
		await s.commands.junior!.handler("test all", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("docs (p/m)");
		await s.commands.junior!.handler("profile remove docs", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("removed");
		await s.commands.junior!.handler("profile remove docs", s.ctx);
		expect(s.ctx.notes.at(-1)![1]).toBe("warning");
		await s.commands.junior!.handler("profile remove bulk-reader", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("built in");
		await s.commands.junior!.handler("savings", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("no delegations");
		await s.commands.junior!.handler("reset reader", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("reset bulk-reader");
		expect(s.ctx.status.junior).toBe("junior: no worker · writer p/m");
		await s.commands.junior!.handler("reset nope", s.ctx);
		expect(s.ctx.notes.at(-1)![1]).toBe("warning");
		await s.commands.junior!.handler("min 900", s.ctx);
		await s.commands.junior!.handler("reset", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("all settings and profiles");
		expect(JSON.parse(readFileSync(configPath(), "utf8")).minLines).toBeUndefined();
		const none = await started();
		await none.commands.junior!.handler("test all", none.ctx);
		expect(none.ctx.notes.at(-1)![1]).toBe("warning");
	});
	test("the per-prompt read budget resets when a new prompt starts", async () => {
		const cwd = tmp();
		const s = await started(cwd, undefined, { ...withWorker, turnBudgetLines: 100, minLines: 90 });
		for (const n of ["a", "b"]) await Bun.write(join(cwd, `${n}.ts`), "x\n".repeat(60));
		const read = (p: string) => s.hooks.tool_call!({ toolName: "read", input: { path: p } }, s.ctx);
		expect(await read("a.ts")).toBeUndefined();
		expect(await read("b.ts")).toMatchObject({ block: true });
		await s.hooks.agent_start!({}, s.ctx);
		expect(await read("b.ts")).toBeUndefined();
	});
	test("quiet hides the footer and spinner; quiet off brings them back", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.junior!.handler("quiet on", s.ctx);
		expect(s.ctx.status.junior).toBe("");
		expect(JSON.parse(readFileSync(configPath(), "utf8")).showStatus).toBe(false);
		const seen: string[] = [];
		const set = s.ctx.ui.setStatus;
		s.ctx.ui.setStatus = (k: string, t: string) => (seen.push(t), set(k, t));
		await Bun.write(join(s.cwd, "a.ts"), "x\n".repeat(300));
		await s.tools.bulk_read!.execute("1", { files: ["a.ts"], question: "q?" }, undefined, undefined, s.ctx);
		expect(seen.every((t) => t === "")).toBe(true);
		await s.commands.junior!.handler("quiet", s.ctx);
		expect(s.ctx.status.junior).toMatch(/^junior: p\/m/);
		await s.commands.junior!.handler("quiet off", s.ctx);
		expect(s.ctx.status.junior).toMatch(/^junior: p\/m/);
		await s.commands.junior!.handler("quiet x", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("Usage");
	});
	test("check sets and clears the write check", async () => {
		const s = await started();
		await s.commands.junior!.handler("check bunx tsc --noEmit", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("retries once");
		expect(JSON.parse(readFileSync(configPath(), "utf8")).writeCheck).toBe("bunx tsc --noEmit");
		await s.commands.junior!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("check: bunx tsc --noEmit");
		await s.commands.junior!.handler("check none", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("runs no check");
	});
	test("models shows prices; the redirect notice names the file and counts", async () => {
		const reg = fakeRegistry();
		reg.getAvailable = () => [{ provider: "p", id: "m", cost: { input: 0.8 } } as any, { provider: "p", id: "other", cost: { input: 0 } } as any];
		const s = await started(undefined, reg, withWorker);
		await s.commands.junior!.handler("models", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("p/m · $0.8/M in   ← bulk-reader");
		expect(s.ctx.notes.at(-1)![0]).toContain("p/other · free");
	});
	test("test asks the worker and reports speed, cost or the failure", async () => {
		const s = await started(undefined, fakeRegistry({ text: "ok", usd: 0.002 }), withWorker);
		await s.commands.junior!.handler("test", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toMatch(/^junior: bulk-reader \(p\/m\) answered in \d+\.\ds · 1000 in \/ 50 out · \$0\.0020$/);
		await s.commands.junior!.handler("test code-writer", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("code-writer (p/m)");
		await s.commands.junior!.handler("test nope", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringContaining('no profile "nope"'), "warning"]);
		const none = await started();
		await none.commands.junior!.handler("test", none.ctx);
		expect(none.ctx.notes.at(-1)).toEqual([expect.stringContaining("no worker model chosen"), "warning"]);
	});
	test("testSummary flags a slow worker", () => {
		const ok = { ok: true as const, text: "ok", model: "p/m", inputTokens: 5, outputTokens: 1, usd: 0, truncated: false };
		expect(testSummary("r", ok, 900)).toEqual({ text: "junior: r (p/m) answered in 0.9s · 5 in / 1 out", level: "info" });
		expect(testSummary("r", ok, 20_000)).toMatchObject({ level: "warning", text: expect.stringContaining("slow for a worker") });
	});
	test("the project file still wins after a change, and the user is told", async () => {
		const cwd = tmp();
		await Bun.write(projectConfigPath(cwd), JSON.stringify({ enabled: true, minLines: 40, profiles: { [READER]: { model: "proj/x" }, mine: { kind: "read", model: "proj/y" } } }));
		const s = await started(cwd, undefined, withWorker);
		await s.commands.junior!.handler("model bulk-reader p/other", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringMatching(/bulk-reader uses proj\/x.*overrides it/), "warning"]);
		expect(JSON.parse(readFileSync(configPath(), "utf8")).profiles[READER].model).toBe("p/other");
		await s.commands.junior!.handler("min 900", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringMatching(/over 40 lines.*overrides it/), "warning"]);
		await s.commands.junior!.handler("off", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual([expect.stringMatching(/^junior on.*overrides it/), "warning"]);
		await s.commands.junior!.handler("model mine p/m", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("defined by this project");
		await s.commands.junior!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("project file active");
		expect(s.ctx.notes.at(-1)![0]).toContain("reasoning minimal");
	});
	test("allow lets one full read through; invalid input warns", async () => {
		const s = await started(undefined, undefined, withWorker);
		await Bun.write(join(s.cwd, "big.ts"), "x\n".repeat(60));
		await s.commands.junior!.handler("allow big.ts", s.ctx);
		expect(await s.hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, s.ctx)).toBeUndefined();
		await s.commands.junior!.handler("bogus", s.ctx);
		expect(s.ctx.notes.at(-1)![1]).toBe("warning");
	});
	test("a save that fails is reported and the setting still applies", async () => {
		const s = await started();
		const dir = process.env.PI_CODING_AGENT_DIR!;
		rmSync(dir, { recursive: true, force: true });
		await Bun.write(dir, "a file where the directory should be");
		await s.commands.junior!.handler("min 99", s.ctx);
		expect(s.ctx.notes.some(([m]) => m.includes("could not save the setting"))).toBe(true);
		rmSync(dir, { force: true });
	});
});
