import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { configPath, READER } from "../extensions/core/config.ts";
import { projectConfigPath } from "../extensions/core/config.ts";
import { readSavings, savingsLogPath } from "../extensions/core/savings.ts";
import { statusText } from "../extensions/dispatcher.ts";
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
		expect(Object.keys(hooks).sort()).toEqual(["session_start", "tool_call"]);
		expect(Object.keys(tools).sort()).toEqual(["bulk_read", "code_write"]);
		expect(Object.keys(commands)).toEqual(["dispatcher"]);
	});
	test("tool descriptions stay short (they cost tokens on every request)", () => {
		for (const t of Object.values(load().tools)) expect(t.description.length).toBeLessThan(450);
	});
});

describe("session start", () => {
	test("tells the user to choose a worker, once, and shows no model in the status", async () => {
		const { ctx } = await started();
		expect(ctx.notes[0]![0]).toContain("no worker model chosen");
		expect(ctx.status.dispatcher).toBe("dispatcher: no worker");
	});
	test("a chosen worker shows in the status; a broken file is reported", async () => {
		const ok = await started(undefined, undefined, withWorker);
		expect(ok.ctx.notes).toEqual([]);
		expect(ok.ctx.status.dispatcher).toBe("dispatcher: p/m");
		await Bun.write(configPath(), "{ nope");
		const ctx = fakeCtx();
		await load().hooks.session_start!({}, ctx);
		expect(ctx.notes[0]![0]).toContain("is not valid JSON");
	});
	test("a project file overrides the user's worker", async () => {
		const cwd = tmp();
		await Bun.write(projectConfigPath(cwd), JSON.stringify({ profiles: { [READER]: { model: "proj/x" } } }));
		const { ctx } = await started(cwd, undefined, withWorker);
		expect(ctx.status.dispatcher).toBe("dispatcher: proj/x");
	});
	test("off hides the status and the hint", async () => {
		const { ctx } = await started(undefined, undefined, { enabled: false });
		expect(ctx.notes).toEqual([]);
		expect(ctx.status.dispatcher).toBe("");
	});
	test("statusText", () => {
		expect(statusText(DEFAULT_CONFIG, 1500)).toBe("dispatcher: no worker · ~1.5k saved");
	});
});

