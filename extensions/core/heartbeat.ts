/**
 * Heartbeats: each pi session writes one small JSON file saying what it is doing, so any dashboard can list the agents at work.
 */
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { agentDir } from "./config.ts";

export type AgentState = "idle" | "thinking" | "tool";

export interface Heartbeat {
	/** Format version. */
	v: 1;
	/** The pi session id; also the file name (see `safeName`). */
	session: string;
	/** Process id of the pi session. */
	pid: number;
	/** Working directory of the session. */
	cwd: string;
	/** Name of the git repository (or the folder) the session works in. */
	repo: string;
	/** Current git branch, or "" when unknown. */
	branch: string;
	/** `provider/id` of the model in use. */
	model: string;
	state: AgentState;
	/** Name of the running tool, or "". */
	tool: string;
	/** The last user prompt, clipped. */
	prompt: string;
	/** User prompts handled so far. */
	turns: number;
	/** Tool calls made so far. */
	toolCalls: number;
	/** Context tokens. */
	tokens: number;
	/** Epoch milliseconds when the session started. */
	startedAt: number;
	/** Epoch milliseconds of the last sign of life. */
	lastSeen: number;
}

export const liveDir = (dir: string = agentDir()): string => join(dir, "clockwerk", "live");

export const safeName = (session: string): string => {
	const name = session.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
	return name || "unknown";
};

export const heartbeatPath = (dir: string, session: string): string => join(dir, `${safeName(session)}.json`);

export const clip = (text: unknown, max = 120): string => {
	if (typeof text !== "string") return "";
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string => (typeof v === "string" ? v.slice(0, 500) : "");

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Heartbeat files can be stale, half-written or edited by hand: keep what is valid, drop the file when the identity is not. */
export function sanitizeHeartbeat(raw: unknown): Heartbeat | undefined {
	if (!isRecord(raw)) return undefined;
	if (raw.v !== 1) return undefined;
	if (typeof raw.session !== "string" || raw.session.length === 0) return undefined;
	if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined;
	if (!isNum(raw.startedAt) || !isNum(raw.lastSeen)) return undefined;
	const state: AgentState = raw.state === "thinking" || raw.state === "tool" || raw.state === "idle" ? raw.state : "idle";
	return {
		v: 1,
		session: raw.session.slice(0, 500),
		pid: raw.pid,
		cwd: str(raw.cwd),
		repo: str(raw.repo),
		branch: str(raw.branch),
		model: str(raw.model),
		state,
		tool: str(raw.tool),
		prompt: str(raw.prompt),
		turns: count(raw.turns),
		toolCalls: count(raw.toolCalls),
		tokens: count(raw.tokens),
		startedAt: raw.startedAt,
		lastSeen: raw.lastSeen,
	};
}

/** Atomic: written to a temp file and renamed, so a reader never sees half a file. */
export async function writeHeartbeat(dir: string, hb: Heartbeat): Promise<boolean> {
	const path = heartbeatPath(dir, hb.session);
	const tmp = `${path}.${process.pid}.tmp`;
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(tmp, JSON.stringify(hb), "utf8");
		await rename(tmp, path);
		return true;
	} catch {
		await Promise.allSettled([rm(tmp, { force: true })]);
		return false;
	}
}

export async function removeHeartbeat(dir: string, session: string): Promise<void> {
	try {
		await rm(heartbeatPath(dir, session), { force: true });
	} catch {
		// nothing to remove, or not allowed: a stale file is dropped by its reader
	}
}

/** Repo name and branch read from `.git` files, without running git. */
export async function gitInfo(cwd: string): Promise<{ repo: string; branch: string }> {
	const fallback = { repo: basename(cwd), branch: "" };
	try {
		let dir = resolve(cwd);
		for (;;) {
			const dotGit = join(dir, ".git");
			let info: Awaited<ReturnType<typeof stat>> | undefined;
			try {
				info = await stat(dotGit);
			} catch {
				info = undefined;
			}
			if (info) {
				let gitDir = dotGit;
				if (!info.isDirectory()) {
					const text = await readFile(dotGit, "utf8");
					const m = /^gitdir:\s*(.+)$/m.exec(text);
					if (!m) return fallback;
					const target = m[1].trim();
					gitDir = isAbsolute(target) ? target : resolve(dir, target);
				}
				const head = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
				const prefix = "ref: refs/heads/";
				const branch = head.startsWith(prefix) ? head.slice(prefix.length) : head.slice(0, 7);
				return { repo: basename(dir), branch };
			}
			const parent = dirname(dir);
			if (parent === dir) return fallback;
			dir = parent;
		}
	} catch {
		return fallback;
	}
}

export const MIN_WRITE_MS = 1000;

/** Keeps one session's heartbeat: writes on every change of state or tool, otherwise at most once per MIN_WRITE_MS. */
export class Reporter {
	private hb: Heartbeat;
	private lastWrite = 0;
	private written = false;
	private stopped = false;

	constructor(
		private readonly dir: string,
		init: Pick<Heartbeat, "session" | "pid" | "cwd" | "repo" | "branch" | "model">,
		private readonly now: () => number = Date.now,
	) {
		const t = now();
		this.hb = { v: 1, ...init, state: "idle", tool: "", prompt: "", turns: 0, toolCalls: 0, tokens: 0, startedAt: t, lastSeen: t };
	}

	get current(): Heartbeat {
		return { ...this.hb };
	}

	async update(patch: Partial<Omit<Heartbeat, "v" | "session" | "pid" | "startedAt">> = {}): Promise<void> {
		if (this.stopped) return;
		try {
			const changed = (patch.state !== undefined && patch.state !== this.hb.state) || (patch.tool !== undefined && patch.tool !== this.hb.tool);
			this.hb = { ...this.hb, ...patch };
			const t = this.now();
			this.hb.lastSeen = t;
			if (changed || !this.written || t - this.lastWrite >= MIN_WRITE_MS) await this.flush(t);
		} catch {
			// a heartbeat must never break the session
		}
	}

	async touch(): Promise<void> {
		if (this.stopped) return;
		try {
			const t = this.now();
			this.hb.lastSeen = t;
			await this.flush(t);
		} catch {
			// a heartbeat must never break the session
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		try {
			await removeHeartbeat(this.dir, this.hb.session);
		} catch {
			// never throws
		}
	}

	private async flush(t: number): Promise<void> {
		this.lastWrite = t;
		this.written = true;
		await writeHeartbeat(this.dir, this.hb);
	}
}
