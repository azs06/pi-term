import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { READY, settleScript } from "../src/apps/pdf-settle.ts";
import { appPdf, PDF_PREVIEW_MS } from "../src/apps/pdf.ts";
import { appsRoute } from "../src/apps/routes.ts";
import { createPreview, previewApp, publishApp } from "../src/apps/store.ts";

const bucket = () => env.FILES!;
const APPS = "https://apps.example";

type Options = { url: string; allowRequestPattern: string[]; pdfOptions: Record<string, unknown>; addScriptTag: { content: string }[]; waitForSelector: { selector: string }; [key: string]: unknown };

/** Browser Run's binding, faked: what it was asked, and what it answers. */
function fakeBrowser(answer: (options: Options) => Response | Promise<Response> = () => new Response("%PDF-1.4 fake", { headers: { "content-type": "application/pdf" } })) {
	const calls: { action: string; options: Options }[] = [];
	const browser = {
		quickAction: async (action: string, options: Options) => {
			calls.push({ action, options });
			return answer(options);
		},
	} as unknown as BrowserRun;
	return { browser, calls };
}

const tokenOf = (url: string) => url.split("/").at(-2)!;
const previews = async (name: string) => (await bucket().list({ prefix: `apps/${name}/previews/` })).objects.length;
const route = (path: string, browser: BrowserRun | undefined, init?: RequestInit) => appsRoute(new Request(`https://pi.example/apps/${path}`, init), bucket(), `${APPS}/`, path.split("?")[0]!, undefined, browser);
const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error;