describe("tool_call hook", () => {
	test("redirects a whole read of a big file, notifies, lets targeted reads through", async () => {
		const { hooks, ctx, cwd } = await started(undefined, undefined, withWorker);
		await Bun.write(join(cwd, "big.ts"), "x\n".repeat(60));
		const r = await hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, ctx);
		expect(r.block).toBe(true);
		expect(r.reason).toContain("bulk_read");
		expect(ctx.notes.at(-1)![0]).toContain("redirected");
		expect(await hooks.tool_call!({ toolName: "read", input: { path: "big.ts", limit: 10 } }, ctx)).toBeUndefined();
		expect((await hooks.tool_call!({ toolName: "bash", input: { command: "cat big.ts" } }, ctx)).block).toBe(true);
		const quiet = { ...ctx, hasUI: false };
		expect((await hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, quiet)).block).toBe(true);
	});
	test("does nothing when off, without bulk_read, without a usable worker, or on a crash", async () => {
		const s = await started(undefined, undefined, withWorker);
		await Bun.write(join(s.cwd, "big.ts"), "x\n".repeat(60));
		const call = { toolName: "read", input: { path: "big.ts" } };
		await s.commands.dispatcher!.handler("off", s.ctx);
		expect(await s.hooks.tool_call!(call, s.ctx)).toBeUndefined();
		await s.commands.dispatcher!.handler("on", s.ctx);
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
		expect(s.ctx.status.dispatcher).toMatch(/^dispatcher: p\/m · ~\d/);
		await s.commands.dispatcher!.handler("status", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toMatch(/session: 1 delegations[\s\S]*all time: 1 delegations/);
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
		await bad.commands.dispatcher!.handler("", bad.ctx);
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

describe("/dispatcher command", () => {
	test("completes arguments, profiles and models", async () => {
		const s = await started();
		expect(s.commands.dispatcher!.getArgumentCompletions("of")!.map((c) => c.value)).toEqual(["off"]);
		expect(s.commands.dispatcher!.getArgumentCompletions("model bulk-reader p/")!.map((c) => c.value)).toEqual(["model bulk-reader p/m", "model bulk-reader p/other"]);
	});
	test("status lists profiles, session and all-time numbers", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.dispatcher!.handler("", s.ctx);
		const text = s.ctx.notes.at(-1)![0];
		expect(text).toContain("dispatcher on · min 20 lines");
		expect(text).toContain("bulk-reader (read): p/m");
		expect(text).toContain("no delegations yet");
		const none = await started();
		await none.commands.dispatcher!.handler("status", none.ctx);
		expect(none.ctx.notes.at(-1)![0]).toContain("code-writer (write): no model");
	});
	test("on, off and min change the setting, save it and update the status", async () => {
		const s = await started(undefined, undefined, withWorker);
		await s.commands.dispatcher!.handler("min 500", s.ctx);
		expect(JSON.parse(readFileSync(configPath(), "utf8")).minLines).toBe(500);
		await s.commands.dispatcher!.handler("off", s.ctx);
		expect(s.ctx.status.dispatcher).toBe("");
		expect(JSON.parse(readFileSync(configPath(), "utf8")).enabled).toBe(false);
		await s.commands.dispatcher!.handler("on", s.ctx);
		expect(s.ctx.status.dispatcher).toBe("dispatcher: p/m");
	});
	test("models lists what pi can reach, and says so when there is none", async () => {
		const s = await started();
		await s.commands.dispatcher!.handler("models", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("p/m\np/other");
		const empty = fakeRegistry();
		empty.getAvailable = () => [];
		const e = await started(undefined, empty);
		await e.commands.dispatcher!.handler("models", e.ctx);
		expect(e.ctx.notes.at(-1)![0]).toContain("No models");
		const many = fakeRegistry();
		many.getAvailable = () => Array.from({ length: 70 }, (_, i) => ({ provider: "p", id: `m${i}` }));
		const m = await started(undefined, many);
		await m.commands.dispatcher!.handler("models", m.ctx);
		expect(m.ctx.notes.at(-1)![0]).toContain("and 10 more");
	});
	test("model chooses, clears and validates the worker", async () => {
		const s = await started();
		await s.commands.dispatcher!.handler("model bulk-reader p/m", s.ctx);
		expect(s.ctx.notes.at(-1)).toEqual(["dispatcher: bulk-reader uses p/m", "info"]);
		expect(JSON.parse(readFileSync(configPath(), "utf8")).profiles[READER].model).toBe("p/m");
		expect(s.ctx.status.dispatcher).toBe("dispatcher: p/m");
		await s.commands.dispatcher!.handler("model bulk-reader none", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain("has no worker");
		expect(s.ctx.status.dispatcher).toBe("dispatcher: no worker");
		await s.commands.dispatcher!.handler("model nope p/m", s.ctx);
		expect(s.ctx.notes.at(-1)![0]).toContain('no profile "nope"');
		const noAuth = await started(undefined, fakeRegistry({}, { auth: false }));
		await noAuth.commands.dispatcher!.handler("model bulk-reader p/m", noAuth.ctx);
		expect(noAuth.ctx.notes.at(-1)).toEqual([expect.stringContaining("no credentials"), "warning"]);
	});
	test("allow lets one full read through; invalid input warns", async () => {
		const s = await started(undefined, undefined, withWorker);
		await Bun.write(join(s.cwd, "big.ts"), "x\n".repeat(60));
		await s.commands.dispatcher!.handler("allow big.ts", s.ctx);
		expect(await s.hooks.tool_call!({ toolName: "read", input: { path: "big.ts" } }, s.ctx)).toBeUndefined();
		await s.commands.dispatcher!.handler("bogus", s.ctx);
		expect(s.ctx.notes.at(-1)![1]).toBe("warning");
	});
	test("a save that fails is reported and the setting still applies", async () => {
		const s = await started();
		const dir = process.env.PI_CODING_AGENT_DIR!;
		rmSync(dir, { recursive: true, force: true });
		await Bun.write(dir, "a file where the directory should be");
		await s.commands.dispatcher!.handler("min 99", s.ctx);
		expect(s.ctx.notes.some(([m]) => m.includes("could not save the setting"))).toBe(true);
		rmSync(dir, { force: true });
	});
});
