import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { Activity, KEPT_MS, MAX_KEPT } from "../src/activity/activity.ts";
import { activityExtension } from "../src/activity/extension.ts";

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

describe("the activity Today shows", () => {
	it("records each event once, lists it newest first, narrowed when asked, and lets the oldest go", async () => {
		await inside(agent("activity-store"), (_instance, state) => {
			let now = Date.UTC(2026, 10, 20, 12);
			const activity = new Activity(state.storage, () => now);
			expect(activity.record({ id: "github:a", kind: "pr", outcome: "merged", title: "PR #1 merged", text: "#1 was merged.", repo: "me/app", pr: 1 })).toBe(true);
			expect(activity.record({ id: "github:a", kind: "pr", outcome: "merged", title: "again", text: "" })).toBe(false);
			now += 1_000;
			activity.record({ id: "github:b", kind: "ci", outcome: "failed", title: "CI failed", text: "tests failed.", repo: "Me/App", branch: "pi/x" });
			now += 1_000;
			activity.record({ id: "job:j1:1", kind: "job", outcome: "reported", title: "Brief: reported", text: "News.", jobId: "j1" });
			expect(activity.list().map((event) => event.id)).toEqual(["job:j1:1", "github:b", "github:a"]);
			expect(activity.list({ repo: "me/app" }).map((event) => event.id)).toEqual(["github:b", "github:a"]);
			expect(activity.list({ pr: 1 }).map((event) => event.title)).toEqual(["PR #1 merged"]);
			expect(activity.list({ jobId: "j1" })).toHaveLength(1);
			expect(activity.list({ since: now - 500 })).toHaveLength(1);
			// Past KEPT_MS, the old ones go with the next record.
			now += KEPT_MS + 1;
			activity.record({ id: "job:j1:2", kind: "job", outcome: "quiet", title: "Brief: nothing new", text: "", jobId: "j1" });
			expect(activity.list().map((event) => event.id)).toEqual(["job:j1:2"]);
			for (let i = 0; i < MAX_KEPT + 5; i++) activity.record({ id: `job:n:${i}`, kind: "job", outcome: "quiet", title: "n", text: "", at: now + i });
			expect(activity.list({ limit: 10_000 })).toHaveLength(500);
			expect(state.storage.sql.exec("SELECT count(*) AS n FROM pt_activity").one().n).toBe(MAX_KEPT);
		});
	});

	it("puts an open PR with failing checks or changes requested under Needs attention, once, until it is fixed", async () => {
		const stub = agent("activity-attention");
		await inside(stub, (instance) => {
			instance.prs.opened({ repo: "me/app", number: 5, title: "Fix", url: "https://github.com/me/app/pull/5", head: "pi/fix" });
			instance.prs.update({ repo: "me/app", branch: "pi/fix", title: "", text: "", url: "", ci: { key: "me/app|pi/fix|a", failed: true } });
			instance.prs.update({ repo: "me/app", branch: "pi/fix", title: "", text: "", url: "", ci: { key: "me/app|pi/fix|b", failed: true } });
		});
		const attention = async () => ((await (await stub.fetch("https://agent/activity")).json()) as { attention: { id: string; text: string }[] }).attention;
		expect(await attention()).toEqual([expect.objectContaining({ id: "pr:me/app#5", text: "2 checks are failing" })]);
		await inside(stub, (instance) => {
			instance.prs.update({ repo: "me/app", branch: "pi/fix", title: "", text: "", url: "", ci: { key: "me/app|pi/fix|a", failed: false } });
			instance.prs.update({ repo: "me/app", branch: "pi/fix", title: "", text: "", url: "", ci: { key: "me/app|pi/fix|b", failed: false } });
		});
		expect(await attention()).toEqual([]);
	});

	it("leaves out a PR the user cleared until a check fails or changes are requested again", async () => {
		const stub = agent("activity-clear");
		const update = (news: object) => inside(stub, (instance) => instance.prs.update({ repo: "me/app", branch: "pi/fix", title: "", text: "", url: "", ...news }));
		const ids = async () => ((await (await stub.fetch("https://agent/activity")).json()) as { attention: { id: string }[] }).attention.map((item) => item.id);
		const clear = async (id: string) => (await stub.fetch(`https://agent/activity?id=${encodeURIComponent(id)}`, { method: "DELETE" })).status;
		await inside(stub, (instance) => instance.prs.opened({ repo: "me/app", number: 5, title: "Fix", url: "https://github.com/me/app/pull/5", head: "pi/fix" }));
		await update({ ci: { key: "a", failed: true } });
		expect(await clear("pr:me/app#5")).toBe(200);
		expect(await ids()).toEqual([]);
		await update({ ci: { key: "b", failed: false } });
		expect(await ids()).toEqual([]);
		await update({ ci: { key: "a", failed: true } });
		expect(await ids()).toEqual(["pr:me/app#5"]);
		await clear("pr:me/app#5");
		await update({ review: "changes_requested" });
		expect(await ids()).toEqual(["pr:me/app#5"]);
		expect(await clear("pr:me/app#6")).toBe(404);
		expect(await clear("nonsense")).toBe(404);
	});

	it("is Main's activity tool, with times in the user's zone, and the main chat's only", async () => {
		await inside(agent("activity-tool"), async (_instance, state) => {
			const now = Date.UTC(2026, 10, 20, 12);
			const activity = new Activity(state.storage, () => now);
			activity.record({ id: "github:a", kind: "pr", outcome: "merged", title: "PR #245 merged", text: '#245 "PiTerm everywhere" was merged.', url: "https://github.com/me/app/pull/245", repo: "me/app", pr: 245, at: now - 3_600_000 });
			activity.record({ id: "github:b", kind: "ci", outcome: "failed", title: "CI failed", text: "tests failed.", repo: "me/app", branch: "pi/x", at: now - 7_200_000 });
			const extension = activityExtension({ activity: () => activity, timeZone: () => "Asia/Dhaka", now: () => now });
			const tool = (extension as unknown as { tools: { execute(args: unknown, api: unknown): Promise<{ output: { text: string }[]; isError?: boolean }> }[] }).tools[0]!;
			const all = await tool.execute({}, { conversationId: ROOT_CONVERSATION_ID });
			expect(all.output[0]!.text).toContain("Activity in the last 48 hours (Asia/Dhaka)");
			expect(all.output[0]!.text).toContain("17:00 · merged · me/app PR #245: PR #245 merged");
			expect(all.output[0]!.text).toContain("https://github.com/me/app/pull/245");
			const one = await tool.execute({ pr: 245 }, { conversationId: ROOT_CONVERSATION_ID });
			expect(one.output[0]!.text).not.toContain("CI failed");
			expect((await tool.execute({ hours: 1 }, { conversationId: ROOT_CONVERSATION_ID })).output[0]!.text).not.toContain("CI failed");
			expect((await tool.execute({ job: "none" }, { conversationId: ROOT_CONVERSATION_ID })).output[0]!.text).toBe("Nothing recorded in the last 48 hours for that.");
			// Nothing recorded for a PR is not nothing happened: its state is unknown, and the tool says so.
			expect((await tool.execute({ pr: 300 }, { conversationId: ROOT_CONVERSATION_ID })).output[0]!.text).toBe("Nothing recorded in the last 48 hours for that. That leaves the PR's current state unknown: check it on GitHub.");
			expect((await tool.execute({ repo: "me/other" }, { conversationId: ROOT_CONVERSATION_ID })).output[0]!.text).toContain("That leaves its PRs' current state unknown: check them on GitHub.");
			expect((extension as unknown as { tools: { description: string }[] }).tools[0]!.description).toContain("nothing for a PR leaves its state unknown, not unchanged");
			expect((await tool.execute({}, { conversationId: 7 })).isError).toBe(true);
		});
	});
});
