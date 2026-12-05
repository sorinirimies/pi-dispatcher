/** `/clockwerk ...`: parsing and argument completion. Pure: the handler in clockwerk.ts acts on the result. */

export type Command =
	| { kind: "status" }
	| { kind: "on" }
	| { kind: "off" }
	| { kind: "agents" }
	| { kind: "watch" }
	| { kind: "runs" }
	| { kind: "workflows" }
	| { kind: "run"; workflow: string; request: string }
	| { kind: "kill"; id: string }
	| { kind: "help" }
	| { kind: "invalid"; message: string };

export const USAGE = "Usage: /clockwerk [status] · agents · watch · runs · workflows · run <workflow> <request> · kill <id> · on · off · help";

export const HELP: string[] = [
	"/clockwerk — agents at work and factory runs",
	"/clockwerk agents — every pi session reporting, what it is doing",
	"/clockwerk watch — show or hide the live agent list above the editor",
	"/clockwerk runs — recent factory runs and how they ended",
	"/clockwerk workflows — workflows the clockwerk binary offers",
	"/clockwerk run scout \"map where auth is handled; change nothing\" — start a factory run",
	"/clockwerk kill <run id> — stop a running factory run",
	"/clockwerk on | off — report this session and offer the tools, or not",
];

const RUN_USAGE = 'Usage: /clockwerk run <workflow> <request>   e.g. /clockwerk run scout "map where auth is handled; change nothing"';

export function parseCommand(args: string | undefined): Command {
	const text = (args ?? "").trim();
	const [cmd, ...rest] = text.split(/\s+/).filter(Boolean);
	switch (cmd?.toLowerCase()) {
		case undefined:
		case "status":
			return { kind: "status" };
		case "on":
		case "enable":
			return { kind: "on" };
		case "off":
		case "disable":
			return { kind: "off" };
		case "agents":
			return { kind: "agents" };
		case "watch":
			return { kind: "watch" };
		case "runs":
			return { kind: "runs" };
		case "workflows":
			return { kind: "workflows" };
		case "run": {
			const afterCmd = text.slice(cmd.length).trim();
			const workflow = rest[0];
			if (!workflow || !/^[a-z][a-z0-9-]{0,40}$/.test(workflow)) return { kind: "invalid", message: RUN_USAGE };
			let request = afterCmd.slice(workflow.length).trim();
			if (request.length >= 2 && request.startsWith('"') && request.endsWith('"')) request = request.slice(1, -1).trim();
			return request ? { kind: "run", workflow, request } : { kind: "invalid", message: RUN_USAGE };
		}
		case "kill":
			return rest[0] ? { kind: "kill", id: rest[0] } : { kind: "invalid", message: "Usage: /clockwerk kill <run id>   (ids: /clockwerk runs)" };
		case "help":
		case "?":
			return { kind: "help" };
		default:
			return { kind: "invalid", message: `Unknown option "${cmd}". ${USAGE}` };
	}
}

export interface CompletionItem {
	value: string;
	/** Required by pi: it calls `label.endsWith(...)` when applying a completion. */
	label: string;
	description?: string;
}

const TOP_LEVEL: CompletionItem[] = [
	{ value: "status", label: "status", description: "Show whether Clockwerk is on and what is running" },
	{ value: "agents", label: "agents", description: "Every pi session reporting, and what it is doing" },
	{ value: "watch", label: "watch", description: "Show or hide the live agent list" },
	{ value: "runs", label: "runs", description: "Recent factory runs and how they ended" },
	{ value: "workflows", label: "workflows", description: "Workflows the clockwerk binary offers" },
	{ value: "run ", label: "run", description: "Start a factory run: /clockwerk run <workflow> <request>" },
	{ value: "kill ", label: "kill", description: "Stop a running factory run: /clockwerk kill <run id>" },
	{ value: "on", label: "on", description: "Report this session and offer the tools" },
	{ value: "off", label: "off", description: "Stop reporting and hide the tools" },
	{ value: "help", label: "help", description: "Show every command with examples" },
];

/** `prefix` is the whole argument text typed so far (pi replaces it with `value`). */
export function completions(prefix: string, workflows: string[] = []): CompletionItem[] | null {
	const text = (prefix ?? "").replace(/^\s+/, "").toLowerCase();
	if (text.startsWith("run ")) {
		const partial = text.slice(4);
		if (/\s/.test(partial)) return null;
		const out = workflows.filter((n) => n.toLowerCase().startsWith(partial)).map((name) => ({ value: `run ${name} `, label: name }));
		return out.length ? out : null;
	}
	const out = TOP_LEVEL.filter((i) => i.value.startsWith(text));
	return out.length > 0 ? out : null;
}
