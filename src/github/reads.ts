/**
 * How github_api asks for a repo's code and shows it, for the paths whose plain answers a model can't read well: a
 * file's comes as base64 inside JSON, and a folder's, a tree's and a code search's carry a dozen URLs for each path.
 * The file is asked for as its text, the others are shown a line for each path. Any other path is untouched.
 */
export type RepoRead = { readonly kind: "contents" | "tree" | "search"; readonly accept?: string };

/** A listing is read whole to be shown by its paths; past this it is refused, folder by folder being the way. */
export const LISTING_CHARS = 8_000_000;
const FRAGMENTS = 3;
const FRAGMENT_CHARS = 400;

export function repoRead(path: string): RepoRead | undefined {
	const route = path.split("?")[0]!;
	if (/^\/repos\/[^/]+\/[^/]+\/(?:contents(?:\/|$)|readme(?:\/|$))/.test(route)) return { kind: "contents", accept: "application/vnd.github.raw" };
	if (/^\/repos\/[^/]+\/[^/]+\/git\/trees\/./.test(route)) return { kind: "tree" };
	if (route === "/search/code") return { kind: "search", accept: "application/vnd.github.text-match+json" };
	return undefined;
}

const line = (path: string, folder: boolean, size: unknown) => (folder ? `${path}/` : typeof size === "number" ? `${path}\t${size} bytes` : path);

/** A listing's JSON as lines; undefined when it isn't the shape expected (shown as it came then). */
function listingText(kind: RepoRead["kind"], json: unknown): string | undefined {
	if (kind === "contents") {
		if (!Array.isArray(json) || !json.every((each) => typeof each?.path === "string" && typeof each.type === "string")) return undefined;
		return (json as { path: string; type: string; size?: number }[]).map((each) => line(each.path, each.type === "dir", each.size)).join("\n");
	}
	const body = json as { tree?: unknown; truncated?: unknown; items?: unknown; total_count?: unknown; incomplete_results?: unknown } | null;
	if (kind === "tree") {
		if (!Array.isArray(body?.tree)) return undefined;
		const entries = body.tree as { path?: unknown; type?: unknown; size?: unknown }[];
		// Folders are said by their files' paths in a recursive tree, but a tree of one level has only their names.
		return [...entries.map((each) => line(String(each.path), each.type === "tree", each.size)), ...(body.truncated === true ? ["[GitHub cut this tree short: list its folders one by one]"] : [])].join("\n");
	}
	if (!Array.isArray(body?.items)) return undefined;
	const items = body.items as { path?: unknown; repository?: { full_name?: unknown }; text_matches?: { fragment?: unknown }[] }[];
	const head = `${String(body.total_count ?? items.length)} ${body.total_count === 1 ? "match" : "matches"}, ${items.length} shown${body.incomplete_results === true ? " (GitHub's search ran out of time: there may be more)" : ""}`;
	return [
		head,
		...items.map((each) => {
			const fragments = (each.text_matches ?? []).flatMap((match) => (typeof match.fragment === "string" ? [match.fragment] : [])).slice(0, FRAGMENTS);
			return [`${String(each.repository?.full_name ?? "")} ${String(each.path)}`.trim(), ...fragments.map((text) => text.slice(0, FRAGMENT_CHARS).replace(/^/gm, "    "))].join("\n");
		}),
	].join("\n");
}

/** A listing's whole answer (`text`, JSON) as lines; as it came when it isn't one after all. */
export function shownListing(kind: RepoRead["kind"], text: string): string {
	try {
		return listingText(kind, JSON.parse(text)) ?? text;
	} catch {
		return text;
	}
}
