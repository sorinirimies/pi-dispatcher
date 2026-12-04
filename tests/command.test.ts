import { describe, expect, test } from "bun:test";
import { completions, parseCommand, USAGE } from "../extensions/command/parse.ts";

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
		expect((parseCommand("model x nonsense") as { message: string }).message).toContain("not provider/id");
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

describe("completions", () => {
	test("top level words, with a label for every item", () => {
		expect(completions("of")!.map((c) => c.value)).toEqual(["off"]);
		expect(completions("")!.length).toBe(8);
		expect(completions("zzz")).toBeNull();
		expect(completions(undefined as any)!.length).toBe(8);
		for (const c of completions("")!) expect(c.label).toBeTruthy();
	});

	test("model completes the profile, then the model", () => {
		const ctx = { profiles: ["bulk-reader", "code-writer"], models: ["p/m", "p/other"] };
		expect(completions("model b", ctx)!.map((c) => c.value)).toEqual(["model bulk-reader "]);
		expect(completions("model ", ctx)!.length).toBe(2);
		expect(completions("model zz", ctx)).toBeNull();
		expect(completions("model bulk-reader p/", ctx)!.map((c) => c.value)).toEqual(["model bulk-reader p/m", "model bulk-reader p/other"]);
		expect(completions("model bulk-reader ", ctx)!.map((c) => c.label)).toEqual(["none", "p/m", "p/other"]);
		expect(completions("model bulk-reader zz", ctx)).toBeNull();
		expect(completions("model")!.map((c) => c.value)).toEqual(["models", "model "]);
		expect(completions("test c", ctx)!.map((c) => c.value)).toEqual(["test code-writer"]);
		expect(completions("test zz", ctx)).toBeNull();
		expect(completions("test ")).toBeNull();
	});
});
