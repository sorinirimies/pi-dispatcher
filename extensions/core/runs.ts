/**
 * Factory runs: start a Clockwerk workflow as a detached process, remember it in <agent dir>/clockwerk/runs, and say how it ended. The code a run writes never enters the agent's context.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { agentDir } from "./config.ts";

export const runsDir = (dir: string = agentDir()): string => join(dir, "clockwerk", "runs");

export interface Run {
	id: string;
	workflow: string;
	request: string;
	cwd: string;
	pid: number;
	startedAt: number;
}

export type RunState = "running" | "passed" | "failed" | "unknown";

export interface RunStatus {
	run: Run;
	state: RunState;
	exitCode?: number;
	adwId?: string;
	accepted?: boolean;
}

/** A repository must contain this file before a workflow can run in it. */
export const CONFIG_FILE = join("adws", "adw_config", "clockwerk.config.yaml");

export const isStamped = (cwd: string): boolean => existsSync(join(cwd, CONFIG_FILE));

export const newRunId = (now: number = Date.now(), rand: number = Math.random()): string =>
	`r${now.toString(36)}${Math.floor(rand * 46656).toString(36).padStart(3, "0")}`;

export const isRunId = (id: string): boolean => /^r[0-9a-z]{4,20}$/.test(id);

export type SpawnFn = typeof import("node:child_process").spawn;

export async function startRun(
	dir: string,
	p: { binary: string; workflow: string; request: string; cwd: string },
	spawnFn: SpawnFn = spawn,
	now: () => number = Date.now,
): Promise<Run> {
	await mkdir(dir, { recursive: true });
	const id = newRunId(now());
	const outPath = join(dir, `${id}.out`);
	const errPath = join(dir, `${id}.err`);
	const out = await open(outPath, "w");
	const err = await open(errPath, "w");
	try {
		const child = spawnFn(p.binary, ["workflow", "run", "--", p.workflow, p.request], {
			cwd: p.cwd,
			detached: true,
			stdio: ["ignore", out.fd, err.fd],
		});
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", () => resolve());
			child.once("error", reject);
		});
		child.on("exit", (code) => {
			void writeFile(join(dir, `${id}.exit`), String(code ?? -1), "utf8").catch(() => {});
		});
		child.unref();
		const run: Run = { id, workflow: p.workflow, request: p.request, cwd: p.cwd, pid: child.pid ?? 0, startedAt: now() };
		await writeFile(join(dir, `${id}.json`), JSON.stringify(run), "utf8");
		return run;
	} catch (e) {
		await Promise.allSettled([rm(outPath, { force: true }), rm(errPath, { force: true })]);
		const code = (e as { code?: string } | null)?.code;
		const message = e instanceof Error ? e.message : String(e);
		throw new Error(`clockwerk: could not start "${p.binary}" (${code ?? message}). Install it with: cargo install clockwerk --locked, or set "binary" in clockwerk.json`);
	} finally {
		await Promise.allSettled([out.close(), err.close()]);
	}
}

const readText = async (path: string): Promise<string | undefined> => {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
};

export async function runStatus(dir: string, run: Run, alive: (pid: number) => boolean): Promise<RunStatus> {
	try {
		const out = await readText(join(dir, `${run.id}.out`));
		if (out) {
			const last = out.split("\n").map((l) => l.trim()).filter(Boolean).pop();
			if (last) {
				try {
					const j = JSON.parse(last) as Record<string, unknown> | null;
					if (typeof j === "object" && j !== null && typeof j.exit_code === "number") {
						const accepted = typeof j.accepted === "boolean" ? j.accepted : undefined;
						const status: RunStatus = {
							run,
							state: j.exit_code === 0 && accepted !== false ? "passed" : "failed",
							exitCode: j.exit_code,
						};
						if (typeof j.adw_id === "string") status.adwId = j.adw_id;
						if (accepted !== undefined) status.accepted = accepted;
						return status;
					}
				} catch {
					// not the result line: fall through
				}
			}
		}
		const exit = await readText(join(dir, `${run.id}.exit`));
		if (exit !== undefined && /^\s*-?\d+\s*$/.test(exit)) {
			const exitCode = parseInt(exit, 10);
			return { run, state: exitCode === 0 ? "passed" : "failed", exitCode };
		}
		return { run, state: run.pid > 0 && alive(run.pid) ? "running" : "unknown" };
	} catch {
		return { run, state: "unknown" };
	}
}

