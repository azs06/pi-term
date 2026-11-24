/**
 * The harness's end of the /client socket: frames in, and every wait bounded. A socket that closes or fails ends each
 * wait at once with an error (a harness error, not the model's), and every wait after it too: a run never hangs on a
 * socket that is gone. Its own module, so a fake socket can drive it in the unit tests.
 */

/** What the client needs of a WebSocket. */
export type ClientSocket = {
	/** A message, close or error event: only its data, code and reason are read. */
	readonly addEventListener: (type: "message" | "close" | "error", listener: (event: any) => void) => void;
};

export class Client {
	private lost: Error | undefined;
	private readonly pending = new Set<(error: Error) => void>();

	constructor(socket: ClientSocket, onMessage: (data: string) => void) {
		socket.addEventListener("message", (event) => onMessage(String(event.data)));
		socket.addEventListener("close", (event) => this.fail(`the client socket closed (code ${event.code ?? "?"}${event.reason ? ` ${event.reason}` : ""})`));
		socket.addEventListener("error", () => this.fail("the client socket failed"));
	}

	private fail(message: string): void {
		if (this.lost !== undefined) return;
		this.lost = new Error(message);
		for (const reject of [...this.pending]) reject(this.lost);
	}

	/**
	 * Wait for `start`'s `done` to be called, at most `ms`; then `timeout` decides: a value to resolve with, or an error to
	 * throw. The socket closing or failing first throws.
	 */
	wait<T>(ms: number, start: (done: (value: T) => void) => void, timeout: () => T | Error): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (this.lost !== undefined) return reject(this.lost);
			let over = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (end: () => void) => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				this.pending.delete(onLost);
				end();
			};
			const onLost = (error: Error) => finish(() => reject(error));
			this.pending.add(onLost);
			timer = setTimeout(
				() =>
					finish(() => {
						const value = timeout();
						if (value instanceof Error) reject(value);
						else resolve(value);
					}),
				ms,
			);
			timer.unref?.();
			start((value) => finish(() => resolve(value)));
		});
	}
}
