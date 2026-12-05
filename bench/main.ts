// `just bench [models...]`: run the benchmark against real models through pi's own model registry.
//   bun bench/main.ts anthropic/claude-haiku-5.5 ollama/qwen3.8:latest
// Models default to the reader in ~/.pi/agent/junior.json. `--fallback <model>` also tries a broken primary with that fallback.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, ModelRegistry, SessionManager } from "@earendil-works/pi-coding-agent";
import { readLayers, READER } from "../extensions/core/config.ts";
import { benchFeatures, benchModel, formatReport, makeFixture } from "./lib.ts";

const args = process.argv.slice(2);
const fb = args.indexOf("--fallback");
const fallback = fb >= 0 ? args.splice(fb, 2)[1] ?? "" : "";
let models = args;
if (models.length === 0) {
	const m = (await readLayers(process.cwd())).user.profiles[READER]?.model;
	if (m) models = [m];
}
if (models.length === 0) {
	console.error("No model: pass provider/id arguments, or choose a reader with /junior model reader <model>.");
	process.exit(2);
}
const { session } = await createAgentSession({ sessionManager: SessionManager.inMemory() });
const registry = new ModelRegistry(session.modelRuntime) as any;
const fx = makeFixture(mkdtempSync(join(tmpdir(), "junior-bench-")));
const rows = [];
for (const m of models) {
	console.error(`benchmarking ${m} ...`);
	rows.push(await benchModel(registry, fx, m));
}
if (fallback) {
	console.error(`benchmarking fallback ${fallback} behind a broken primary ...`);
	const r = await benchModel(registry, fx, "bench/does-not-exist", fallback);
	rows.push({ ...r, model: `(broken) -> ${fallback}` });
}
console.log(formatReport(rows, await benchFeatures(registry, fx, models[0]!)));
process.exit(0);
