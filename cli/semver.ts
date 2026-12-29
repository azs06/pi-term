/** Versions as semver.org orders them. No Node or Workers APIs: the Worker uses it too (src/runner/versions.ts). */

const NUMBER = "(0|[1-9][0-9]*)";
const PRE = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(${PRE}(?:\\.${PRE})*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`);

export type Version = { readonly numbers: readonly string[]; readonly pre: readonly string[]; readonly build?: string };

export function parseVersion(text: string): Version | undefined {
	const [, major, minor, patch, pre, build] = VERSION.exec(text) ?? [];
	return major === undefined ? undefined : { numbers: [major, minor, patch], pre: pre?.split(".") ?? [], ...(build !== undefined && { build }) };
}

/** Digits without leading zeros, of any length. */
const byNumber = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/** Below 0 when `a` is the older, 0 when neither is: what follows a `+` doesn't count. */
export function compareVersions(a: Version, b: Version): number {
	for (const [at, number] of a.numbers.entries()) {
		const order = byNumber(number, b.numbers[at]);
		if (order !== 0) return order;
	}
	// A release comes after its pre-releases.
	if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
	for (const [at, mine] of a.pre.entries()) {
		const theirs = b.pre[at];
		if (theirs === undefined) return 1;
		const numeric = [mine, theirs].map((part) => /^[0-9]+$/.test(part));
		const order = numeric[0] && numeric[1] ? byNumber(mine, theirs) : numeric[0] ? -1 : numeric[1] ? 1 : mine < theirs ? -1 : mine > theirs ? 1 : 0;
		if (order !== 0) return order;
	}
	return a.pre.length - b.pre.length;
}
