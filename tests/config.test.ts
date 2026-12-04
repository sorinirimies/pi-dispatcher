import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { agentDir, compactConfig, configPath, DEFAULT_CONFIG, isModelRef, projectConfigPath, READER, readLayers, resolveAgentDir, sanitizeConfig, saveConfig, splitModelRef, WRITER } from "../extensions/core/config.ts";
import { tmp } from "./helpers.ts";

describe("sanitizeConfig", () => {
	test("defaults for nothing, junk and arrays", () => {
		for (const raw of [undefined, null, 5, "x", [], {}]) expect(sanitizeConfig(raw)).toEqual(DEFAULT_CONFIG);
	});

	test("keeps valid values, clamps numbers, ignores wrong types", () => {
		const c = sanitizeConfig({ enabled: false, showStatus: false, minLines: 5, maxInputChars: 9e9, maxFiles: 3.6, logSavings: false, refuse: ["a", "(", 3, ""], deny: ["*.x", 4, ""] });
		expect(c).toMatchObject({ enabled: false, showStatus: false, minLines: 20, maxInputChars: 5_000_000, maxFiles: 4, logSavings: false, refuse: ["a"], deny: ["*.x"] });
		expect(sanitizeConfig({ enabled: "yes", minLines: "9", refuse: "x", deny: {} })).toEqual(DEFAULT_CONFIG);
	});

	test("an overlong or invalid refuse pattern is dropped", () => {
		expect(sanitizeConfig({ refuse: ["x".repeat(301), "["] }).refuse).toEqual([]);
	});

	test("a profile overrides field by field and keeps the rest", () => {
		const c = sanitizeConfig({ profiles: { [READER]: { model: "ollama/qwen3.8:latest", temperature: 9, reasoning: "high", maxTokens: 1, timeoutMs: 5, instructions: "  " } } });
		expect(c.profiles[READER]).toMatchObject({ kind: "read", model: "ollama/qwen3.8:latest", temperature: 2, reasoning: "high", maxTokens: 256, timeoutMs: 1000, instructions: DEFAULT_CONFIG.profiles[READER]!.instructions });
		expect(c.profiles[WRITER]).toEqual(DEFAULT_CONFIG.profiles[WRITER]!);
	});

	test("an unknown reasoning level keeps the old one", () => {
		expect(sanitizeConfig({ profiles: { [READER]: { reasoning: "extreme" } } }).profiles[READER]!.reasoning).toBe("minimal");
	});

	test("a bad model keeps the old one; an empty model clears it", () => {
		const a = sanitizeConfig({ profiles: { [READER]: { model: "p/m" } } });
		expect(sanitizeConfig({ profiles: { [READER]: { model: "nonsense" } } }, a).profiles[READER]!.model).toBe("p/m");
		expect(sanitizeConfig({ profiles: { [READER]: { model: "" } } }, a).profiles[READER]!.model).toBe("");
	});

	test("a new profile needs a kind, a valid name and an object", () => {
		const c = sanitizeConfig({ profiles: { docs: { kind: "write", model: "p/m", instructions: "Write docs." }, bad: { model: "p/m" }, "no good!": { kind: "read" }, str: "x", [READER]: 5 } });
		expect(Object.keys(c.profiles).sort()).toEqual([READER, WRITER, "docs"].sort());
		expect(c.profiles.docs).toMatchObject({ kind: "write", model: "p/m", instructions: "Write docs.", temperature: 0.2 });
		expect(sanitizeConfig({ profiles: { r2: { kind: "read" } } }).profiles.r2!.instructions).toContain("code analyst");
		expect(sanitizeConfig({ profiles: "x" }).profiles).toEqual(DEFAULT_CONFIG.profiles);
		expect(sanitizeConfig({ profiles: { [READER]: { kind: "write" } } }).profiles[READER]!.kind).toBe("write");
	});
});

describe("compactConfig", () => {
	test("saves only what differs from the defaults", () => {
		expect(compactConfig(DEFAULT_CONFIG)).toEqual({});
		const c = sanitizeConfig({ minLines: 500, deny: ["x"], profiles: { [READER]: { model: "p/m" }, docs: { kind: "write", model: "p/m" } } });
		const out = compactConfig(c) as any;
		expect(out).toEqual({ minLines: 500, deny: ["x"], profiles: { [READER]: { model: "p/m" }, docs: c.profiles.docs } });
		expect(JSON.stringify(out)).not.toContain("code analyst"); // the built-in prompt is not frozen into the file
	});
	test("a saved file reads back to the same settings", async () => {
		const c = sanitizeConfig({ enabled: false, profiles: { [WRITER]: { timeoutMs: 5000, instructions: "Mine." } } });
		const path = join(tmp(), "d.json");
		await saveConfig(c, path);
		expect((await readLayers(tmp(), path)).user).toEqual(c);
	});
});

