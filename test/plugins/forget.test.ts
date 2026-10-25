import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { eraseOnCards, forgetInPluginApprovals } from "../../src/approvals/approvals.ts";
import { argsInFull, forgetInPlugins } from "../../src/plugins/host.ts";

const withKv = <T>(name: string, fn: (kv: SyncKvStorage) => T) => runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name)), (_instance, state) => fn(state.storage.kv));

const SECRET = "the launch is moved to the ninth of March";
const erase = (text: string) => text.split(SECRET).join("(forgotten)");

it("deletes every plugin's cache, audit ring and inbox whole, a plugin no longer in the registry's too, and keeps its sign-in and settings", async () => {
	const { deleted, left } = await withKv("plugin-forget-prefixes", (kv) => {
		const kept = { v: SECRET, at: 1, expiresAt: Date.now() + 60_000 };
		kv.put("plugin:x:c:mentions", kept);
		kv.put("plugin:x:audit:000000000000001:abcd1234", { ...kept, v: { tool: "x_post", method: "POST", path: "/2/tweets", hash: "h", body: `{"text":"${SECRET}"}`, bytes: 40 } });
		kv.put("plugin:x:inbox:1850000000000000000", kept);
		kv.put("plugin:gone:c:anything", kept);
		kv.put("plugin:hn:c:top", { ...kept, expiresAt: 1 });
		// What stays: credentials, the sign-in's record, settings, tool choices, the day's spend, and the sweep's mark.
		kv.put("plugin:x:secret", { iv: "i", data: "d" });
		kv.put("plugin:x:secrets", { set: ["clientSecret"], sealed: { iv: "i", data: "d" } });
		kv.put("plugin:x:grant", { generation: 3, account: { id: "42", handle: "me" } });
		kv.put("plugin:x:settings", { posting: true });
		kv.put("plugin:x:tools", { x_search: "ask" });
		kv.put("plugin:x:spend:2026-10-24", 0.12);
		kv.put("plugin-sweep-at", Date.now() + 60_000);
		kv.put("pluginish:c:other", "not a plugin's");
		const deleted = forgetInPlugins(kv);
		return { deleted, left: [...kv.list()].map(([key]) => key).filter((key) => key.startsWith("plugin")) };
	});
	expect(deleted).toBe(5);
	expect(left.sort()).toEqual(
		["plugin-sweep-at", "plugin:x:grant", "plugin:x:secret", "plugin:x:secrets", "plugin:x:settings", "plugin:x:spend:2026-10-24", "plugin:x:tools", "pluginish:c:other"].sort(),
	);
});

it("erases forgotten words from an integration's decided cards, drops its answerable ones and late approvals that show them, and leaves threads' and other cards alone", async () => {
	const result = await withKv("plugin-forget-approvals", (kv) => {
		const card = { what: "Post on X as @me", detail: `text: ${SECRET}`, conversationId: "7", at: 1, plugin: "x", binding: "42:3", digest: "d" };
		kv.put("approval:decided", { ...card, id: "decided", decision: "approved", decidedAt: 2 });
		kv.put("approval:parked", { ...card, id: "parked", parkedAt: 2 });
		kv.put("approval:other-words", { ...card, id: "other-words", detail: "text: hello", decision: "approved", decidedAt: 2 });
		kv.put("approval:thread", { ...card, id: "thread", conversationId: "9", parkedAt: 2 });
		kv.put("approval:email", { id: "email", what: "Send an email", detail: `body: ${SECRET}`, conversationId: "7", at: 1, decision: "approved", decidedAt: 2 });
		kv.put("approval-resume:7:decided", { id: "decided", at: 1, what: card.what, detail: card.detail, plugin: "x", binding: "42:3", digest: "d", until: Date.now() + 60_000 });
		kv.put("approval-resume:9:thread", { id: "thread", at: 1, what: card.what, detail: card.detail, plugin: "x", until: Date.now() + 60_000 });
		kv.put("approval-resume:7:other", { id: "other", at: 1, what: card.what, detail: "text: hello", plugin: "x", until: Date.now() + 60_000 });
		const changed = forgetInPluginApprovals(kv, erase, (id) => id === "9");
		return { changed, records: Object.fromEntries([...kv.list({ prefix: "approval" })]) as Record<string, any> };
	});
	expect(result.changed).toBe(3);
	// Decided: kept, for a late approval's rerun to be checked against, without the words.
	expect(result.records["approval:decided"]).toMatchObject({ id: "decided", decision: "approved", detail: "text: (forgotten)", digest: "d", plugin: "x", binding: "42:3" });
	// Still answerable, or approved late and not yet acted on: gone, so the forgotten words can't be sent on them.
	expect(result.records["approval:parked"]).toBeUndefined();
	expect(result.records["approval-resume:7:decided"]).toBeUndefined();
	// Not showing the words, a thread's, or not an integration's: as they were.
	expect(result.records["approval:other-words"]).toMatchObject({ detail: "text: hello" });
	expect(result.records["approval-resume:7:other"]).toMatchObject({ detail: "text: hello" });
	expect(result.records["approval:thread"]).toMatchObject({ detail: `text: ${SECRET}` });
	expect(result.records["approval-resume:9:thread"]).toMatchObject({ detail: `text: ${SECRET}` });
	expect(result.records["approval:email"]).toMatchObject({ detail: `body: ${SECRET}` });
});

