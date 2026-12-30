/* What the sandbox providers' adapters share: calling an API with a limit, and errors the user can read. */

/** How long a call may take. Creating waits longer: the provider may pull the image first. */
export const API_TIMEOUT_MS = 30_000;
export const CREATE_TIMEOUT_MS = 120_000;

/** The runner's start command in the image (cloud/Dockerfile ENTRYPOINT). */
const ENTRYPOINT = "/usr/local/bin/pi-term-entrypoint";

/** Run the machine for at most this long: its own limit, whatever happens to whoever should stop it. */
export function bootCommand(deadlineS: number): string {
	return `exec timeout -k 10 ${deadlineS} ${ENTRYPOINT}`;
}

export class SandboxError extends Error {
	/** The HTTP status, when the provider answered. */
	readonly status: number | undefined;

	constructor(message: string, status?: number) {
		super(message);
		this.status = status;
	}

	/** The provider said no (a key revoked, an app gone, a limit reached): it did nothing. */
	get refused(): boolean {
		return this.status !== undefined && this.status >= 400 && this.status < 500 && this.status !== 408;
	}
}

/** One line, short, and never the key. */
export function plain(text: string, key: string): string {
	return text.split(key).join("[key]").replace(/\s+/g, " ").trim().slice(0, 200);
}

/** The words of an error body: `{message}`, `{error}`, or its text. */
function reasonOf(body: string): string {
	try {
		const parsed = JSON.parse(body) as { message?: unknown; error?: unknown } | null;
		for (const value of [parsed?.message, parsed?.error]) if (typeof value === "string" && value) return value;
	} catch {
		// Not JSON: its text, unless it is a page.
	}
	return body.trimStart().startsWith("<") ? "" : body;
}

/** Call a provider. Answers a response that is ok, or `undefined` for a 404 when `missing` allows one. */
export async function call(provider: string, key: string, fetcher: typeof fetch, url: string, init: RequestInit & { timeoutMs?: number; missing?: boolean } = {}): Promise<Response | undefined> {
	const { timeoutMs = API_TIMEOUT_MS, missing = false, ...request } = init;
	let response: Response;
	try {
		response = await fetcher(url, { ...request, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
	} catch (error) {
		const timedOut = error instanceof Error && error.name === "TimeoutError";
		throw new SandboxError(`${provider} ${timedOut ? `did not answer within ${Math.round(timeoutMs / 1000)} s` : `could not be reached (${plain(error instanceof Error ? error.message : String(error), key)})`}`);
	}
	if (response.ok) return response;
	const reason = plain(reasonOf(await response.text().catch(() => "")), key);
	if (missing && response.status === 404) return undefined;
	const what = response.status === 401 || response.status === 403 ? "refused the key" : `answered ${response.status}`;
	throw new SandboxError(`${provider} ${what}${reason ? `: ${reason}` : ""}`, response.status);
}

export async function json<T>(provider: string, response: Response): Promise<T> {
	try {
		return await response.json<T>();
	} catch {
		throw new SandboxError(`${provider} sent an answer that isn't JSON`);
	}
}

/**
 * Whether a start failed for the account, by its error's words, which are all that crosses from the Box: a key refused
 * or unreadable, a bill, an app or template that is gone. Starting again can't help until the user changes it.
 */
export function accountProblem(message: string): boolean {
	return /refused the key|answered 40[24]\b|set it up again in Settings/.test(message);
}
