/** Calling the worker model: resolve the model, ask once, with a timeout, and report usage. Never throws a raw provider error. */
import { type Profile, splitModelRef } from "./config.ts";

/** The slice of pi's model registry this extension needs (the real one satisfies it). */
export interface Registry {
	find(provider: string, id: string): unknown;
	hasConfiguredAuth(model: any): boolean;
	streamSimple(model: any, context: any, options?: any): { result(): Promise<any> };
	getAvailable(): { provider: string; id: string }[];
}

export type WorkerResult = { ok: true; text: string; model: string; inputTokens: number; outputTokens: number; usd: number; truncated: boolean } | { ok: false; error: string };

/** The model a profile names, or why there is none. */
export function resolveModel(registry: Registry, profile: Profile): { model: any } | { error: string } {
	if (!profile.model) return { error: "no worker model chosen: run /junior model <profile> <provider/id>" };
	const { provider, id } = splitModelRef(profile.model);
	const model = registry.find(provider, id);
	if (!model) return { error: `worker model ${profile.model} is not known to pi` };
	if (!registry.hasConfiguredAuth(model)) return { error: `worker model ${profile.model} has no credentials configured` };
	return { model };
}

export async function runWorker(registry: Registry, profile: Profile, user: string, signal?: AbortSignal): Promise<WorkerResult> {
	const resolved = resolveModel(registry, profile);
	if ("error" in resolved) return { ok: false, error: resolved.error };
	if (signal?.aborted) return { ok: false, error: "cancelled" };
	const ac = new AbortController();
	const onAbort = () => ac.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		ac.abort();
	}, profile.timeoutMs);
	try {
		const reply = await registry.streamSimple(
			resolved.model,
			{ systemPrompt: profile.instructions, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ signal: ac.signal, temperature: profile.temperature, maxTokens: profile.maxTokens, ...(profile.reasoning === "off" ? {} : { reasoning: profile.reasoning }) },
		).result();
		if (timedOut) return { ok: false, error: `worker ${profile.model} timed out after ${profile.timeoutMs / 1000}s: split the job into smaller calls` };
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			return { ok: false, error: `worker ${profile.model} failed: ${reply.errorMessage ?? reply.stopReason}` };
		}
		const text = (reply.content as { type: string; text?: string }[]).filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
		if (!text) return { ok: false, error: `worker ${profile.model} returned nothing` };
		return { ok: true, text, model: profile.model, inputTokens: reply.usage?.input ?? 0, outputTokens: reply.usage?.output ?? 0, usd: reply.usage?.cost?.total ?? 0, truncated: reply.stopReason === "length" };
	} catch (e) {
		return { ok: false, error: timedOut ? `worker ${profile.model} timed out after ${profile.timeoutMs / 1000}s: split the job into smaller calls` : `worker ${profile.model} failed: ${(e as Error)?.message ?? String(e)}` };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

/** runWorker, then once more with the profile's fallback model when the first fails (not when the user cancelled). */
export async function runWithFallback(registry: Registry, profile: Profile, user: string, signal?: AbortSignal): Promise<WorkerResult & { fellBackFrom?: string }> {
	const first = await runWorker(registry, profile, user, signal);
	if (first.ok || !profile.fallback || profile.fallback === profile.model || signal?.aborted) return first;
	const second = await runWorker(registry, { ...profile, model: profile.fallback, fallback: "" }, user, signal);
	if (second.ok) return { ...second, fellBackFrom: profile.model };
	return { ok: false, error: `${first.error}; fallback: ${second.error}` };
}
