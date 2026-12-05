// The benchmark library, offline: an oracle "worker" answers from the prompt, so scores and features are checkable.
import { describe, expect, test } from "bun:test";
import { benchFeatures, benchModel, formatReport, makeCases, makeFixture, scoreAnswer } from "../bench/lib.ts";
import { fakeRegistry, tmp } from "./helpers.ts";

/** Answers every `name` question with its real file:line; `wrongBy` shifts the line to imitate a sloppy model. */
function oracle(wrongBy = 0, fail = false) {
	const reg = fakeRegistry();
	reg.streamSimple = (model: any, context: any) => {
		reg.calls.push({ model, context, options: {} });
		const prompt = context.messages[0].content as string;
		return {
			result: async () => {
				if (fail) return { content: [], stopReason: "error", errorMessage: "down", usage: {} };
				const out: string[] = [];
				for (const q of prompt.matchAll(/`(\w+)`/g)) {
					let file = "";
					for (const part of prompt.split("<file path=\"").slice(1)) {
						const path = part.slice(0, part.indexOf('"'));
						const m = new RegExp(`(\\d+)\\texport function ${q[1]}\\(`).exec(part);
						if (m) file = `${path}:${Number(m[1]) + wrongBy}`;
					}
					if (file) out.push(`- \`${q[1]}\` at ${file}`);
				}
				if (/List the first six/.test(prompt)) out.push(...[...prompt.matchAll(/export function (\w+)\(/g)].slice(0, 6).map((m) => `- ${m[1]}`));
				return { content: [{ type: "text", text: out.join("\n") || "- none" }], stopReason: "stop", usage: { input: 100, output: 20, cost: { total: 0.002 } } };
			},
		};
	};
	return reg;
}

describe("bench", () => {
	const fx = makeFixture(tmp());
	test("fixture and cases have known answers", () => {
		expect(Object.keys(fx.modules).length).toBe(6);
		const cases = makeCases(fx);
		expect(cases.length).toBe(5);
		expect(cases[0]!.cites[0]!.line).toBeGreaterThan(0);
	});
	test("scoring: exact line, range, mentions, corrections", () => {
		const c = { id: "x", files: ["a.ts"], questions: [], cites: [{ file: "a.ts", line: 10 }], mentions: ["foo"] };
		expect(scoreAnswer(c, "foo a.ts:10").score).toBe(1);
		expect(scoreAnswer(c, "foo a.ts:8-12").score).toBe(1);
		expect(scoreAnswer(c, "a.ts:11").score).toBe(0);
		expect(scoreAnswer(c, "foo a.ts:11\n\n[junior: x. Citations checked locally: 2, 1 line number corrected, 1 marked ⚠ (read]").corrected).toBe(2);
		expect(scoreAnswer({ ...c, cites: [], mentions: [] }, "").score).toBe(1);
	});
	test("a perfect worker scores 100%, a sloppy one is corrected by the local check", async () => {
		const good = await benchModel(oracle(), fx, "p/m");
		expect(good).toMatchObject({ score: 1, failures: 0, cases: 5, workerIn: 500 });
		expect(good.usd).toBeCloseTo(0.01);
		const sloppy = await benchModel(oracle(2), fx, "p/m");
		expect(sloppy.score).toBe(1); // the citation check moved every line back
		expect(sloppy.corrected).toBeGreaterThan(0);
	});
	test("failures are counted; a fallback rescues a broken primary", async () => {
		const bad = await benchModel(oracle(0, true), fx, "p/m");
		expect(bad.failures).toBeGreaterThan(0);
		expect(bad.score).toBe(0);
		const reg = oracle();
		const inner = reg.streamSimple;
		reg.streamSimple = (m: any, c: any, o: any) => (m.id === "none" ? { result: async () => ({ content: [], stopReason: "error", errorMessage: "x", usage: {} }) } : inner(m, c, o));
		const rescued = await benchModel(reg, fx, "bench/none", "p/m");
		expect(rescued.score).toBe(1);
	});
	test("feature rows show real reductions and the report prints", async () => {
		const rows = await benchFeatures(oracle(), fx, "p/m");
		expect(rows.map((r) => r.feature.split(" ")[0])).toEqual(["budget:", "line", "grep", "answer", "3"]);
		expect(rows[0]!.with).toContain("(the rest go through bulk_read)");
		const n = (s: string) => Number(/(\d+) tokens/.exec(s)![1]);
		expect(n(rows[1]!.with)).toBeLessThan(n(rows[1]!.without));
		expect(n(rows[2]!.with)).toBeLessThan(n(rows[2]!.without));
		expect(rows[3]!.with).toContain("0 tokens");
		expect(n(rows[4]!.with)).toBeLessThan(n(rows[4]!.without));
		const text = formatReport([await benchModel(oracle(), fx, "p/m")], rows);
		expect(text).toContain("p/m");
		expect(text).toContain("answer cache");
	});
});
