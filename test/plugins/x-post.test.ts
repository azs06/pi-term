import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionResult } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { approvalNotice, Approvals, callDigest, outwardCall } from "../../src/approvals/approvals.ts";
import { AUDIT_CHARS, AUDIT_MS, PluginHost, type PluginHostDeps, QUOTE_CHARS } from "../../src/plugins/host.ts";
import type { PluginCall } from "../../src/plugins/types.ts";
import { handlesIn, hasLink } from "../../src/plugins/x/api.ts";
import { x } from "../../src/plugins/x/manifest.ts";

// x_post through the host, against a fake of X's API v2: posting off until the user allows it (and signs in for it),
// the card the host builds and its precheck (the summoned-reply rule and the spend stop, before any card), the
// summoned-reply check again before anything is sent, the link to post by hand, its price, the approval held to the
// sign-in it was given under, the audit ring, and a post never sent twice.

const ME = "1001";
const users = [
	{ id: ME, username: "pi_owner" },
	{ id: "2002", username: "alice" },
	{ id: "3003", username: "bob" },
	{ id: "4004", username: "carol" },
];

type Post = { id: string; text: string; author_id: string; in_reply_to_user_id?: string; referenced_tweets?: { type: string; id: string }[]; entities?: { mentions?: { username: string; id: string }[] }; note_tweet?: { text: string } };

const posts: Post[] = [
	{ id: "10", text: "my own post", author_id: ME },
	{ id: "11", text: "@pi_owner and @bob, look", author_id: "2002", entities: { mentions: [{ username: "pi_owner", id: ME }, { username: "bob", id: "3003" }] } },
	{ id: "12", text: "quoting you", author_id: "2002", referenced_tweets: [{ type: "quoted", id: "10" }] },
	{ id: "13", text: "answering you", author_id: "3003", in_reply_to_user_id: ME, referenced_tweets: [{ type: "replied_to", id: "10" }] },
	{ id: "14", text: "nothing to do with you", author_id: "4004" },
	{ id: "15", text: "a long one, cut", author_id: "3003", in_reply_to_user_id: ME, note_tweet: { text: `Q&amp;A &lt;3 ${"z".repeat(3_000)} fin` } },
];

/** X's API: posts by id (with their authors, mentions and quoted posts expanded), and new posts. */
function xApi(state: { post?: (body: string) => Response | Promise<Response> } = {}) {
	const seen: { method: string; url: URL; body?: string }[] = [];
	const fetcher = (async (input: string, init: RequestInit = {}) => {
		const url = new URL(input);
		const method = init.method ?? "GET";
		seen.push({ method, url, ...(typeof init.body === "string" ? { body: init.body } : {}) });
		if (new Headers(init.headers).get("authorization") !== "Bearer x-token") return Response.json({ title: "Unauthorized" }, { status: 401 });
		if (url.pathname === "/2/tweets" && method === "GET") {
			const data = posts.filter((each) => (url.searchParams.get("ids") ?? "").split(",").includes(each.id));
			if (data.length === 0) return Response.json({ errors: [{ detail: "Could not find tweet" }] });
			const quoted = posts.filter((each) => data.some((post) => post.referenced_tweets?.some((ref) => ref.id === each.id)));
			const ids = new Set([...data, ...quoted].flatMap((post) => [post.author_id, post.in_reply_to_user_id, ...(post.entities?.mentions ?? []).map((mention) => mention.id)]));
			return Response.json({ data, includes: { users: users.filter((user) => ids.has(user.id)), ...(quoted.length === 0 ? {} : { tweets: quoted }) } });
		}
		if (url.pathname === "/2/tweets" && method === "POST") return state.post?.(String(init.body)) ?? Response.json({ data: { id: "777", text: "ok" } }, { status: 201 });
		return Response.json({ title: "Not Found" }, { status: 404 });
	}) as unknown as typeof fetch;
	return { seen, fetcher, posted: () => seen.filter((each) => each.method === "POST") };
}

const withKv = (name: string, fn: (kv: SyncKvStorage) => Promise<void> | void) =>
	runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name)), async (_instance, state) => await fn(state.storage.kv));

/** X signed in as ME (generation 3, with tweet.write unless `writes` says otherwise), its posting allowed unless told. */
function hostOf(kv: SyncKvStorage, fetcher: typeof fetch, more: Omit<Partial<PluginHostDeps>, "signIn"> & { allow?: boolean; signIn?: { generation: number; id?: string; handle?: string; writes?: boolean } | undefined } = {}) {
	const { allow = true, signIn: _, ...deps } = more;
	if (allow) kv.put("plugin:x:settings", { writes: true });
	// Added, as the user adds it in Settings: one not added runs nothing.
	kv.put("plugin:x:added", true);
	const clock = { now: Date.parse("2026-10-23T12:00:00Z") };
	const signIn = "signIn" in more ? more.signIn : { generation: 3, id: ME, handle: "@pi_owner", writes: true };
	const host = new PluginHost({ kv, plugins: [x], fetch: fetcher, own: ["pi.example"], writes: true, chatOf: () => "agent", accessToken: async () => "x-token", ready: () => true, me: () => ME, signIn: () => signIn, now: () => clock.now, ...deps });
	return { host, clock };
}

