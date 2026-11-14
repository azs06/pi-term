import { describe, expect, it } from "vitest";
import { askToConfirm, confirming, confirmNow, dismissConfirm } from "../../public/app/ui/common/confirm.ts";
import { artifactDeleteAsk, artifactMeta, galleryCount, type GalleryItem, markdownExcerpt, previewKind, publicBadge, textExcerpt, wholeLines } from "../../public/app/ui/pages/artifacts.ts";
import { modelNamer } from "../../public/app/usage.js";

const now = Date.UTC(2026, 10, 12, 12, 0);
const app = (fields: Partial<Extract<GalleryItem, { kind: "app" | "page" }>> = {}): GalleryItem => ({ kind: "app", name: "tip-calculator", version: 4, url: "/a/tip", publicUrl: null, updatedAt: now - 2 * 3600e3, ...fields });
const file: GalleryItem = { kind: "file", id: "f1", name: "budget.csv", url: "/f/1", publicUrl: null, contentType: "text/csv", size: 2048, updatedAt: now - 40 * 60e3 };

describe("an artifact's card", () => {
	it("says what it is and when it changed, nothing more", () => {
		expect(artifactMeta(app(), now)).toBe("App · 2h ago");
		expect(artifactMeta(app({ kind: "page", updatedAt: now - 3 * 86400e3 }), now)).toBe("Page · 3d ago");
		expect(artifactMeta(file, now)).toBe("File · 40m ago");
	});

	it("badges it Private, Public, or Public at the version shown, with the latest as a hint", () => {
		expect(publicBadge(app())).toMatchObject({ text: "Private" });
		expect(publicBadge(app({ publicUrl: "/p/tip", publicVersion: 4 }))).toMatchObject({ text: "Public" });
		expect(publicBadge(app({ publicUrl: "/p/tip", publicVersion: 4 })).hint).toBeUndefined();
		const behind = publicBadge(app({ publicUrl: "/p/tip", publicVersion: 3 }));
		expect(behind.text).toBe("Public · v3");
		expect(behind.hint).toBe("Latest is v4");
		expect(behind.label).toContain("v3");
		expect(behind.label).toContain("v4");
		// A file has no versions: Public is all there is to say.
		const shared = publicBadge({ ...file, publicUrl: "/pf/1" });
		expect(shared.text).toBe("Public");
		expect(shared.hint).toBeUndefined();
	});

	it("sums the page up in its header: how many, and how many anyone with the link can open", () => {
		expect(galleryCount([app(), file, app({ publicUrl: "/p/tip" })])).toBe("3 artifacts, 1 public");
		expect(galleryCount([file])).toBe("1 artifact");
		expect(galleryCount([app({ publicUrl: "/p/a" }), { ...file, publicUrl: "/pf/1" }])).toBe("2 artifacts, 2 public");
	});

	it("asks before deleting, saying what goes with it", () => {
		expect(artifactDeleteAsk(app({ publicUrl: "/p/tip", publicVersion: 3 }))).toEqual({ title: "Delete tip-calculator?", body: "Every version is deleted and its public link stops working. This can't be undone." });
		expect(artifactDeleteAsk(file)).toEqual({ title: "Delete budget.csv?", body: "The file is deleted. This can't be undone." });
	});

	it("previews what is cheap and safe to show, by type and name; apps, pages and PDFs get a drawn tile", () => {
		const shared = (name: string, contentType: string, size = 900): GalleryItem => ({ ...file, name, contentType, size });
		expect(previewKind(app())).toBe("app");
		expect(previewKind(app({ kind: "page" }))).toBe("page");
		expect(previewKind(shared("sunset.png", "image/png"))).toBe("image");
		// An SVG shows as a picture too: in an <img> its scripts never run.
		expect(previewKind(shared("logo.svg", "image/svg+xml"))).toBe("image");
		// The server sends Markdown and CSV as text/plain: the name says which.
		expect(previewKind(shared("notes.md", "text/plain; charset=utf-8"))).toBe("markdown");
		expect(previewKind(shared("budget.csv", "text/plain; charset=utf-8"))).toBe("table");
		expect(previewKind(shared("tip.ts", "application/octet-stream"))).toBe("text");
		expect(previewKind(shared("data.json", "application/json"))).toBe("text");
		expect(previewKind(shared("train-times.pdf", "application/pdf"))).toBe("pdf");
		expect(previewKind(shared("site.html", "text/html; charset=utf-8"))).toBe("file");
		expect(previewKind(shared("archive.zip", "application/zip"))).toBe("file");
		// Too large, or empty: not worth a request.
		expect(previewKind(shared("huge.log", "text/plain", 5 * 1024 * 1024))).toBe("file");
		expect(previewKind(shared("empty.txt", "text/plain", 0))).toBe("file");
	});

	it("reads a preview's first lines as plain text", () => {
		expect(wholeLines("one\ntwo\nthr", true)).toBe("one\ntwo");
		expect(wholeLines("one\ntwo\nthree", false)).toBe("one\ntwo\nthree");
		expect(wholeLines("a single long line cut", true)).toBe("a single long line cut");
		const md = "# Kyoto trip\n\nA plan for **four days**, see [the map](https://x.test/m).\n\n```sh\ncurl x\n```\n- [ ] Book the _ryokan_\n> Go early\n| Day | Area |\n| --- | --- |\n| 1 | Fushimi |\n<img src=x onerror=alert(1)>\n";
		expect(markdownExcerpt(md)).toEqual([
			{ text: "Kyoto trip", heading: true },
			{ text: "A plan for four days, see the map.", heading: false },
			{ text: "curl x", heading: false },
			{ text: "Book the ryokan", heading: false },
			{ text: "Go early", heading: false },
			{ text: "Day · Area", heading: false },
			{ text: "1 · Fushimi", heading: false },
		]);
		expect(markdownExcerpt(md, 2)).toHaveLength(2);
		expect(textExcerpt("\n\nfn main() {\n\tprint()\n}\n", 2)).toEqual(["fn main() {", "  print()"]);
	});
});

