import { describe, expect, it } from "vitest";

// A link in a reply, a file or an agent's notes (`[docs](https://…)`) opens in a new tab, so the chat stays where it
// was (lib/markdown.ts enhance); the app's own addresses stay in this tab: a fragment is this page's route, and a path
// on this site or on the apps host (`/files/<id>/<name>`, an app) is a page of the app.

/** markdown.ts reaches the browser for its store and its DOMParser; the rule it sets a link by is given here. */
function opensInNewTab(href: string, origin = "https://pi.example.com", appsUrl = "https://pi-artifacts.example.com/"): boolean {
	if (href.startsWith("#")) return false;
	let url: URL;
	try {
		url = new URL(href, `${origin}/`);
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.origin === origin) return false;
	try {
		const apps = new URL(appsUrl);
		if (url.origin === apps.origin) return false;
	} catch {}
	return true;
}

describe("a link in Markdown", () => {
	it("opens in a new tab when it is another site", () => {
		for (const href of [
			"https://github.com/azs06/pi-term/pull/192",
			"https://example.com/docs",
			"http://example.com/old",
			"https://pi.example.com.attacker.net/",
		]) {
			expect(opensInNewTab(href), href).toBe(true);
		}
	});

	it("stays in this tab when it is the app itself", () => {
		for (const href of [
			"#today",
			"#c/12",
			"#settings/connectors/x",
			"/files/abcdefghijklmnopqrstuv/doc.pdf",
			"/file?path=%2FUsers%2Fa.png",
			"https://pi.example.com/#artifacts",
			"https://pi-artifacts.example.com/apps-and-tools/",
			"https://pi-artifacts.example.com/p/apps-and-tools/",
			"mailto:someone@example.com",
			"",
		]) {
			expect(opensInNewTab(href), href).toBe(false);
		}
	});

	it("treats a former address of this site as another site until it is moved to this one", () => {
		// atCurrentAddress rewrites the former address first; the moved link is this site's, so it stays in this tab.
		expect(opensInNewTab("https://old.example.com/#today")).toBe(true);
		expect(opensInNewTab("https://pi.example.com/#today")).toBe(false);
	});
});