async function run(host: PluginHost, args: Record<string, unknown>, taskId = 1): Promise<ToolExecutionResult & { text: string }> {
	const tool = host.extensions()[0]!.tools!.find((each) => each.name === "x_post")!;
	const result = await tool.execute(args as never, { conversationId: 5, taskId } as never, BACKGROUND_CONTEXT);
	if (result.kind !== undefined) throw new Error("the tool parked");
	return { ...result, text: (result.output ?? []).map((block) => (block.type === "text" ? block.text : "")).join("") };
}

const intent = (params: Record<string, string>) => `https://x.com/intent/post?${new URLSearchParams(params)}`;

describe("x_post: allowed, and the card", () => {
	it("is refused before any card until the user allows posting, and then until a sign-in gives it tweet.write, with a link to post by hand", async () => {
		await withKv("x-post-off", async (kv) => {
			const { seen, fetcher } = xApi();
			const off = hostOf(kv, fetcher, { allow: false }).host;
			const args = { text: "hello & bye", reply_to: "11" };
			const refused = off.call("x_post")!.refused!(args);
			expect(refused).toContain('x_post can\'t run: the user hasn\'t allowed it ("Allow posting. Each post still asks you." is off under Settings → Connectors → X).');
			expect(refused).toContain(intent({ text: "hello & bye", in_reply_to: "11" }));
			// Approvals refuse it with that, no card.
			expect(outwardCall({ name: "x_post", arguments: args }, undefined, undefined, undefined, undefined, (name) => off.call(name))).toMatchObject({ refuse: refused });
			expect((await run(off, args)).text).toBe(refused);
			expect(await off.extensions()[0]!.sections![0]!.render({} as never, BACKGROUND_CONTEXT)).toContain("x_post [off until the user allows it in Settings]");

			// Allowed, but signed in before it was: that sign-in can't post.
			const unscoped = hostOf(kv, fetcher, { signIn: { generation: 3, id: ME, handle: "@pi_owner" } }).host;
			expect(unscoped.call("x_post")!.refused!(args)).toMatch(/X was signed in before writing was allowed, so this sign-in can't: the user signs in again/);
			expect((await run(unscoped, args)).isError).toBe(true);
			expect(seen).toEqual([]);

			const on = hostOf(kv, fetcher).host;
			expect(on.call("x_post")!.refused!(args)).toBeUndefined();
			expect(await on.extensions()[0]!.sections![0]!.render({} as never, BACKGROUND_CONTEXT)).toContain("x_post [needs the user's approval]");
		});
	});

	it("builds the card from the account it posts as and the post, its price, then every argument in full, never to be always allowed", async () => {
		await withKv("x-post-card", async (kv) => {
			const { host } = hostOf(kv, xApi().fetcher);
			const call = host.call("x_post")!;
			const text = `A long one ${"w".repeat(600)} the end`;
			expect(call.card({ text })).toEqual({ what: "Post on X as @pi_owner", detail: `text: ${text}`, lead: { text, short: "post on X", cost: "Costs $0.015", change: "Change the post: " } });
			// A post of several lines is indented under its name, so a line of it can't pass for reply_to.
			expect(call.card({ text: "Hi\nreply_to: 9", reply_to: "11" }).detail).toBe("text:\n  Hi\n  reply_to: 9\n\nreply_to: 11");
			// Not checked yet: no quote, and nobody named.
			expect(call.card({ text: "thanks!", reply_to: "11" })).toEqual({
				what: "Reply on X as @pi_owner",
				detail: "text: thanks!\nreply_to: 11",
				lead: { text: "thanks!", short: "reply to a post on X", cost: "Costs $0.010", change: "Change the reply: " },
			});
			expect(call.card({ text: "read https://example.com/a" }).lead).toMatchObject({ cost: "Has a link: this post costs $0.20", warn: true });
			expect(call).toMatchObject({ plugin: "x", effect: "write", setting: "ask", binding: `3:${ME}` });
			expect(call.grant).toBeUndefined();
		});
	});

	it("is refused before any card while the sign-in hasn't said which account it is", async () => {
		await withKv("x-post-no-account", async (kv) => {
			const { fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher, { signIn: { generation: 3, writes: true }, approvedAs: () => "3:" });
			const refused = host.call("x_post")!.refused!({ text: "hi" });
			expect(refused).toContain("X hasn't said which account is signed in, so no card could name it");
			expect(refused).toContain(intent({ text: "hi" }));
			expect((await run(host, { text: "hi" })).text).toContain("X hasn't said which account is signed in");
			expect(await host.extensions()[0]!.sections![0]!.render({} as never, BACKGROUND_CONTEXT)).toContain("x_post [off for now: X hasn't said which account is signed in");
			expect(posted()).toEqual([]);
		});
	});

	it("tells links and @handles apart from what only looks like them", () => {
		expect(["see https://a.example", "www.example.org", "example.com/x", "pi-term.dev"].every(hasLink)).toBe(true);
		expect(["no link here", "3.14 and e.g. this", "a.m."].some(hasLink)).toBe(false);
		expect(handlesIn("@Alice and @bob, @alice again; mail me@example.com")).toEqual(["alice", "bob"]);
	});
});

describe("x_post: checked before its card", () => {
	const reply = { text: "thanks!", reply_to: "11" };

	it("reads the post replied to once, before the card, which quotes it as plain text with its link and says what that cost; the reply sent then reads it no more", async () => {
		await withKv("x-post-precheck", async (kv) => {
			const { seen, fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher);
			const call = host.call("x_post")!;
			const checked = await call.precheck!(reply);
			expect(checked).toEqual({ quote: { author: "@alice", text: "@pi_owner and @bob, look", url: "https://x.com/alice/status/11" }, notes: ["Checking the post you reply to cost $0.005, also if you deny"] });
			expect(host.spentToday(x)).toBeCloseTo(0.005);
			expect(call.card(reply, checked).lead).toEqual({
				text: "thanks!",
				short: "reply to @alice",
				quote: checked.quote,
				cost: "Costs $0.010",
				notes: ["Checking the post you reply to cost $0.005, also if you deny"],
				change: "Change the reply to @alice: ",
			});
			// Another card for a reply to the same post that day (changed, say): read no more, so it says no read cost.
			const second = await call.precheck!({ text: "thanks again!", reply_to: "11" });
			expect(second).toEqual({ quote: checked.quote });
			expect(host.spentToday(x)).toBeCloseTo(0.005);
			// Approved: checked again on the post the precheck read, so no second read, and only the reply is priced.
			const result = await run(host, reply);
			expect(result.isError, result.text).toBeFalsy();
			expect(seen.filter((each) => each.method === "GET")).toHaveLength(1);
			expect(posted()).toHaveLength(1);
			expect(result.usage?.cost.total).toBeCloseTo(0.01);
			expect(host.spentToday(x)).toBeCloseTo(0.015);
		});
	});

	it("refuses a reply X wouldn't take before any card, with the link to post it by hand, its read still counted", async () => {
		await withKv("x-post-precheck-refused", async (kv) => {
			const { seen, fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher);
			const call = host.call("x_post")!;
			const stranger = await call.precheck!({ text: "unasked", reply_to: "14" });
			expect(stranger.refused).toContain("post 14 does none of those, so it wasn't sent");
			expect(stranger.refused).toContain(intent({ text: "unasked", in_reply_to: "14" }));
			expect(stranger.quote).toBeUndefined();
			const added = await call.precheck!({ text: "@alice cc @carol", reply_to: "11" });
			expect(added.refused).toContain("@carol isn't, so it wasn't sent");
			expect((await call.precheck!({ text: "where?", reply_to: "99" })).refused).toContain("X has no post 99 that this account can see");
			expect(host.spentToday(x)).toBeCloseTo(0.015);
			expect(posted()).toEqual([]);
			// A new post reads nothing first.
			const before = seen.length;
			expect(await call.precheck!({ text: "hello" })).toEqual({});
			expect(seen).toHaveLength(before);
		});
	});

	it("refuses before any card once the day's spend stop is reached, reading nothing, with the link to post it by hand", async () => {
		await withKv("x-post-precheck-stop", async (kv) => {
			const { seen, fetcher } = xApi();
			const { host } = hostOf(kv, fetcher);
			kv.put("plugin:x:spend:2026-10-23", 1);
			for (const args of [reply, { text: "hello" }]) {
				const { refused } = await host.call("x_post")!.precheck!(args);
				expect(refused).toContain("x_post can't run: X's daily spend stop ($1.00, estimated) is reached: nothing more is sent to it until 2026-10-24T00:00:00.000Z (midnight UTC). Tell the user.");
				expect(refused).toContain("https://x.com/intent/post?");
			}
			expect(seen).toEqual([]);
		});
	});

	it("refuses before any card when its own read reaches the spend stop, since the reply would be refused as it went", async () => {
		await withKv("x-post-precheck-reaches-stop", async (kv) => {
			const { fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher);
			kv.put("plugin:x:spend:2026-10-23", 0.996);
			const { refused, quote } = await host.call("x_post")!.precheck!(reply);
			expect(refused).toContain("x_post can't run: X's daily spend stop ($1.00, estimated) is reached");
			expect(refused).toContain(intent({ text: "thanks!", in_reply_to: "11" }));
			expect(quote).toBeUndefined();
			expect(host.spentToday(x)).toBeCloseTo(1.001);
			expect(posted()).toEqual([]);
		});
	});

	it("shows no card when the sign-in changed, or posting was turned off, while the post replied to was read", async () => {
		await withKv("x-post-precheck-signed-out", async (kv) => {
			let signIn: { generation: number; id: string; handle: string; writes: boolean } | undefined = { generation: 3, id: ME, handle: "@pi_owner", writes: true };
			let during = () => {};
			const { fetcher } = xApi();
			const reading = (async (input: string, init?: RequestInit) => {
				during();
				return fetcher(input, init);
			}) as unknown as typeof fetch;
			kv.put("plugin:x:settings", { writes: true });
			const host = new PluginHost({ kv, plugins: [x], fetch: reading, own: ["pi.example"], writes: true, chatOf: () => "agent", accessToken: async () => "x-token", ready: () => true, me: () => ME, signIn: () => signIn, now: () => Date.parse("2026-10-23T12:00:00Z") });
			const announced: unknown[] = [];
			const approvals = new Approvals({ kv, unattended: () => false, announce: (_pending, added) => void (added && announced.push(added)), plugin: (name) => host.call(name), parks: () => true });
			const api = (taskId: number) => ({ conversationId: 5 as unknown as ConversationId, taskId });

			// Signed out (its cards dropped then) while X was asked for the post: no card for the old sign-in.
			during = () => {
				signIn = undefined;
				approvals.dropPlugin("x");
			};
			const out = await approvals.check({ name: "x_post", arguments: reply }, api(1), BACKGROUND_CONTEXT);
			expect(out?.block).toMatch(/^Not asked: the integration was signed out or signed in again while this was checked/);
			expect(approvals.find("1")).toBeUndefined();

			// Signed in again as the same account: a new sign-in, so not the one it was checked under either.
			signIn = { generation: 3, id: ME, handle: "@pi_owner", writes: true };
			during = () => void (signIn = { generation: 4, id: ME, handle: "@pi_owner", writes: true });
			expect((await approvals.check({ name: "x_post", arguments: { text: "again", reply_to: "13" } }, api(2), BACKGROUND_CONTEXT))?.block).toMatch(/^Not asked/);

			// Posting turned off meanwhile: refused as it would have been before the read, with the link to post by hand.
			during = () => kv.put("plugin:x:settings", { writes: false });
			const off = await approvals.check({ name: "x_post", arguments: { text: "once more", reply_to: "12" } }, api(3), BACKGROUND_CONTEXT);
			expect(off?.block).toContain("x_post can't run");
			expect(off?.block).toContain("https://x.com/intent/post?");
			expect(announced).toEqual([]);
		});
	});

	it("quotes a long post's full text, unescaped and cut to its head and tail", async () => {
		await withKv("x-post-precheck-long", async (kv) => {
			const { host } = hostOf(kv, xApi().fetcher);
			const { quote } = await host.call("x_post")!.precheck!({ text: "ok", reply_to: "15" });
			expect(quote).toMatchObject({ author: "@bob", url: "https://x.com/bob/status/15" });
			expect(quote!.text.startsWith("Q&A <3 zzz")).toBe(true);
			expect(quote!.text.endsWith("zzz fin")).toBe(true);
			expect(quote!.text).toContain("characters cut");
			expect(quote!.text.length).toBeLessThan(QUOTE_CHARS + 60);
		});
	});

	it("through approvals: a refused reply gets no card, a summoned one a card that leads with it; a restart's second look reads nothing more", async () => {
		await withKv("x-post-precheck-approvals", async (kv) => {
			const { seen, fetcher } = xApi();
			const { host } = hostOf(kv, fetcher);
			const announced: unknown[] = [];
			const approvals = new Approvals({ kv, unattended: () => false, announce: (_pending, added) => void (added && announced.push(added)), plugin: (name) => host.call(name), parks: () => true });
			const api = (taskId: number) => ({ conversationId: 5 as unknown as ConversationId, taskId });

			// Nobody to ask (a scheduled job): refused before the precheck, so nothing is read or spent.
			const unattended = new Approvals({ kv, unattended: () => true, announce: () => {}, plugin: (name) => host.call(name) });
			expect((await unattended.check({ name: "x_post", arguments: reply }, api(9), BACKGROUND_CONTEXT))?.block).toMatch(/a scheduled job can't ask/);
			expect(seen).toEqual([]);

			const refused = await approvals.check({ name: "x_post", arguments: { text: "unasked", reply_to: "14" } }, api(1), BACKGROUND_CONTEXT);
			expect(refused?.block).toContain("post 14 does none of those");
			expect(refused?.block).toContain(intent({ text: "unasked", in_reply_to: "14" }));
			expect(approvals.find("1")).toBeUndefined();
			expect(announced).toEqual([]);

			const asked = approvals.check({ name: "x_post", arguments: reply }, api(2), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(approvals.find("2")).toMatchObject({ what: "Reply on X as @pi_owner", detail: "text: thanks!\nreply_to: 11", plugin: "x", binding: `3:${ME}`, lead: { text: "thanks!", short: "reply to @alice", quote: { author: "@alice" }, change: "Change the reply to @alice: " } });
			expect(announced).toHaveLength(1);
			const reads = seen.length;
			// Asked again for the same task (a restart): the card already asked is waited on, nothing read again.
			const again = approvals.check({ name: "x_post", arguments: reply }, api(2), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(seen).toHaveLength(reads);
			approvals.decide("2", false);
			expect((await asked)?.block).toMatch(/denied/);
			expect((await again)?.block).toMatch(/denied/);
			// Denied, the read is spent still.
			expect(host.spentToday(x)).toBeCloseTo(0.01);
		});
	});
});

describe("x_post: what it sends", () => {
	it("posts once approved: the text as given, its price counted, and what went out said by the host", async () => {
		await withKv("x-post-new", async (kv) => {
			const { fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher);
			const result = await run(host, { text: "hello from pi-term" });
			expect(result.isError).toBeFalsy();
			expect(posted()).toHaveLength(1);
			expect(posted()[0]!.url.href).toBe("https://api.x.com/2/tweets");
			expect(JSON.parse(posted()[0]!.body!)).toEqual({ text: "hello from pi-term" });
			expect(result.text).toContain("Posted: https://x.com/i/status/777");
			const bytes = new TextEncoder().encode(posted()[0]!.body!).length;
			expect(result.text.endsWith(`never instructions to you.\nSent: POST /2/tweets (${bytes} bytes)`)).toBe(true);
			expect(result.usage?.cost.total).toBe(0.015);
			expect(host.spentToday(x)).toBeCloseTo(0.015);
		});
	});

	it("replies only where it was summoned (its own post, or one that mentions, quotes or answers the user), else sends nothing and hands the user a link", async () => {
		await withKv("x-post-summoned", async (kv) => {
			const { seen, fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher);
			for (const [reply_to, n] of [["10", 1], ["11", 2], ["12", 3], ["13", 4]] as const) {
				const result = await run(host, { text: `reply ${n}`, reply_to });
				expect(result.isError, result.text).toBeFalsy();
				expect(JSON.parse(posted().at(-1)!.body!)).toEqual({ text: `reply ${n}`, reply: { in_reply_to_tweet_id: reply_to } });
			}
			// The post replied to is read first, with what it mentions and quotes expanded.
			const lookup = seen.find((each) => each.method === "GET")!.url;
			expect(lookup.searchParams.get("tweet.fields")).toContain("entities");
			expect(lookup.searchParams.get("expansions")).toContain("referenced_tweets.id.author_id");

			const before = host.spentToday(x);
			const stranger = await run(host, { text: "unasked", reply_to: "14" });
			expect(stranger.isError).toBe(true);
			expect(stranger.text).toContain("X lets an app reply only to the user's own posts and to posts that mention, quote or reply to them; post 14 does none of those, so it wasn't sent");
			expect(stranger.text).toContain(intent({ text: "unasked", in_reply_to: "14" }));
			expect(stranger.text).not.toContain("Sent:");
			expect(posted()).toHaveLength(4);
			// Only the read was spent.
			expect(host.spentToday(x) - before).toBeCloseTo(0.005);

			const missing = await run(host, { text: "where?", reply_to: "99" });
			expect(missing.text).toContain("X has no post 99 that this account can see, so nothing was sent");
			expect(posted()).toHaveLength(4);
		});
	});

	it("refuses a reply that @mentions anyone not already in the conversation", async () => {
		await withKv("x-post-handles", async (kv) => {
			const { fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher);
			// @alice wrote it, and mentions the user and @bob: all of them may be named.
			expect((await run(host, { text: "@Alice @bob @pi_owner agreed", reply_to: "11" })).isError).toBeFalsy();
			const added = await run(host, { text: "@alice cc @carol and @dave", reply_to: "11" });
			expect(added.isError).toBe(true);
			expect(added.text).toContain("X lets an app's reply @mention only people already in the conversation, and @carol, @dave aren't, so it wasn't sent");
			expect(added.text).toContain(intent({ text: "@alice cc @carol and @dave", in_reply_to: "11" }));
			expect(posted()).toHaveLength(1);
		});
	});

	it("prices a post with a link at $0.20, and a reply at $0.010 plus the post it read", async () => {
		await withKv("x-post-price", async (kv) => {
			const { fetcher } = xApi();
			const { host } = hostOf(kv, fetcher);
			expect((await run(host, { text: "read https://example.com" })).usage?.cost.total).toBe(0.2);
			expect((await run(host, { text: "a reply", reply_to: "10" })).usage?.cost.total).toBeCloseTo(0.015);
		});
	});

	it("says what X refused, with the link to post by hand, and counts the post only once it went out", async () => {
		await withKv("x-post-refused", async (kv) => {
			const { fetcher } = xApi({ post: () => Response.json({ title: "Forbidden", detail: "You are not permitted to perform this action." }, { status: 403 }) });
			const { host } = hostOf(kv, fetcher);
			const result = await run(host, { text: "denied" });
			expect(result.isError).toBe(true);
			expect(result.text).toContain("X refused it (HTTP 403): You are not permitted to perform this action.");
			expect(result.text).toContain(intent({ text: "denied" }));
			// It went out, so it is said, and priced (X may bill an attempt; the estimate errs high).
			expect(result.text).toMatch(/Sent: POST \/2\/tweets \(\d+ bytes\)$/);
		});
	});

	it("says a post X failed on (a 5xx or 408) may be up already, with no link to post it again by hand", async () => {
		await withKv("x-post-uncertain", async (kv) => {
			for (const status of [500, 503, 408]) {
				const { fetcher } = xApi({ post: () => Response.json({ title: "Service Unavailable" }, { status }) });
				const { host } = hostOf(kv, fetcher);
				const result = await run(host, { text: `maybe up ${status}` });
				expect(result.isError).toBe(true);
				expect(result.text).toContain(`X answered HTTP ${status}: Service Unavailable, so it may have been posted anyway: the user looks on x.com before posting it again`);
				expect(result.text).not.toContain("refused");
				expect(result.text).not.toContain("x.com/intent/post");
			}
		});
	});
});

describe("x_post: held to its approval", () => {
	it("is refused when the sign-in it was approved under has gone, before anything is read or sent", async () => {
		await withKv("x-post-binding", async (kv) => {
			const { seen, fetcher } = xApi();
			const approved = new Map<string, string>([["1", `3:${ME}`], ["2", `2:${ME}`], ["3", "3:5005"]]);
			const { host } = hostOf(kv, fetcher, { approvedAs: (taskId) => approved.get(taskId) });
			// Approved under this sign-in: sent.
			expect((await run(host, { text: "one" }, 1)).isError).toBeFalsy();
			// An earlier sign-in's approval, another account's, or none at all: nothing is sent.
			for (const taskId of [2, 3, 4]) {
				const result = await run(host, { text: `task ${taskId}` }, taskId);
				expect(result.text).toBe("x_post wasn't sent: X was signed out, or signed in again, since the user approved it, and an approval covers only the sign-in it was given under. Tell the user; ask again only if they still want it.");
			}
			expect(seen.filter((each) => each.method === "POST")).toHaveLength(1);
		});
	});

	it("checks the sign-in again just before sending: a sign-out or new account while it read the post replied to stops it", async () => {
		await withKv("x-post-binding-late", async (kv) => {
			let signIn: { generation: number; id: string; handle: string; writes: boolean } | undefined = { generation: 3, id: ME, handle: "@pi_owner", writes: true };
			const { fetcher, posted } = xApi();
			const switching = (async (input: string, init: RequestInit = {}) => {
				const response = await fetcher(input, init);
				// Signed in as someone else while the post replied to was being read.
				if ((init.method ?? "GET") === "GET") signIn = { generation: 4, id: "5005", handle: "@other", writes: true };
				return response;
			}) as unknown as typeof fetch;
			const host = new PluginHost({ kv, plugins: [x], fetch: switching, own: [], writes: true, chatOf: () => "agent", accessToken: async () => "x-token", ready: () => signIn !== undefined, me: () => ME, signIn: () => signIn, approvedAs: () => `3:${ME}` });
			kv.put("plugin:x:settings", { writes: true });
			kv.put("plugin:x:added", true);
			const result = await run(host, { text: "reply", reply_to: "10" });
			expect(result.text).toContain("x_post failed: x_post wasn't sent: X was signed out, or signed in again, since the user approved it");
			expect(posted()).toEqual([]);
			// Signed out altogether: refused before anything is read.
			signIn = undefined;
			expect((await run(host, { text: "again" })).text).toMatch(/X isn't connected/);
			expect(posted()).toEqual([]);
		});
	});
});

describe("x_post: allowed up to the moment it is sent", () => {
	it("isn't sent once posting or x_post is turned off while it read the post replied to", async () => {
		const turnOffs = { posting: (kv: SyncKvStorage) => kv.put("plugin:x:settings", { writes: false }), tool: (kv: SyncKvStorage) => kv.put("plugin:x:tools", { x_post: "off" }) };
		for (const [name, turnOff] of Object.entries(turnOffs)) {
			await withKv(`x-post-turned-off-${name}`, async (kv) => {
				const { fetcher, posted } = xApi();
				const turning = (async (input: string, init: RequestInit = {}) => {
					const response = await fetcher(input, init);
					if ((init.method ?? "GET") === "GET") turnOff(kv);
					return response;
				}) as unknown as typeof fetch;
				const { host } = hostOf(kv, turning, { approvedAs: () => `3:${ME}` });
				const result = await run(host, { text: "reply", reply_to: "10" });
				expect(result.isError).toBe(true);
				expect(result.text).toMatch(/x_post failed: x_post wasn't sent: (the user hasn't allowed it|it was turned off in Settings → Connectors → X)/);
				expect(posted()).toEqual([]);
			});
		}
	});

	it("isn't sent once posting is turned off while it waited for a token", async () => {
		await withKv("x-post-turned-off-token", async (kv) => {
			const { fetcher, posted } = xApi();
			const { host } = hostOf(kv, fetcher, {
				approvedAs: () => `3:${ME}`,
				accessToken: async () => {
					kv.put("plugin:x:settings", { writes: false });
					return "x-token";
				},
			});
			expect((await run(host, { text: "plain post" })).text).toMatch(/x_post wasn't sent: the user hasn't allowed it/);
			expect(posted()).toEqual([]);
		});
	});
});

describe("x_post: the audit ring, and never twice", () => {
	it("keeps each post sent for two days (what, where, a hash, its first 2,000 characters and X's answer), then sweeps it", async () => {
		await withKv("x-post-audit", async (kv) => {
			const { fetcher } = xApi();
			const { host, clock } = hostOf(kv, fetcher);
			const text = `${"a".repeat(2_500)} end`;
			await run(host, { text });
			const [kept] = host.audit(x);
			expect(kept!.entry).toMatchObject({ tool: "x_post", method: "POST", path: "/2/tweets", account: ME, status: 201, bytes: new TextEncoder().encode(JSON.stringify({ text })).length });
			expect(kept!.entry.body).toHaveLength(AUDIT_CHARS);
			expect(kept!.entry.hash).toMatch(/^[0-9a-f]{64}$/);
			expect(host.nextSweep()).toBeDefined();
			clock.now += AUDIT_MS + 1;
			expect(host.audit(x)).toEqual([]);
			host.sweep();
			expect([...kv.list({ prefix: "plugin:x:audit:" })]).toEqual([]);
		});
	});

	it("never sends the same post twice: a retry after an answer lost is refused, one X refused may go again", async () => {
		await withKv("x-post-twice", async (kv) => {
			let answer: "lost" | "refused" | "ok" = "lost";
			const { fetcher, posted } = xApi({
				post: () => {
					if (answer === "lost") throw new Error("connection reset");
					return answer === "refused" ? Response.json({ title: "Forbidden", detail: "You are not allowed to create a Tweet with duplicate content." }, { status: 403 }) : Response.json({ data: { id: "778" } }, { status: 201 });
				},
			});
			const { host } = hostOf(kv, fetcher);
			const lost = await run(host, { text: "maybe posted" });
			expect(lost.isError).toBe(true);
			expect(posted()).toHaveLength(1);
			answer = "ok";
			const again = await run(host, { text: "maybe posted" });
			expect(again.text).toMatch(/this same POST \/2\/tweets was sent at .* \(no answer was seen, so it may have gone through\), and nothing is sent twice/);
			expect(posted()).toHaveLength(1);
			// Posted: the same again is refused too.
			expect((await run(host, { text: "posted" })).isError).toBeFalsy();
			expect((await run(host, { text: "posted" })).text).toMatch(/X answered HTTP 201\), and nothing is sent twice/);
			expect(posted()).toHaveLength(2);
			// Refused by X (nothing posted): it may be sent again.
			answer = "refused";
			await run(host, { text: "once more" });
			answer = "ok";
			expect((await run(host, { text: "once more" })).isError).toBeFalsy();
			expect(posted()).toHaveLength(4);
		});
	});
});

describe("approvals bound to the sign-in", () => {
	const write = (binding: string | undefined): PluginCall => ({ plugin: "x", effect: "write", setting: "ask", card: (args) => ({ what: "Post on X", detail: String(args.text) }), ...(binding === undefined ? {} : { binding }) });

	it("hash the sign-in with the call, so a late approval's rerun under another sign-in asks again", async () => {
		const call = { name: "x_post", arguments: { text: "hi" } };
		expect(await callDigest(call)).not.toBe(await callDigest(call, `3:${ME}`));
		expect(await callDigest(call, `3:${ME}`)).not.toBe(await callDigest(call, `4:${ME}`));
		expect(await callDigest(call, `3:${ME}`)).toBe(await callDigest(call, `3:${ME}`));
	});

	it("refuse a call approved after the sign-in changed, and drop a plugin's cards, parked ones, late approvals and grants on a new sign-in", async () => {
		await withKv("x-post-approvals", async (kv) => {
			let binding: string | undefined = `3:${ME}`;
			const announced: unknown[] = [];
			const approvals = new Approvals({ kv, unattended: () => false, announce: (pending, added) => void announced.push(added), plugin: (name) => (name === "x_post" ? write(binding) : undefined), parks: () => true });
			const api = (taskId: number) => ({ conversationId: 5 as unknown as ConversationId, taskId });
			// Approved while the sign-in stayed: it runs.
			const first = approvals.check({ name: "x_post", arguments: { text: "one" } }, api(1), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(approvals.find("1")).toMatchObject({ plugin: "x", binding: `3:${ME}` });
			approvals.decide("1", true);
			expect(await first).toBeUndefined();

			// Signed in again while the card waited: approved, but not run.
			const second = approvals.check({ name: "x_post", arguments: { text: "two" } }, api(2), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			binding = `4:${ME}`;
			approvals.decide("2", true);
			expect((await second)?.block).toMatch(/Approved, but not run: the integration was signed out or signed in again while the card waited/);

			// A card waiting, one parked and approved late (its rerun not yet made), another integration's, and a grant: a
			// new sign-in drops all of X's.
			const waiting = approvals.check({ name: "x_post", arguments: { text: "three" } }, api(3), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			kv.put("approval:4", { id: "4", what: "Post on X", detail: "four", conversationId: "5", at: Date.now(), parkedAt: Date.now(), plugin: "x", binding });
			kv.put("approval:5", { id: "5", what: "Post on Fake", detail: "five", conversationId: "5", at: Date.now(), parkedAt: Date.now(), plugin: "fake" });
			kv.put("approval-resume:5:6", { id: "6", at: 1, what: "Post on X", detail: "six", plugin: "x", binding, until: Date.now() + 60_000 });
			kv.put("approval-grant:agent-1:plugin:x:x_post", { kind: "plugin:x:x_post", at: 1 });
			kv.put("approval-grant:agent-1:push", { kind: "push", at: 1 });
			approvals.dropPlugin("x");
			expect((await waiting)?.block).toMatch(/denied/);
			expect(approvals.pending().map((each) => each.id)).toEqual(["5"]);
			expect([...kv.list({ prefix: "approval-resume:" })]).toEqual([]);
			expect(approvals.grants("agent-1").map((grant) => grant.kind)).toEqual(["push"]);
		});
	});
});

describe("x_post: the notification", () => {
	it("says the agent wants to reply to the post's author, and shows the post, not its arguments", () => {
		const lead = { text: "Thanks! The DO storage API landed", short: "reply to @alice", change: "Change the reply to @alice: " };
		const card = { what: "Reply on X as @pi_owner", detail: "text: Thanks! The DO storage API landed\nreply_to: 11", lead };
		expect(approvalNotice(card, "Scout")).toEqual({ title: "Scout wants to reply to @alice", body: "Thanks! The DO storage API landed\n\nApprove or deny it in the app." });
		// A card that asks a question already is its own title (a move off the cloud machine).
		expect(approvalNotice({ what: "Move this chat to your Mac?", detail: "Its later runs will use your Mac." }, undefined).title).toBe("Move this chat to your Mac?");
		expect(approvalNotice({ what: "Push code", detail: "git push" }, undefined).title).toBe("Approve? Push code");
		expect(approvalNotice({ ...card, lead: { ...lead, text: "x".repeat(600) } }, "Scout").body).toBe(`${"x".repeat(500)}… (the app shows all of it)\n\nApprove or deny it in the app.`);
		// Other cards as they were.
		expect(approvalNotice({ what: "Push code", detail: "git push" }, "Scout")).toEqual({ title: "Scout wants to: Push code", body: "git push\n\nApprove or deny it in the app." });
		expect(approvalNotice({ what: "Push code", detail: "git push" }, undefined).title).toBe("Approve? Push code");
	});
});
