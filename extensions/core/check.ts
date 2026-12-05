/** The write check: a user-configured command run after code_write (type checker, formatter, linter). */
import { spawn } from "node:child_process";

export interface CheckResult {
	ok: boolean;
	/** Combined output, cut to what a worker (and the agent) can use. */
	output: string;
}

const MAX_OUTPUT = 3000;
const TIMEOUT_MS = 90_000;

const quote = (s: string): string => (process.platform === "win32" ? `"${s.replace(/"/g, '""')}"` : `'${s.replace(/'/g, `'\\''`)}'`);

/** Run `command` (with `{file}` replaced by the quoted path) in `cwd`. Never throws. */
export function runCheck(command: string, file: string, cwd: string, signal?: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<CheckResult> {
	return new Promise((resolve) => {
		let out = "";
		let done = false;
		const finish = (r: CheckResult) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve({ ok: r.ok, output: r.output.length > MAX_OUTPUT ? `${r.output.slice(0, MAX_OUTPUT)}\n… (cut)` : r.output });
		};
		const child = spawn(command.split("{file}").join(quote(file)), { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"], signal });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish({ ok: false, output: `${out}\ncheck timed out after ${timeoutMs / 1000}s` });
		}, timeoutMs);
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		child.on("error", (e) => finish({ ok: false, output: `${out}\ncheck could not run: ${e.message}` }));
		child.on("close", (code) => finish({ ok: code === 0, output: out.trim() }));
	});
}
