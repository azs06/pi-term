import { expect, it } from "vitest";
import { aliasLabel, branchPreview, dropPublished, MAX_PUBLISHED, previewPending, publishedRecords, recordPublished, sameIncarnation } from "../../src/published.ts";
import { liveCount, previewComing, previewMeta, publishedMeta, shortUrl } from "../../public/app/ui/changes/published.ts";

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
	const app = { kind: "app" as const, name: "demo", version: 4, url: "https://apps.example/demo/", publicUrl: "https://apps.example/p/demo/", publicVersion: 3, updatedAt: 0 };
	expect(publishedMeta(app)).toBe("App · v4 · public (v3)");
	expect(publishedMeta({ ...app, publicUrl: null, publicVersion: null })).toBe("App · v4 · only you");
	expect(publishedMeta({ kind: "file", id: "x", name: "a.pdf", url: "u", publicUrl: null, contentType: "", size: 1, updatedAt: 0 })).toBe("Shared file · only you");
	expect(previewMeta({ url: "u", name: "n", state: "building" })).toBe("Cloudflare preview · building · public, managed on Cloudflare");
	expect(shortUrl("https://pi-session-site.acct.workers.dev/")).toBe("pi-session-site.acct.workers.dev");
	expect(shortUrl("https://apps.example/demo/")).toBe("apps.example/demo");
	expect(liveCount({ items: [app], preview: { url: "u", name: "n", state: "ready" } })).toBe(2);
	expect(liveCount(undefined)).toBe(0);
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
