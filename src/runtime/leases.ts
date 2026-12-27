import type { Attempt } from "./protocol.ts";

const PREFIX = "runtime-lease:";
type Owner = { task: number; phase: "request" | "summarize" | "schedule"; cutoff: number; attempt: number };
type Stored = Attempt & Owner;

/** A new object cannot own its predecessor's HTTP streams. pi-durable owns retry and recovery. */
export function retireRuntimeLeases(kv: SyncKvStorage) {
	for (const [key] of kv.list({ prefix: PREFIX })) kv.delete(key);
}

/** Main can have a generation and a compaction in flight. Fence by task, not by provider session. */
export function persistAttempt(storage: Pick<DurableObjectStorage, "kv" | "sync">, owner: Owner) {
	const key = PREFIX + owner.task;
	return async (attempt: Attempt, signal: AbortSignal) => {
		signal.throwIfAborted();
		const kv = storage.kv;
		const previous = kv.get<Stored>(key);
		if (previous && previous.expires > Date.now()) throw new Error("Runtime task already leased");
		kv.put(key, { ...owner, ...attempt });
		let closed = false;
		const current = () => !closed && kv.get<Stored>(key)?.id === attempt.id;
		const close = () => {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", close);
			try {
				if (kv.get<Stored>(key)?.id === attempt.id) kv.delete(key);
			} catch {
				// A failed storage handle must not strand the response stream. Boot also retires these records.
				console.warn("Could not remove a closed runtime lease");
			}
		};
		signal.addEventListener("abort", close, { once: true });
		try {
			await storage.sync();
			signal.throwIfAborted();
			if (!current()) throw new Error("Runtime lease revoked");
			return { current, close };
		} catch (error) {
			close();
			throw error;
		}
	};
}