const parseRun = (text: string | undefined): Run | undefined => {
	if (text === undefined) return undefined;
	try {
		const r = JSON.parse(text) as Record<string, unknown> | null;
		if (typeof r !== "object" || r === null) return undefined;
		if (typeof r.id !== "string" || typeof r.workflow !== "string" || typeof r.request !== "string" || typeof r.cwd !== "string") return undefined;
		if (typeof r.pid !== "number" || typeof r.startedAt !== "number" || !isRunId(r.id)) return undefined;
		return { id: r.id, workflow: r.workflow, request: r.request, cwd: r.cwd, pid: r.pid, startedAt: r.startedAt };
	} catch {
		return undefined;
	}
};

export async function listRuns(dir: string, alive: (pid: number) => boolean, limit = 10): Promise<RunStatus[]> {
	try {
		const names = (await readdir(dir)).filter((n) => /^r.*\.json$/.test(n));
		const runs = (await Promise.all(names.map(async (n) => parseRun(await readText(join(dir, n)))))).filter((r): r is Run => !!r);
		runs.sort((a, b) => b.startedAt - a.startedAt);
		return await Promise.all(runs.slice(0, limit).map((r) => runStatus(dir, r, alive)));
	} catch {
		return [];
	}
}

export async function findRun(dir: string, id: string, alive: (pid: number) => boolean): Promise<RunStatus | undefined> {
	if (!isRunId(id)) return undefined;
	const run = parseRun(await readText(join(dir, `${id}.json`)));
	return run ? runStatus(dir, run, alive) : undefined;
}

export function killRun(run: Run, kill: (pid: number, signal: NodeJS.Signals) => void = process.kill): boolean {
	if (run.pid <= 0) return false;
	try {
		kill(-run.pid, "SIGTERM"); // the process group
		return true;
	} catch {
		try {
			kill(run.pid, "SIGTERM");
			return true;
		} catch {
			return false;
		}
	}
}

export async function tail(dir: string, id: string, lines = 5, maxChars = 600): Promise<string> {
	const text = await readText(join(dir, `${id}.err`));
	if (!text) return "";
	const last = text.split("\n").filter((l) => l.trim()).slice(-lines).join("\n");
	return last.length > maxChars ? last.slice(-maxChars) : last;
}

export type ExecFn = (file: string, args: string[], opts: { timeout: number; cwd?: string }) => Promise<{ stdout: string }>;

const execFileAsync = promisify(execFile);

const defaultExec: ExecFn = async (file, args, opts) => {
	const { stdout } = await execFileAsync(file, args, { ...opts, encoding: "utf8" });
	return { stdout };
};

export async function listWorkflows(binary: string, exec: ExecFn = defaultExec): Promise<{ name: string; description: string; example: string }[]> {
	try {
		const { stdout } = await exec(binary, ["workflow", "list"], { timeout: 5000 });
		const raw = JSON.parse(stdout) as unknown;
		if (!Array.isArray(raw)) return [];
		const out: { name: string; description: string; example: string }[] = [];
		for (const w of raw) {
			if (typeof w !== "object" || w === null) continue;
			const r = w as Record<string, unknown>;
			if (typeof r.name !== "string" || r.name.length === 0) continue;
			out.push({
				name: r.name,
				description: typeof r.description === "string" ? r.description : "",
				example: typeof r.example === "string" ? r.example : "",
			});
		}
		return out;
	} catch {
		return [];
	}
}

export const formatRun = (s: RunStatus, now: number): string => {
	const secs = Math.max(0, Math.floor((now - s.run.startedAt) / 1000));
	const age = secs < 60 ? `${secs}s` : secs < 3600 ? `${Math.floor(secs / 60)}m` : `${Math.floor(secs / 3600)}h`;
	const req = s.run.request.length > 60 ? `${s.run.request.slice(0, 60)}…` : s.run.request;
	let line = `${s.run.id} · ${s.run.workflow} · ${s.state}`;
	if (s.state === "failed" && s.exitCode !== undefined) line += ` (exit ${s.exitCode})`;
	if (s.adwId) line += ` · adw ${s.adwId}`;
	line += ` · ${age} · "${req}"`;
	return line;
};
