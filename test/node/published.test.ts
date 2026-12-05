import { expect, it } from "vitest";
import { aliasLabel, branchPreview, dropPublished, MAX_PUBLISHED, previewPending, publishedRecords, recordPublished, sameIncarnation, setPublishedDismissed } from "../../src/published.ts";
import { AUTO_HIDE_MS, chipLabel, hiddenRecently, liveCount, nextHideIn, onStrip, previewComing, previewMeta, publishedMeta, shortUrl, stripItems } from "../../public/app/ui/changes/published.ts";

const kv = () => {
	const map = new Map<string, unknown>();
	return { get: (key: string) => map.get(key), put: (key: string, value: unknown) => void map.set(key, value), delete: (key: string) => map.delete(key) } as unknown as SyncKvStorage;
};

it("keeps what a chat published newest first, once each, up to the cap", () => {
	const store = kv();
	recordPublished(store, 3, "app", "demo", 1);
	recordPublished(store, 3, "file", "f1", 2);
	recordPublished(store, 3, "app", "demo", 3);
	expect(publishedRecords(store, 3)).toEqual([
		{ kind: "app", key: "demo", at: 3 },
		{ kind: "file", key: "f1", at: 2 },
	]);
	expect(publishedRecords(store, 4)).toEqual([]);
	for (let i = 0; i < MAX_PUBLISHED + 5; i++) recordPublished(store, 3, "file", `x${i}`, 10 + i);
	expect(publishedRecords(store, 3)).toHaveLength(MAX_PUBLISHED);
});

it("reads a branch's preview from its Workers Build check run, the alias first", () => {
	const summary = "Version ID: c65fe45f-66df-47a4-8233-0bb2a3290d2f\nPreview URL: https://c65fe45f-site.acct.workers.dev\nPreview Alias URL: https://pi-session-site.acct.workers.dev\n";
	const run = { name: "Workers Builds: site", status: "completed", conclusion: "success", details_url: "https://dash.cloudflare.com/build", app: { slug: "cloudflare-workers-and-pages" }, output: { summary } };
	expect(branchPreview([{ name: "CI", app: { slug: "github-actions" } }, run])).toEqual({ url: "https://pi-session-site.acct.workers.dev", name: "Workers Builds: site", state: "ready", buildUrl: "https://dash.cloudflare.com/build" });
	expect(branchPreview([{ ...run, output: { summary: "Preview URL: https://abc-site.acct.workers.dev." } }])?.url).toBe("https://abc-site.acct.workers.dev");
	expect(branchPreview([{ ...run, status: "in_progress" }])?.state).toBe("building");
	expect(branchPreview([{ ...run, conclusion: "failure" }])?.state).toBe("failed");
	// A build without a URL yet, or none at all: no preview.
	expect(branchPreview([{ ...run, output: { summary: "Building…" } }])).toBeUndefined();
	expect(branchPreview([])).toBeUndefined();
});

it("words the strip's rows", () => {
	const now = Date.now();
	const app = { kind: "app" as const, name: "demo", version: 4, url: "https://apps.example/demo/", publicUrl: "https://apps.example/p/demo/", publicVersion: 3, updatedAt: 0, publishedAt: now };
	expect(publishedMeta(app)).toBe("App · v4");
	expect(publishedMeta({ ...app, demo: true })).toBe("Demo · v4");
	expect(publishedMeta({ kind: "file", id: "x", name: "a.pdf", url: "u", publicUrl: null, contentType: "", size: 1, updatedAt: 0 })).toBe("Shared file");
	expect(previewMeta({ url: "u", name: "n", state: "building" })).toBe("Cloudflare preview · building · public, managed on Cloudflare");
	expect(shortUrl("https://pi-session-site.acct.workers.dev/")).toBe("pi-session-site.acct.workers.dev");
	expect(shortUrl("https://apps.example/demo/")).toBe("apps.example/demo");
	expect(liveCount({ items: [app], preview: { url: "u", name: "n", state: "ready" } })).toBe(2);
	expect(liveCount(undefined)).toBe(0);
	// A build with no URL yet counts: the chip says a preview is coming.
	expect(liveCount({ items: [], pending: true })).toBe(1);
	expect(chipLabel({ items: [], pending: true })).toBe("Preview building…");
	expect(chipLabel({ items: [app], preview: { url: "u", name: "n", state: "building" } }, now)).toBe("1 artifact · Preview");
	expect(chipLabel({ items: [app, { ...app, name: "b" }] }, now)).toBe("2 artifacts");
});

it("shows an artifact above the composer for 24 hours unless hidden, and says when the next one goes", () => {
	const now = 10 * AUTO_HIDE_MS;
	const base = { kind: "file" as const, id: "x", name: "a.pdf", url: "u", publicUrl: null, contentType: "", size: 1, updatedAt: 0 };
	const fresh = { ...base, publishedAt: now - 1000 };
	const old = { ...base, id: "y", publishedAt: now - AUTO_HIDE_MS };
	const hidden = { ...base, id: "z", publishedAt: now - 1000, dismissedAt: now - 500 };
	expect(onStrip(fresh, now)).toBe(true);
	expect(onStrip(old, now)).toBe(false);
	expect(onStrip(hidden, now)).toBe(false);
	expect(hiddenRecently(hidden, now)).toBe(true);
	expect(hiddenRecently({ ...hidden, publishedAt: now - AUTO_HIDE_MS }, now)).toBe(false);
	expect(stripItems({ items: [fresh, old, hidden] }, now).map((item) => (item.kind === "file" ? item.id : item.name))).toEqual(["x"]);
	expect(liveCount({ items: [old, hidden] }, now)).toBe(0);
	expect(nextHideIn({ items: [fresh, old] }, now)).toBe(AUTO_HIDE_MS - 1000);
	expect(nextHideIn({ items: [old] }, now)).toBeUndefined();
});

