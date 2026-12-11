/*
 * localStorage, which a private window or blocked site data makes throw: every read and write here survives that, the
 * choice then lasting for this page only.
 */

export function safeStorage(): Storage | undefined {
	try {
		return localStorage;
	} catch {
		return undefined;
	}
}

export function readKey(key: string): string | undefined {
	try {
		return localStorage.getItem(key) ?? undefined;
	} catch {
		return undefined;
	}
}

export function writeKey(key: string, value: string | undefined): void {
	try {
		if (value === undefined) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		// Private mode, or storage full: kept for this page only.
	}
}
