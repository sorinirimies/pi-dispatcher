/** A fake `pi`, a fake model registry and command context, so tests drive the extension the way pi would. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext from "../extensions/dispatcher.ts";

type Handler = (event: any, ctx: any) => Promise<any> | any;
export type Command = { description: string; handler: (args: string, ctx: any) => Promise<void>; getArgumentCompletions: (p: string) => { value: string; label: string }[] | null };
export type Tool = { name: string; description: string; parameters: unknown; execute: (id: string, params: any, signal: AbortSignal | undefined, onUpdate: unknown, ctx: any) => Promise<{ content: { type: string; text: string }[] }> };

export function load(active: string[] = ["read", "bash", "bulk_read", "code_write"]) {
	const hooks: Record<string, Handler> = {};
	const commands: Record<string, Command> = {};
	const tools: Record<string, Tool> = {};
	ext({
		on: (n: string, h: Handler) => (hooks[n] = h),
		registerCommand: (n: string, c: Command) => (commands[n] = c),
		registerTool: (t: Tool) => (tools[t.name] = t),
		getActiveTools: () => active,
	} as any);
	return { hooks, commands, tools };
}

export const tmp = (): string => mkdtempSync(join(tmpdir(), "dispatcher-"));

export interface Reply {
	text?: string;
	stopReason?: string;
	errorMessage?: string;
	throws?: Error;
	delayMs?: number;
	/** What the fake provider charges for the call. */
	usd?: number;
}

/** A registry with one known model `p/m` (plus `p/other`), recording every request it gets. */
export function fakeRegistry(reply: Reply = { text: "- answer" }, opts: { auth?: boolean; known?: boolean } = {}) {
	const calls: { model: any; context: any; options: any }[] = [];
	const respond = async (options: any) => {
		if (reply.throws) throw reply.throws;
		if (reply.delayMs) {
			await new Promise<void>((res) => {
				options?.signal?.addEventListener("abort", () => res(), { once: true });
				setTimeout(res, reply.delayMs);
			});
		}
		return {
			role: "assistant",
			content: reply.text === undefined ? [] : [{ type: "text", text: reply.text }],
			stopReason: reply.stopReason ?? "stop",
			errorMessage: reply.errorMessage,
			usage: { input: 1000, output: 50, cost: { total: reply.usd ?? 0 } },
		};
	};
	return {
		calls,
		find: (provider: string, id: string) => (opts.known === false ? undefined : { provider, id }),
		hasConfiguredAuth: () => opts.auth !== false,
		getAvailable: () => [
			{ provider: "p", id: "m" },
			{ provider: "p", id: "other" },
		],
		streamSimple(model: any, context: any, options: any): { result(): Promise<any> } {
			calls.push({ model, context, options });
			return { result: () => respond(options) };
		},
	};
}

/** A context that records notifications and the status line. */
export function fakeCtx(cwd = tmp(), registry: ReturnType<typeof fakeRegistry> = fakeRegistry()) {
	const notes: [string, string][] = [];
	const status: Record<string, string> = {};
	return {
		cwd,
		hasUI: true,
		notes,
		status,
		modelRegistry: registry,
		sessionManager: { getSessionId: () => "s1" },
		ui: {
			notify: (m: string, level: string) => notes.push([m, level]),
			setStatus: (k: string, t: string) => (status[k] = t),
		},
	};
}
