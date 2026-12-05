/**
 * The live view: read every heartbeat file, drop the dead, and format the agents as a table.
 */
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Heartbeat, sanitizeHeartbeat } from "./heartbeat.ts";

/** A process that exists but belongs to another user (EPERM) is still alive. */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as { code?: string } | null)?.code === "EPERM";
	}
}

export interface LiveAgent extends Heartbeat {
	/** No heartbeat for longer than the stale limit, though the process is alive. */
	silent: boolean;
}

export interface LiveOptions {
	now: number;
	staleMs: number;
	alive?: (pid: number) => boolean;
}

const working = (a: LiveAgent): boolean => a.state !== "idle" && !a.silent;

/** Every live agent, working ones first, then the most recently seen. A dead agent's file is removed. Never throws. */
export async function readLive(dir: string, opts: LiveOptions): Promise<LiveAgent[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const alive = opts.alive ?? pidAlive;
	const agents: LiveAgent[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		let hb: Heartbeat | undefined;
		try {
			hb = sanitizeHeartbeat(JSON.parse(await readFile(path, "utf8")));
		} catch {
			continue;
		}
		if (!hb) continue;
		if (!alive(hb.pid)) {
			await rm(path, { force: true }).catch(() => undefined);
			continue;
		}
		agents.push({ ...hb, silent: opts.now - hb.lastSeen > opts.staleMs });
	}
	return agents.sort((a, b) => Number(working(b)) - Number(working(a)) || b.lastSeen - a.lastSeen || (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));
}

export const ago = (ms: number): string => {
	if (!(ms >= 1000)) return "now";
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h`;
	return `${Math.floor(h / 24)}d`;
};

const oneDecimal = (n: number): string => n.toFixed(1).replace(/\.0$/, "");

export const compact = (n: number): string => {
	if (n < 1000) return String(Math.trunc(n));
	if (n < 1e6) return `${oneDecimal(n / 1000)}k`;
	return `${oneDecimal(n / 1e6)}M`;
};

export const activity = (a: LiveAgent): string => {
	if (a.silent) return "silent";
	if (a.state === "tool") return `tool ${a.tool || "?"}`;
	return a.state;
};

export function formatAgents(agents: LiveAgent[], now: number, self?: string): string[] {
	if (agents.length === 0) return ["no agents reporting"];
	return agents.map((a) => {
		const marker = `${working(a) ? "▶" : "·"}${a.session === self ? "(this) " : ""}`;
		const where = a.repo ? `${a.repo}${a.branch ? `@${a.branch}` : ""}` : a.cwd;
		const line = `${marker} ${where} · ${a.model || "?"} · ${activity(a)} · ${a.turns} turns · ${compact(a.tokens)} tok · ${ago(now - a.startedAt)} up`;
		return a.prompt ? `${line} · "${a.prompt}"` : line;
	});
}

export function summary(agents: LiveAgent[]): string {
	const n = agents.length;
	const w = agents.filter(working).length;
	return `${n} agent${n === 1 ? "" : "s"}${w > 0 ? `, ${w} working` : ""}`;
}
