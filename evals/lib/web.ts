/**
 * The web, for the evals: a scenario's own pages and search results, so a question about something current has one
 * right answer. The local Worker's web_search and web_fetch ask this server (EVAL_WEB_URL, src/web/extension.ts)
 * instead of a search provider and a browser; each run's agent sees only its scenario's pages.
 */
import { createServer, type Server } from "node:http";

/** A page of a scenario's web. */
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
	readonly close: () => void;
};

/** Serve `GET /search?agent=&q=&limit=` and `GET /page?agent=&url=` on localhost. */
export async function startEvalWeb(port: number): Promise<EvalWeb> {
	const sites = new Map<string, readonly WebPage[]>();
	const server: Server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://localhost");
		const pages = sites.get(url.searchParams.get("agent") ?? "") ?? [];
		const json = (status: number, body: unknown) => {
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify(body));
		};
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
	return { url: `http://127.0.0.1:${typeof bound === "object" && bound !== null ? bound.port : port}`, set: (agent, pages) => void sites.set(agent, pages), close: () => void server.close() };
}