describe("an app as a PDF", () => {
	it("renders the named app's own preview, A4 with its backgrounds, and answers an attachment", async () => {
		await publishApp(bucket(), "report", { "index.html": "<details><summary>More</summary>hidden</details>" });
		let opened: unknown;
		const { browser, calls } = fakeBrowser(async (options) => {
			// The link is live while the browser is on it, and serves the app's current version.
			opened = await previewApp(bucket(), "report", tokenOf(options.url));
			return new Response("%PDF-1.4 fake");
		});
		// An address in the request is never the one rendered.
		const response = await route("report/pdf?url=https://evil.example/", browser);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/pdf");
		expect(response.headers.get("content-disposition")).toBe('attachment; filename="report.pdf"');
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(new TextDecoder().decode(await response.arrayBuffer())).toBe("%PDF-1.4 fake");
		expect(opened).toMatchObject({ name: "report", version: 1 });

		expect(calls).toHaveLength(1);
		const { action, options } = calls[0]!;
		expect(action).toBe("pdf");
		expect(options.url).toMatch(/^https:\/\/apps\.example\/preview\/report\/[0-9a-f]{32}\/$/);
		// Nothing outside that link may load (a redirect to a sign-in page included).
		const allowed = options.allowRequestPattern.map((pattern) => new RegExp(pattern));
		const may = (url: string) => allowed.some((pattern) => pattern.test(url));
		expect(may(`${options.url}style.css`)).toBe(true);
		expect(may("data:image/png;base64,AA==")).toBe(true);
		expect(may("https://apps.example/report/")).toBe(false);
		expect(may("https://appsXexample/preview/report/x/")).toBe(false);
		expect(may(`https://evil.example/?u=${options.url}`)).toBe(false);
		expect(options.pdfOptions).toMatchObject({ format: "a4", printBackground: true });
		expect(options.addScriptTag).toEqual([{ content: settleScript(options.url, "https://apps.example/report/") }]);
		expect(options.waitForSelector.selector).toBe(`html[${READY}]`);
		expect(options.cacheTTL).toBe(0);
		// And the link is gone once the PDF is made.
		expect(await previews("report")).toBe(0);
	});

	it("leaves a preview the agent holds as it was", async () => {
		await publishApp(bucket(), "held", { "index.html": "x" });
		const mine = (await createPreview(bucket(), "held"))!;
		await route("held/pdf", fakeBrowser().browser);
		await route("held/pdf", fakeBrowser(() => new Response("no", { status: 500 })).browser);
		expect(await previewApp(bucket(), "held", mine.token)).toMatchObject({ name: "held" });
		expect(await previews("held")).toBe(1);
	});

	it("says why it can't: no app, a demo, no binding, another method", async () => {
		await publishApp(bucket(), "plain", { "index.html": "x" });
		const { browser, calls } = fakeBrowser();
		expect((await route("nope/pdf", browser)).status).toBe(404);
		expect((await route("Bad.Name/pdf", browser)).status).toBe(404);
		expect((await route("plain/pdf/extra", browser)).status).toBe(404);
		expect((await route("plain/pdf", browser, { method: "POST" })).status).toBe(405);
		await bucket().put("apps/site/current.json", JSON.stringify({ name: "site", version: 1, files: ["index.html"], updatedAt: 1, hasWorker: false, demo: true }));
		const demo = await route("site/pdf", browser);
		expect(demo.status).toBe(400);
		expect(calls).toHaveLength(0);
		const unset = await route("plain/pdf", undefined);
		expect(unset.status).toBe(501);
		expect(await errorOf(unset)).toContain("BROWSER");
		expect(await previews("plain")).toBe(0);
	});

	it("turns Browser Run's failures into words, without the preview's token, and drops the link", async () => {
		await publishApp(bucket(), "broken", { "index.html": "x" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let token = "";
		const failing = (status: number, message: (url: string) => string) =>
			fakeBrowser((options) => {
				token = tokenOf(options.url);
				return Response.json({ success: false, errors: [{ message: message(options.url) }] }, { status });
			}).browser;
		const cases: [BrowserRun, number, RegExp][] = [
			[failing(429, () => "Rate limit exceeded"), 429, /at its limit/],
			[failing(422, () => "A timeout was reached. Check gotoOptions/waitForSelector options."), 504, /didn't finish loading/],
			[failing(422, () => "Network error when attempting to load page"), 502, /\/preview/],
			[failing(500, (url) => `odd failure at ${url} (${tokenOf(url)})`), 502, /odd failure at the app's page/],
			[
				fakeBrowser((options) => {
					token = tokenOf(options.url);
					throw new Error(`crashed on ${options.url}`);
				}).browser,
				502,
				/crashed on the app's page/,
			],
			[fakeBrowser(() => new Response("<html>oops")).browser, 502, /didn't answer with a PDF/],
		];
		for (const [browser, status, words] of cases) {
			const response = await route("broken/pdf", browser);
			const error = await errorOf(response);
			expect(response.status, error).toBe(status);
			expect(error).toMatch(words);
			expect(error).not.toContain(token);
			expect(await previews("broken")).toBe(0);
		}
		for (const [line] of warn.mock.calls) expect(line).not.toMatch(/[0-9a-f]{32}/);
		warn.mockRestore();
	});

	it("gives up on a browser that never answers", async () => {
		await publishApp(bucket(), "stuck", { "index.html": "x" });
		const response = await appPdf(bucket(), fakeBrowser(() => new Promise<Response>(() => {})).browser, APPS, "stuck", 50);
		expect(response.status).toBe(504);
		expect(await previews("stuck")).toBe(0);
	});

	it("gives its link a short life, in case it is never deleted, and says so when the delete fails", async () => {
		await publishApp(bucket(), "short", { "index.html": "x" });
		let live: [unknown, unknown] | undefined;
		const { browser } = fakeBrowser(async (options) => {
			const token = tokenOf(options.url);
			live = [await previewApp(bucket(), "short", token, Date.now() + PDF_PREVIEW_MS - 5000), await previewApp(bucket(), "short", token, Date.now() + PDF_PREVIEW_MS)];
			return new Response("%PDF-1.4");
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const stuck = new Proxy(bucket(), {
			get: (target, key) => (key === "delete" ? async () => Promise.reject(new Error("R2 is down")) : Reflect.get(target, key).bind(target)),
		});
		expect((await appPdf(stuck, browser, APPS, "short")).status).toBe(200);
		expect(live![0]).toMatchObject({ name: "short" });
		expect(live![1]).toBeUndefined();
		expect(warn.mock.calls.join()).toContain("wasn't deleted: Error: R2 is down");
		warn.mockRestore();
	});

	it("isn't led to another message by an app's name", async () => {
		await publishApp(bucket(), "timeout-timer", { "index.html": "x" });
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const response = await route("timeout-timer/pdf", fakeBrowser((options) => Response.json({ errors: [{ message: `odd at ${options.url}` }] }, { status: 500 })).browser);
		expect(response.status).toBe(502);
		warn.mockRestore();
	});

	it("is behind sign-in", async () => {
		expect((await exports.default.fetch("https://agent/apps/report/pdf")).status).toBe(401);
	});
});