it("hides a record from the strip by its publish, brings it back, and a republish clears the hide", () => {
	const store = kv();
	recordPublished(store, 3, "app", "demo", 1);
	recordPublished(store, 3, "file", "f1", 2);
	// A stale hide (an older publish) changes nothing.
	expect(setPublishedDismissed(store, 3, "app", "demo", true, 0, 50)).toBe(false);
	expect(setPublishedDismissed(store, 3, "app", "demo", true, 1, 50)).toBe(true);
	expect(publishedRecords(store, 3)).toEqual([
		{ kind: "file", key: "f1", at: 2 },
		{ kind: "app", key: "demo", at: 1, dismissedAt: 50 },
	]);
	expect(setPublishedDismissed(store, 3, "app", "demo", false, 1)).toBe(true);
	expect(publishedRecords(store, 3)[1]).toEqual({ kind: "app", key: "demo", at: 1 });
	setPublishedDismissed(store, 3, "app", "demo", true, undefined, 60);
	recordPublished(store, 3, "app", "demo", 70);
	expect(publishedRecords(store, 3)[0]).toEqual({ kind: "app", key: "demo", at: 70 });
	expect(setPublishedDismissed(store, 3, "app", "missing", true)).toBe(false);
});

it("tells an app made again under a name from the one a chat published, and drops records found gone", () => {
	const record = { kind: "app" as const, key: "demo", at: 100 };
	expect(sameIncarnation(record, { createdAt: 90 })).toBe(true);
	expect(sameIncarnation(record, { createdAt: 100 })).toBe(true);
	expect(sameIncarnation(record, { createdAt: 101 })).toBe(false);
	expect(sameIncarnation(record, {})).toBe(true);
	const store = kv();
	recordPublished(store, 3, "app", "a", 1);
	recordPublished(store, 3, "file", "f", 2);
	dropPublished(store, 3, [{ kind: "app", key: "a", at: 1 }]);
	expect(publishedRecords(store, 3).map((r) => r.key)).toEqual(["f"]);
	// A record made again since (another time) isn't the one dropped.
	recordPublished(store, 3, "file", "f", 5);
	dropPublished(store, 3, [{ kind: "file", key: "f", at: 2 }]);
	expect(publishedRecords(store, 3).map((r) => r.at)).toEqual([5]);
	dropPublished(store, 3, [{ kind: "file", key: "f", at: 5 }]);
	expect(publishedRecords(store, 3)).toEqual([]);
});

it("takes a branch's own alias, and another branch's build on the same commit by its version URL", () => {
	expect(aliasLabel("pi/session", "reformedtechorg")).toBe("pi-session-reformedtechorg");
	expect(aliasLabel("Feature/Add_Login!", "site")).toBe("feature-add-login-site");
	const summary = (alias: string) => `Preview URL: https://c65fe45f-site.acct.workers.dev\nPreview Alias URL: ${alias}\n`;
	const run = (alias: string) => ({ name: "Workers Builds: site", status: "completed", conclusion: "success", app: { slug: "cloudflare-workers-and-pages" }, output: { summary: summary(alias) } });
	expect(branchPreview([run("https://pi-x-site.acct.workers.dev")], "pi/x")?.url).toBe("https://pi-x-site.acct.workers.dev");
	// Branch B shares A's commit: A's alias isn't B's, so the version this commit built.
	expect(branchPreview([run("https://pi-a-site.acct.workers.dev")], "pi/b")?.url).toBe("https://c65fe45f-site.acct.workers.dev");
	// A long branch whose alias Cloudflare shortened still matches.
	expect(branchPreview([run("https://pi-a-very-long-site.acct.workers.dev")], "pi/a-very-long-branch-name-that-goes-on")?.url).toBe("https://pi-a-very-long-site.acct.workers.dev");
	// Without a branch, the alias as it is.
	expect(branchPreview([run("https://pi-a-site.acct.workers.dev")])?.url).toBe("https://pi-a-site.acct.workers.dev");
});

it("says a build is coming while a Workers Build runs, so the strip keeps asking", () => {
	const building = { name: "Workers Builds: site", status: "queued", app: { slug: "cloudflare-workers-and-pages" }, output: { summary: "" } };
	expect(previewPending([building])).toBe(true);
	expect(previewPending([{ ...building, status: "completed" }])).toBe(false);
	expect(previewPending([{ name: "CI", status: "queued", app: { slug: "github-actions" } }])).toBe(false);
	expect(previewComing({ items: [], pending: true })).toBe(true);
	expect(previewComing({ items: [], preview: { url: "u", name: "n", state: "building" } })).toBe(true);
	expect(previewComing({ items: [], preview: { url: "u", name: "n", state: "ready" } })).toBe(false);
	expect(previewComing(undefined)).toBe(false);
});