describe("the confirm dialog", () => {
	it("runs the action once, then closes", async () => {
		let runs = 0;
		askToConfirm({ title: "Delete it?", body: "Gone for good.", action: "Delete", run: async () => void runs++ });
		expect(confirming.getState().ask?.title).toBe("Delete it?");
		const first = confirmNow();
		// A second tap while it runs does nothing.
		expect(await confirmNow()).toBe(false);
		expect(await first).toBe(true);
		expect(runs).toBe(1);
		expect(confirming.getState()).toMatchObject({ ask: undefined, busy: false });
	});

	it("keeps the question open with the reason when the action fails, so it can be tried again", async () => {
		let fail = true;
		askToConfirm({ title: "Remove it?", body: "", action: "Remove", run: async () => {
			if (fail) throw new Error("The server said no.");
		} });
		expect(await confirmNow()).toBe(false);
		expect(confirming.getState()).toMatchObject({ busy: false, failed: "The server said no." });
		expect(confirming.getState().ask?.title).toBe("Remove it?");
		fail = false;
		expect(await confirmNow()).toBe(true);
		expect(confirming.getState().ask).toBeUndefined();
	});

	it("does nothing on Cancel", async () => {
		let runs = 0;
		askToConfirm({ title: "Forget it?", body: "", action: "Forget", run: () => void runs++ });
		dismissConfirm();
		expect(confirming.getState().ask).toBeUndefined();
		expect(await confirmNow()).toBe(false);
		expect(runs).toBe(0);
	});
});

describe("Usage's model names", () => {
	const choices = [{ value: "anthropic/claude-haiku-5-5", label: "Claude Haiku 5.5" }];
	it("names a model as the picker does, else by its id past the provider", () => {
		const name = modelNamer(choices);
		expect(name("anthropic/claude-haiku-5-5")).toBe("Claude Haiku 5.5");
		expect(name("openrouter/acme/long-model")).toBe("acme/long-model");
		// The legend's catch-all is never a model's id.
		expect(name("other")).toBe("other models");
	});
});
