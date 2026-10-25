/* The bearer token this browser keeps (pi-term.token). Never in the store: only the fetchers and the socket read it. */

const TOKEN_KEY = "pi-term.token";

function readToken(): string | undefined {
	try {
		return localStorage.getItem(TOKEN_KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

let memoryToken = readToken();

export function token(): string | undefined {
	return memoryToken;
}

export function writeToken(next: string | undefined): void {
	try {
		if (next) localStorage.setItem(TOKEN_KEY, next);
		else localStorage.removeItem(TOKEN_KEY);
	} catch {
		// Private mode: the token lasts for this page only.
	}
	memoryToken = next;
}
