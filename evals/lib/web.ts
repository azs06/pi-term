/**
 * The web, for the evals: a scenario's own pages and search results, so a question about something current has one
 * right answer. The local Worker's web_search and web_fetch ask this server (EVAL_WEB_URL, src/web/extension.ts)
 * instead of a search provider and a browser; each run's agent sees only its scenario's pages.
 */
import { createServer, type Server } from "node:http";

export type WebPage = {
	readonly url: string;
	readonly title: string;
	/** The search result's snippet. It may be stale or partial on purpose: the page is what counts. */
	readonly description: string;
	/** The page as Markdown, as web_fetch returns it. */
	readonly text: string;
	/** Extra words a search finds this page by, beyond its title and description. */
	readonly keywords?: string;
};

/** A scenario's GitHub repo: its files at the default branch, `main`. */
export type EvalRepo = { readonly name: string; readonly files: Readonly<Record<string, string>> };

/** GitHub's answer for a path of a scenario's repo, as far as an agent reads one: the repo, contents, trees and code search. */
export function repoAnswer(repo: EvalRepo, url: URL): { status: number; body: unknown } {
	const none = { status: 404, body: { message: "Not Found" } };
	const at = `/repos/${repo.name}`;
	const paths = Object.keys(repo.files);
	const file = (path: string) => ({ name: path.split("/").at(-1), path, type: "file", size: repo.files[path]!.length });
	if (url.pathname === "/search/code") {
		const asked = (url.searchParams.get("q") ?? "").replace(/\b[a-z]+:\S+/g, " ").toLowerCase().match(/[a-z0-9_]+/g) ?? [];
		const found = paths.filter((path) => asked.every((word) => `${path}\n${repo.files[path]}`.toLowerCase().includes(word)));
		return { status: 200, body: { total_count: found.length, incomplete_results: false, items: found.map((path) => ({ ...file(path), repository: { full_name: repo.name } })) } };
	}
	if (url.pathname !== at && !url.pathname.startsWith(`${at}/`)) return none;
	const rest = decodeURIComponent(url.pathname.slice(at.length)).replace(/\/$/, "");
	if (rest === "") return { status: 200, body: { full_name: repo.name, default_branch: "main", private: true } };
	if (rest === "/readme") return repo.files["README.md"] === undefined ? none : { status: 200, body: repo.files["README.md"] };
	if (rest.startsWith("/git/trees/")) return { status: 200, body: { sha: "main", truncated: false, tree: paths.map((path) => ({ path, type: "blob", size: repo.files[path]!.length })) } };
	if (rest === "/pulls" || rest === "/issues" || rest === "/commits") return { status: 200, body: [] };
	if (rest !== "/contents" && !rest.startsWith("/contents/")) return none;
	const path = rest.slice("/contents/".length);
	if (repo.files[path] !== undefined) return { status: 200, body: repo.files[path] };
	const prefix = path === "" ? "" : `${path}/`;
	const inside = paths.filter((each) => each.startsWith(prefix));
	const folders = [...new Set(inside.filter((each) => each.slice(prefix.length).includes("/")).map((each) => prefix + each.slice(prefix.length).split("/")[0]))];
	return inside.length === 0 ? none : { status: 200, body: [...folders.map((each) => ({ name: each.split("/").at(-1), path: each, type: "dir", size: 0 })), ...inside.filter((each) => !each.slice(prefix.length).includes("/")).map(file)] };
}

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
// Words every query has: a page isn't found by them.
const STOP = new Set(["the", "a", "an", "of", "in", "on", "for", "to", "and", "is", "are", "who", "what", "when", "how", "now", "right", "current", "currently", "latest", "today", "this", "so", "far", "s", "by", "at", "with", "from"]);

/**
 * The pages a query finds, best first: by how many of the query's words a page's title, description and keywords
 * hold. Ties keep the scenario's order, so a scenario decides which page a careless reader sees first.
 */
export function searchPages(pages: readonly WebPage[], query: string, limit: number): WebPage[] {
	const asked = [...new Set(words(query))].filter((word) => !STOP.has(word));
	return pages
		.map((page, index) => {
			const has = new Set(words(`${page.title} ${page.description} ${page.keywords ?? ""}`));
			return { page, index, score: asked.filter((word) => has.has(word)).length };
		})
		.filter((hit) => hit.score > 0)
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.slice(0, limit)
		.map((hit) => hit.page);
}

/** A URL without its fragment, trailing slash, or `www.`: how a model retypes one. */
const sameUrl = (url: string) => url.replace(/#.*$/, "").replace(/\/$/, "").replace(/^(https?:\/\/)www\./, "$1");

export type EvalWeb = {
	readonly url: string;
	/** Give a run's agent its pages (none: every search comes back empty). */
	readonly set: (agent: string, pages: readonly WebPage[]) => void;
	/** Give a run's agent its GitHub repo. */
	readonly setRepo: (agent: string, repo: EvalRepo) => void;
	readonly close: () => void;
};

/** Serve `GET /search?agent=&q=&limit=` and `GET /page?agent=&url=` on localhost. */
export async function startEvalWeb(port: number): Promise<EvalWeb> {
	const sites = new Map<string, readonly WebPage[]>();
	const repos = new Map<string, EvalRepo>();
	const server: Server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const pages = sites.get(url.searchParams.get("agent") ?? "") ?? [];
		const json = (status: number, body: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		};
		const github = /^\/github\/([a-z0-9]+)(\/.*)$/.exec(url.pathname);
		if (github !== null) {
			const repo = repos.get(github[1]!);
			if (repo === undefined) return json(404, { message: "Not Found" });
			const { status, body } = repoAnswer(repo, new URL(`${github[2]}${url.search}`, "http://localhost"));
			if (typeof body !== "string") return json(status, body);
			response.writeHead(status, { "content-type": "application/vnd.github.raw; charset=utf-8" });
			return response.end(body);
		}
		if (url.pathname === "/search") {
			const found = searchPages(pages, url.searchParams.get("q") ?? "", Number(url.searchParams.get("limit") ?? 5));
			return json(200, { items: found.map(({ title, url: href, description }) => ({ title, url: href, description })) });
		}
		if (url.pathname === "/page") {
			const wanted = sameUrl(url.searchParams.get("url") ?? "");
			const page = pages.find((each) => sameUrl(each.url) === wanted);
			return page === undefined ? json(404, { error: "404 Not Found" }) : json(200, { markdown: page.text });
		}
		json(404, { error: "unknown path" });
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	const bound = server.address();
	return { url: `http://127.0.0.1:${typeof bound === "object" && bound !== null ? bound.port : port}`, set: (agent, pages) => void sites.set(agent, pages), setRepo: (agent, repo) => void repos.set(agent, repo), close: () => void server.close() };
}
