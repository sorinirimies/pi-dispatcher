import { describe, expect, test } from "bun:test";
import { completions, matchModel, parseCommand, resolveProfile, USAGE } from "../extensions/command/parse.ts";

describe("parseCommand", () => {
	test("simple words", () => {
		expect(parseCommand(undefined)).toEqual({ kind: "status" });
		expect(parseCommand("  STATUS ")).toEqual({ kind: "status" });
		expect(parseCommand("enable")).toEqual({ kind: "on" });
		expect(parseCommand("on")).toEqual({ kind: "on" });
		expect(parseCommand("disable")).toEqual({ kind: "off" });
		expect(parseCommand("off")).toEqual({ kind: "off" });
		expect(parseCommand("models")).toEqual({ kind: "models" });
	});

	test("min takes 20 to 100000", () => {
		expect(parseCommand("min 400")).toEqual({ kind: "min", lines: 400 });
		for (const bad of ["min", "min 5", "min x", "min 1.5", "min 100001"]) expect(parseCommand(bad).kind).toBe("invalid");
	});

	test("model takes a profile and provider/id or none", () => {
		expect(parseCommand("model bulk-reader ollama/qwen3.8:latest")).toEqual({ kind: "model", profile: "bulk-reader", model: "ollama/qwen3.8:latest" });
		expect(parseCommand("model code-writer NONE")).toEqual({ kind: "model", profile: "code-writer", model: "" });
		expect(parseCommand("model x")).toMatchObject({ kind: "invalid" });
		expect(parseCommand("model")).toMatchObject({ kind: "invalid" });
		expect(parseCommand("model x nonsense")).toEqual({ kind: "model", profile: "x", model: "nonsense" });
		expect(parseCommand("model a b c")).toMatchObject({ kind: "invalid" });
	});

	test("model with one argument sets every profile", () => {
		expect(parseCommand("model anthropic/claude-haiku-5-5")).toEqual({ kind: "model", profile: "*", model: "anthropic/claude-haiku-5-5" });
		expect(parseCommand("model none")).toEqual({ kind: "model", profile: "*", model: "" });
		const bad = parseCommand("model haiku") as { message: string };
		expect(bad.message).toContain("/junior model reader haiku");
	});

	test("help and models filter", () => {
		expect(parseCommand("help")).toEqual({ kind: "help" });
		expect(parseCommand("models haiku 5")).toEqual({ kind: "models", filter: "haiku 5" });
		expect(parseCommand("models")).toEqual({ kind: "models", filter: undefined });
	});

	test("test takes an optional profile", () => {
		expect(parseCommand("test")).toEqual({ kind: "test", profile: undefined });
		expect(parseCommand("test code-writer")).toEqual({ kind: "test", profile: "code-writer" });
		expect(parseCommand("test a b")).toMatchObject({ kind: "invalid" });
	});

	test("allow takes a path with spaces", () => {
		expect(parseCommand("allow my dir/a b.ts")).toEqual({ kind: "allow", path: "my dir/a b.ts" });
		expect(parseCommand("allow")).toMatchObject({ kind: "invalid" });
	});

	test("unknown options show the usage", () => {
		const c = parseCommand("bogus");
		expect(c.kind).toBe("invalid");
		expect((c as { message: string }).message).toContain(USAGE);
	});
});

describe("resolveProfile and matchModel", () => {
	const names = ["bulk-reader", "code-writer", "doc-writer"];
	test("profiles by name, alias or unique prefix", () => {
		expect(resolveProfile("bulk-reader", names)).toBe("bulk-reader");
		expect(resolveProfile("reader", names)).toBe("bulk-reader");
		expect(resolveProfile("WRITER", names)).toBe("code-writer");
		expect(resolveProfile("doc", names)).toBe("doc-writer");
		expect(resolveProfile("zz", names)).toBeUndefined();
		expect(resolveProfile("reader", ["x"])).toBeUndefined();
	});
	const ids = ["anthropic/claude-haiku-5.5", "anthropic/claude-opus-5", "github-copilot/claude-haiku-5.5"];
	test("models match loosely, and say so when ambiguous or unknown", () => {
		expect(matchModel("anthropic/claude-haiku-5.5", ids)).toEqual({ ok: true, model: "anthropic/claude-haiku-5.5" });
		expect(matchModel("anthropic/claude-haiku-5-5", ids)).toEqual({ ok: true, model: "anthropic/claude-haiku-5.5" });
		expect(matchModel("opus", ids)).toEqual({ ok: true, model: "anthropic/claude-opus-5" });
		const amb = matchModel("haiku", ids) as { ok: false; error: string };
		expect(amb.error).toContain("matches 2 models");
		expect((matchModel("gpt", ids) as { error: string }).error).toContain("No model matches");
		expect(matchModel("a/b", [])).toEqual({ ok: true, model: "a/b" });
		expect(matchModel("b", [])).toMatchObject({ ok: false });
	});
});

