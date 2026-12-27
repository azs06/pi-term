import { MAX_MESSAGES, type Boundary, type Instruction } from "../src/runtime/protocol.ts";

/** A stateless decision from a durable checkpoint. Reissuing the request cannot execute a tool. */
export function schedule({ generation, assistant, calls, settled }: Boundary): Instruction {
	const id = (n: number) => Number.isSafeInteger(n) && n > 0;
	if (!id(generation) || !id(assistant) || !Array.isArray(calls) || !calls.length || calls.length > MAX_MESSAGES ||
		calls.some((call) => typeof call !== "string" || !call) || new Set(calls).size !== calls.length ||
		!Array.isArray(settled) || !settled.length || settled.length > calls.length ||
		settled.some(({ task, entry }) => !id(task) || task === generation || !id(entry) || entry <= assistant) ||
		new Set(settled.map((item) => item.task)).size !== settled.length ||
		new Set(settled.map((item) => item.entry)).size !== settled.length) throw new Error("Invalid scheduling boundary");
	return settled.length === calls.length ? { type: "finish" } : { type: "dispatch", call: calls[settled.length] };
}

/** Bound concurrent uploads and provider work. Waiters retain no assembled prompt. */
export class RuntimeScheduler {
	private running = 0;
	private queue = new Set<() => void>();
	private readonly capacity: number;

	constructor(capacity = 4) {
		this.capacity = capacity;
	}

	async run(signal: AbortSignal, work: () => Promise<void>) {
		signal.throwIfAborted();
		if (this.running >= this.capacity) {
			await new Promise<void>((resolve, reject) => {
				const start = () => {
					signal.removeEventListener("abort", cancel);
					resolve();
				};
				const cancel = () => {
					this.queue.delete(start);
					reject(signal.reason);
				};
				this.queue.add(start);
				signal.addEventListener("abort", cancel, { once: true });
			});
		} else this.running++;
		try {
			signal.throwIfAborted();
			await work();
		} finally {
			const next = this.queue.values().next().value;
			if (next) {
				this.queue.delete(next);
				next();
			} else this.running--;
		}
	}
}
