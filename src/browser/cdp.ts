/**
 * A minimal Chrome DevTools Protocol client over one WebSocket: send a command, get its result. Flattened sessions, so
 * page commands carry the attached target's sessionId. Events are kept only as a "load fired" signal.
 */

export type CdpSocket = {
	send(data: string): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	addEventListener(type: "close", listener: () => void): void;
	close(): void;
};

const TIMEOUT_MS = 30_000;

export class Cdp {
	private nextId = 1;
	private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	private loadWaiters: (() => void)[] = [];
	closed = false;

	constructor(private readonly socket: CdpSocket) {
		socket.addEventListener("message", (event) => {
			let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string };
			try {
				message = JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer));
			} catch {
				return;
			}
			if (message.id !== undefined) {
				const waiter = this.pending.get(message.id);
				this.pending.delete(message.id);
				if (message.error) waiter?.reject(new Error(message.error.message ?? "CDP error"));
				else waiter?.resolve(message.result ?? {});
			} else if (message.method === "Page.loadEventFired") {
				for (const wake of this.loadWaiters.splice(0)) wake();
			}
		});
		socket.addEventListener("close", () => {
			this.closed = true;
			for (const waiter of this.pending.values()) waiter.reject(new Error("the browser closed"));
			this.pending.clear();
		});
	}

	send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
		if (this.closed) return Promise.reject(new Error("the browser closed"));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out`));
			}, TIMEOUT_MS);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					resolve(value);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}

	/** Resolve on the next page load, or after `ms` (pages that never fire it, or same-page clicks). */
	nextLoad(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			this.loadWaiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	close(): void {
		this.closed = true;
		try {
			this.socket.close();
		} catch {
			// Already closed.
		}
	}
}