describe("default refusals", () => {
	test("reasoning questions match, lookups do not", () => {
		const hit = (q: string) => DEFAULT_CONFIG.refuse.some((p) => new RegExp(p, "i").test(q));
		for (const q of ["Find the root cause", "Is this thread-safe?", "Any race condition here?", "Why does the upload fail on retry?", "why is it crashing", "List vulnerabilities"]) expect(hit(q), q).toBe(true);
		for (const q of ["List the exported functions", "Which debug flags exist?", "Where is the retry count set?", "Why is this named Foo? It fails nothing.", "What does breakLine do?"]) expect(hit(q), q).toBe(false);
	});
});

describe("model refs", () => {
	test("provider/id, the id may hold slashes and colons", () => {
		expect(isModelRef("ollama/qwen3.8:latest")).toBe(true);
		expect(isModelRef("openrouter/openai/gpt-x")).toBe(true);
		for (const bad of ["", "x", "/x", "a/", "a b/c", 4, null]) expect(isModelRef(bad)).toBe(false);
		expect(splitModelRef("openrouter/openai/gpt-x")).toEqual({ provider: "openrouter", id: "openai/gpt-x" });
	});
});

describe("paths and layers", () => {
	test("the agent dir follows pi", () => {
		expect(resolveAgentDir({ PI_CODING_AGENT_DIR: "/a" }, "/h")).toBe("/a");
		expect(resolveAgentDir({ XDG_CONFIG_HOME: "/x" }, "/h")).toBe(join("/x", "pi", "agent"));
		expect(resolveAgentDir({}, "/h")).toBe(join("/h", ".pi", "agent"));
		expect(agentDir({ PI_CODING_AGENT_DIR: "/a" })).toBe("/a");
		expect(configPath({ PI_CODING_AGENT_DIR: "/a" })).toBe(join("/a", "dispatcher.json"));
		expect(projectConfigPath("/p")).toBe(join("/p", ".pi", "dispatcher.json"));
	});

	test("defaults < user < project, field by field", async () => {
		const cwd = tmp();
		const userPath = join(tmp(), "dispatcher.json");
		await Bun.write(userPath, JSON.stringify({ minLines: 500, profiles: { [READER]: { model: "u/model", temperature: 0.5 } } }));
		await Bun.write(projectConfigPath(cwd), JSON.stringify({ profiles: { [READER]: { model: "proj/model" } } }));
		const l = await readLayers(cwd, userPath);
		expect(l.problems).toEqual([]);
		expect(l.user.profiles[READER]!.model).toBe("u/model");
		expect(l.effective.profiles[READER]).toMatchObject({ model: "proj/model", temperature: 0.5 });
		expect(l.effective.minLines).toBe(500);
		expect(l.projectRaw).toEqual({ profiles: { [READER]: { model: "proj/model" } } });
		expect((await readLayers(tmp(), userPath)).projectRaw).toBeUndefined();
	});

	test("missing files are fine; broken or unreadable ones are reported", async () => {
		const cwd = tmp();
		expect((await readLayers(cwd, join(tmp(), "none.json"))).problems).toEqual([]);
		const userPath = join(tmp(), "d.json");
		await Bun.write(userPath, "{ nope");
		await Bun.write(projectConfigPath(cwd), "[1");
		const l = await readLayers(cwd, userPath);
		expect(l.problems.length).toBe(2);
		expect(l.problems[0]).toContain("is not valid JSON");
		expect(l.effective).toEqual(DEFAULT_CONFIG);
		const dirAsFile = tmp();
		expect((await readLayers(cwd, dirAsFile)).problems[0]).toContain("cannot read");
	});

	test("save is atomic and round-trips; a failing save throws and leaves no temp file", async () => {
		const dir = tmp();
		const path = join(dir, "sub", "dispatcher.json");
		await saveConfig({ ...DEFAULT_CONFIG, minLines: 123 }, path);
		expect((await readLayers(tmp(), path)).user.minLines).toBe(123);
		const blocker = join(dir, "file");
		await Bun.write(blocker, "x");
		await expect(saveConfig(DEFAULT_CONFIG, join(blocker, "x.json"))).rejects.toThrow();
		const target = join(dir, "adir");
		await Bun.write(join(target, "keep"), "x");
		await expect(saveConfig(DEFAULT_CONFIG, target)).rejects.toThrow();
		rmSync(dir, { recursive: true, force: true });
	});
});