it("finds forgotten words of several lines as a card shows them, indented under their argument's name", async () => {
	const words = "the launch is moved\nto the ninth of March\n\nkeep it quiet";
	const detail = `As @me on X\n\n${argsInFull({ text: `Update: ${words} (more soon)`, reply_to: "11" })}`;
	expect(detail).toContain("  to the ninth of March");
	const erase = eraseOnCards([words], "(forgotten)");
	expect(erase(detail)).toBe("As @me on X\n\ntext:\n  Update: (forgotten) (more soon)\n\nreply_to: 11");
	expect(erase("Post on X: the launch is moved to the ninth of March  keep it quiet")).toBe("Post on X: (forgotten)");
	expect(erase(`text: ${words}`)).toBe("text: (forgotten)");
	const changed = await withKv("plugin-forget-indented", (kv) => {
		kv.put("approval:decided", { id: "decided", what: "Post on X", detail, conversationId: "7", at: 1, plugin: "x", decision: "approved", decidedAt: 2 });
		const changed = forgetInPluginApprovals(kv, erase, () => false);
		return { changed, detail: kv.get<{ detail: string }>("approval:decided")?.detail };
	});
	expect(changed).toEqual({ changed: 1, detail: "As @me on X\n\ntext:\n  Update: (forgotten) (more soon)\n\nreply_to: 11" });
});

it("erases forgotten words from what a card leads with too: the post, and the post it quotes (only there, other people's words)", async () => {
	const result = await withKv("plugin-forget-lead", (kv) => {
		const lead = { text: "thanks!", short: "reply to @alice", quote: { author: "@alice", text: `psst: ${SECRET}`, url: "https://x.com/alice/status/11" }, cost: "Costs $0.010", change: "Change the reply to @alice: " };
		const card = { what: "Reply on X as @me", detail: "text: thanks!\nreply_to: 11", conversationId: "7", at: 1, plugin: "x", binding: "3:42", lead };
		kv.put("approval:decided", { ...card, id: "decided", decision: "denied", decidedAt: 2 });
		kv.put("approval:waiting", { ...card, id: "waiting" });
		kv.put("approval:mine", { ...card, id: "mine", lead: { ...lead, text: SECRET, quote: undefined }, decision: "approved", decidedAt: 2 });
		const changed = forgetInPluginApprovals(kv, erase, () => false);
		return { changed, records: Object.fromEntries([...kv.list({ prefix: "approval" })]) as Record<string, any> };
	});
	expect(result.changed).toBe(3);
	expect(result.records["approval:decided"].lead).toMatchObject({ text: "thanks!", quote: { author: "@alice", text: "psst: (forgotten)", url: "https://x.com/alice/status/11" } });
	// Still answerable: gone, as a card whose arguments show the words would.
	expect(result.records["approval:waiting"]).toBeUndefined();
	expect(result.records["approval:mine"].lead.text).toBe("(forgotten)");
});

it("drops a quoted post's link when a forgotten word is in it, rather than leave it broken", async () => {
	const handle = (text: string) => text.split("alice").join("(forgotten)");
	const lead = await withKv("plugin-forget-lead-link", (kv) => {
		const quote = { author: "@alice", text: "hi", url: "https://x.com/alice/status/11" };
		kv.put("approval:decided", { id: "decided", what: "Reply on X as @me", detail: "text: thanks!\nreply_to: 11", conversationId: "7", at: 1, plugin: "x", binding: "3:42", decision: "denied", decidedAt: 2, lead: { text: "thanks!", short: "reply to @alice", quote } });
		forgetInPluginApprovals(kv, handle, () => false);
		return kv.get<any>("approval:decided").lead;
	});
	expect(lead.short).toBe("reply to @(forgotten)");
	expect(lead.quote).toEqual({ author: "@(forgotten)", text: "hi" });
});