describe("set and reasoning", () => {
	test("parse", () => {
		expect(parseCommand("reasoning low")).toEqual({ kind: "set", profile: "*", field: "reasoning", value: "low" });
		expect(parseCommand("reasoning reader HIGH")).toEqual({ kind: "set", profile: "reader", field: "reasoning", value: "high" });
		expect(parseCommand("set writer temp 0.5")).toEqual({ kind: "set", profile: "writer", field: "temperature", value: 0.5 });
		expect(parseCommand("set timeout 20")).toEqual({ kind: "set", profile: "*", field: "timeoutMs", value: 20000 });
		expect(parseCommand("set tokens 2000.4")).toMatchObject({ field: "maxTokens", value: 2000 });
		for (const bad of ["reasoning", "reasoning a b c", "reasoning max", "set x", "set bogus 1", "set temp 9", "set temp", "set tokens abc", "set a b c d"]) {
			expect(parseCommand(bad)).toMatchObject({ kind: "invalid" });
		}
	});
	test("completions", () => {
		const ctx = { profiles: ["bulk-reader", "code-writer"], models: [] };
		expect(completions("reasoning h", ctx)!.map((c) => c.value)).toEqual(["reasoning high"]);
		expect(completions("reasoning reader m", ctx)!.map((c) => c.value)).toEqual(["reasoning reader minimal", "reasoning reader medium"]);
		expect(completions("reasoning rea", ctx)!.map((c) => c.value)).toEqual(["reasoning reader "]);
		expect(completions("reasoning zz", ctx)).toBeNull();
		expect(completions("reasoning reader zz", ctx)).toBeNull();
		expect(completions("set te", ctx)!.map((c) => c.value)).toEqual(["set temperature ", "set temp "]);
		expect(completions("set reader t", ctx)!.map((c) => c.value)).toEqual(["set reader temperature ", "set reader tokens ", "set reader timeout "]);
		expect(completions("set zz", ctx)).toBeNull();
		expect(completions("set reader zz", ctx)).toBeNull();
	});
});

describe("completions", () => {
	test("top level words, with a label for every item", () => {
		expect(completions("of")!.map((c) => c.value)).toEqual(["off"]);
		expect(completions("")!.length).toBe(11);
		expect(completions("zzz")).toBeNull();
		expect(completions(undefined as any)!.length).toBe(11);
		for (const c of completions("")!) expect(c.label).toBeTruthy();
	});

	test("model completes the profile, then the model", () => {
		const ctx = { profiles: ["bulk-reader", "code-writer"], models: ["p/m", "p/other"] };
		expect(completions("model b", ctx)!.map((c) => c.value)).toEqual(["model bulk-reader "]);
		expect(completions("model ", ctx)!.length).toBe(4);
		expect(completions("model zz", ctx)).toBeNull();
		expect(completions("model bulk-reader p/", ctx)!.map((c) => c.value)).toEqual(["model bulk-reader p/m", "model bulk-reader p/other"]);
		expect(completions("model bulk-reader ", ctx)!.map((c) => c.label)).toEqual(["none", "p/m", "p/other"]);
		expect(completions("model bulk-reader zz", ctx)).toBeNull();
		expect(completions("model")!.map((c) => c.value)).toEqual(["models", "model "]);
		expect(completions("model rea", ctx)!.map((c) => c.value)).toEqual(["model reader "]);
		expect(completions("model reader p/o", ctx)!.map((c) => c.value)).toEqual(["model bulk-reader p/other"]);
		expect(completions("model p/o", ctx)!.map((c) => c.value)).toEqual(["model p/other"]);
		expect(completions("test c", ctx)!.map((c) => c.value)).toEqual(["test code-writer"]);
		expect(completions("test zz", ctx)).toBeNull();
		expect(completions("test ")).toBeNull();
	});
});
