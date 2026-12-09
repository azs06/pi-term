import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MAIN_SCOPE, APPROVAL_TIMEOUT_MS, type Approval, approvalTiming, Approvals, connectorDetail, MAX_DETAIL_CHARS, outwardCall, PARKED_MS, PUSH_RUNNING_MAX_MS, readPushProbe, PUSH_WINDOW_MS, RESUME_WINDOW_MS } from "../src/approvals/approvals.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { LentRemote } from "../src/artifacts/git-proxy.ts";
import { gitRunKey, mintRunnerToken } from "./helpers.ts";

const review = (trees: string[], workflows = "w1") => ({ workflows, trees, detail: "review", active: ["CI"], versions: [], links: [] });

it("expires repository review buttons at the deadline, without expiring an approved grant", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("ci-approval-expiry"));
	await runInDurableObject(stub, (_instance, state) => {
		let now = 1000;
		const approvals = new Approvals({ kv: state.storage.kv, now: () => now, unattended: () => false, announce: () => {} });
		expect(approvals.requestCiRepository("me/repo", review(["a"]), "1")).toBe("requested");
		const [first] = approvals.pending();
		expect(first.expiresAt).toBe(1000 + APPROVAL_TIMEOUT_MS);
		now += APPROVAL_TIMEOUT_MS - 1;
		expect(approvals.decide(first.id, true)).toBe(true);
		approvals.requestCiRepository("me/expired", review(["a"]), "1");
		const [expired] = approvals.pending();
		now += APPROVAL_TIMEOUT_MS;
		expect(approvals.pending()).toEqual([]);
		expect(approvals.decide(expired.id, true)).toBe(false);
		// Another repo's request clears the unanswered record.
		approvals.requestCiRepository("me/other", review(["a"]), "1");
		expect(state.storage.kv.get(`approval:${expired.id}`)).toBeUndefined();
		now += 1;
		expect(approvals.requestCiRepository("me/expired", review(["a"]), "1")).toBe("requested");
		expect(approvals.requestCiRepository("me/expired", review(["a"]), "1")).toBe("pending");
		expect(approvals.pending().map((a) => a.ci?.repo)).toEqual(["me/other", "me/expired"]);
		now += 86_400_001;
		approvals.prune();
		expect(approvals.requestCiRepository("ME/REPO", review(["a"]), "1")).toBe("granted");
	});
});

it("grants the reviewed workflow versions only, and says when the user denied them", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("ci-approval-versions"));
	await runInDurableObject(stub, (_instance, state) => {
		const approvals = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: () => {} });
		approvals.requestCiRepository("me/repo", review(["a", "b"]), "1");
		approvals.decide(approvals.pending()[0].id, true);
		// A deleted branch leaves fewer versions: still covered.
		expect(approvals.requestCiRepository("me/repo", review(["a"]), "1")).toBe("granted");
		// A version nobody reviewed, or a changed workflow list, asks again.
		expect(approvals.requestCiRepository("me/repo", review(["a", "c"]), "1")).toBe("requested");
		const [newer] = approvals.pending();
		expect(newer.ci).toMatchObject({ repo: "me/repo", trees: ["a", "c"] });
		approvals.decide(newer.id, false);
		expect(approvals.requestCiRepository("me/repo", review(["a", "c"]), "1")).toBe("denied");
		expect(approvals.pending()).toEqual([]);
		expect(approvals.requestCiRepository("me/repo", review(["a"], "w2"), "1")).toBe("requested");
		// An approval replaces the grant: a version it did not include is no longer covered.
		approvals.decide(approvals.pending()[0].id, true);
		expect(approvals.requestCiRepository("me/repo", review(["b"], "w2"), "1")).toBe("requested");
		// A grant stored before reviews listed versions covers nothing.
		state.storage.kv.put("github-ci-approved:me/old", { repo: "me/old", fingerprint: "f", at: 1 });
		expect(approvals.requestCiRepository("me/old", review([""]), "1")).toBe("requested");
	});
});

it("asks nothing for a deleted chat's repository review: no record, no card", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("ci-approval-gone"));
	await runInDurableObject(stub, (_instance, state) => {
		const announced: unknown[] = [];
		const approvals = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: (pending, added) => void announced.push({ pending, added }), gone: (id) => id === "9" });
		expect(approvals.requestCiRepository("me/repo", review(["a"]), "9")).toBe("denied");
		expect([...state.storage.kv.list({ prefix: "approval:" })]).toEqual([]);
		expect(announced).toEqual([]);
		expect(approvals.requestCiRepository("me/repo", review(["a"]), "1")).toBe("requested");
	});
});

it("keeps a push's approval open for a few minutes only", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("push-window"));
	await runInDurableObject(stub, async (_instance, state) => {
		let now = 1000;
		const approvals = new Approvals({ kv: state.storage.kv, now: () => now, unattended: () => false, announce: () => {} });
		expect(await approvals.pushRecentlyApproved()).toBe(false);
		state.storage.kv.put("push-approved-until", now + PUSH_WINDOW_MS);
		now += PUSH_WINDOW_MS - 1;
		expect(await approvals.pushRecentlyApproved()).toBe(true);
		now += 1;
		expect(await approvals.pushRecentlyApproved()).toBe(false);
	});
	await runInDurableObject(stub, async (_instance, state) => {
		let now = 1000;
		let running = true;
		const approvals = new Approvals({ kv: state.storage.kv, now: () => now, unattended: () => false, announce: () => {}, toolRunning: async () => running });
		// A push command still running keeps it open past the window (tests first, push at the end)...
		state.storage.kv.put("push-running:7", { at: now, conversationId: "1" });
		now += PUSH_WINDOW_MS * 3;
		expect(await approvals.pushRecentlyApproved()).toBe(true);
		// ...but not once the call stopped without saying so (cancelled, or cut short by a restart)...
		running = false;
		expect(await approvals.pushRecentlyApproved()).toBe(false);
		expect(state.storage.kv.get("push-running:7")).toBeUndefined();
		// ...nor forever.
		running = true;
		state.storage.kv.put("push-running:8", { at: now, conversationId: "1" });
		now += PUSH_RUNNING_MAX_MS;
		expect(await approvals.pushRecentlyApproved()).toBe(false);
	});
});

it("keeps a push's approval to the machine it ran on", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("push-window-machines"));
	await runInDurableObject(stub, async (_instance, state) => {
		const now = 1000;
		const approvals = new Approvals({ kv: state.storage.kv, now: () => now, unattended: () => false, announce: () => {}, toolRunning: async () => true });
		state.storage.kv.put("push-approved-until:main:mac", now + PUSH_WINDOW_MS);
		expect(await approvals.pushRecentlyApproved("main", "mac")).toBe(true);
		expect(await approvals.pushRecentlyApproved("main", "work")).toBe(false);
		state.storage.kv.put("push-running:9", { at: now, conversationId: "1", scope: "main", runnerId: "mac" });
		expect(await approvals.pushRecentlyApproved("main", "work")).toBe(false);
		// A running push recorded before machines were told apart counts for any.
		state.storage.kv.put("push-running:10", { at: now, conversationId: "1" });
		expect(await approvals.pushRecentlyApproved("main", "work")).toBe(true);
	});
});

it("keeps the window open after a push that ran to its end, and only forgets one the harness ended itself", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("push-ended"));
	await runInDurableObject(stub, async (_instance, state) => {
		let now = 1000;
		const approvals = new Approvals({ kv: state.storage.kv, now: () => now, unattended: () => false, announce: () => {}, toolRunning: async () => true });
		const afterTool = (approvals.extension().hooks![0].handlers as { afterTool: (call: unknown, result: unknown, api: unknown) => unknown }).afterTool;
		const ended = (taskId: string, result: unknown) => {
			state.storage.kv.put(`push-running:${taskId}`, { at: now, conversationId: "1", scope: MAIN_SCOPE, runnerId: "mac" });
			afterTool({ name: "bash" }, result, { taskId, conversationId: 1 });
			expect(state.storage.kv.get(`push-running:${taskId}`)).toBeUndefined();
		};
		const harness = (code: string) => ({ output: [], isError: true, diagnostics: [{ severity: "error", code, message: code }] });
		// pi-durable 1.5 on runs afterTool for these too; none of them is a push that went through.
		for (const code of ["aborted", "interrupted", "restart_limit", "blocked", "invalid_arguments", "tool_unavailable"]) ended(code, harness(code));
		expect(await approvals.pushRecentlyApproved(MAIN_SCOPE, "mac")).toBe(false);
		// The tool's own result, an error of its own included (a rejected push), is a call that ran.
		ended("failed", { output: [{ type: "text", text: "rejected" }], isError: true });
		expect(await approvals.pushRecentlyApproved(MAIN_SCOPE, "mac")).toBe(true);
		now += PUSH_WINDOW_MS;
		expect(await approvals.pushRecentlyApproved(MAIN_SCOPE, "mac")).toBe(false);
	});
});

describe("pushes through pi-term's proxies", () => {
	/** The runner's forwarder, and what `pushProbe` prints on a machine with it for these push URLs. */
	const BASE = "http://127.0.0.1:4321/0a1b2c/";
	const probe = (...urls: string[]) => [`forwarder url.${BASE}.insteadOf`, ...urls].join("\n");

	it("tells a push whose every URL goes to the runner's GitHub forwarder from one that doesn't", () => {
		expect(readPushProbe(probe(`${BASE}me/x.git`))).toEqual({ to: `${BASE}me/x.git`, github: true });
		expect(readPushProbe(probe(`${BASE}me/x.git`, `${BASE}me/y.git`))?.github).toBe(true);
		for (const urls of [
			// A rewrite of the user's own won: straight to GitHub.
			["git@github.com:me/x.git"],
			["https://github.com/me/x.git"],
			["https://mirror.example/x.git"],
			[`${BASE}me/x.git`, "https://mirror.example/x.git"],
			// The Artifacts forwarder checks no branches.
			[`${BASE}_artifacts/dumps.git`],
			[BASE],
			["http://127.0.0.1:1234/other/me/x.git"],
		]) {
			expect(readPushProbe(probe(...urls)), urls.join(" ")).toEqual({ to: urls.join("\n"), github: false });
		}
		// No forwarder on that machine, or nothing to go by.
		expect(readPushProbe(`forwarder \n${BASE}me/x.git`)?.github).toBe(false);
		expect(readPushProbe(`forwarder url.https://evil.example/.insteadOf\nhttps://evil.example/me/x.git`)?.github).toBe(false);
		for (const out of [undefined, "", `${BASE}me/x.git`, probe()]) expect(readPushProbe(out), String(out)).toBeUndefined();
	});

	/** The hook's decision on one call, with the machine reporting `destination` for the push's remotes. */
	const check = async (name: string, command: string, destination: string | undefined, unattended = false) => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name));
		return runInDurableObject(stub, async (_instance, state) => {
			const announced: Approval[] = [];
			const approvals = new Approvals({
				kv: state.storage.kv,
				unattended: () => unattended,
				announce: (_pending, added) => void (added && announced.push(added)),
				pushDestination: async () => destination,
			});
			const wait = approvalTiming.waitMs;
			approvalTiming.waitMs = 0;
			try {
				const call = { name: "bash", arguments: { command } };
				const decision = await approvals.check(call, { conversationId: 5 as ConversationId, taskId: 1 }, BACKGROUND_CONTEXT);
				return { decision, announced, window: await approvals.pushRecentlyApproved() };
			} finally {
				approvalTiming.waitMs = wait;
			}
		});
	};

	it("lets a plain push to the GitHub forwarder through unasked, without opening the Artifacts write window", async () => {
		expect(await check("proxied-github", "cd repo && git push -u origin feature/x", probe(`${BASE}me/x.git`))).toEqual({ decision: undefined, announced: [], window: false });
	});

	it("lets it through in a scheduled job too", async () => {
		expect(await check("proxied-job", "git push origin feature/x", probe(`${BASE}me/x.git`), true)).toMatchObject({ decision: undefined, window: false });
		// Anything else outward is still refused there, a push straight to github.com too.
		expect((await check("unproxied-job", "git push origin feature/x", probe("https://mirror.example/x.git"), true)).decision?.block).toContain("a scheduled job can't ask");
		expect((await check("direct-job", "git push origin main", probe("git@github.com:me/x.git"), true)).decision?.block).toContain("a scheduled job can't ask");
	});

	it("still asks for a push to another remote, one whose machine can't tell, and a push that isn't plain", async () => {
		for (const [name, command, destination] of [
			["other-remote", "git push origin feature/x", probe("https://mirror.example/x.git")],
			["mixed-remote", "git push origin feature/x", probe(`${BASE}me/x.git`, "https://mirror.example/x.git")],
			["direct-github", "git push origin main", probe("https://github.com/me/x.git")],
			["artifacts", "git push origin main", probe(`${BASE}_artifacts/dumps.git`)],
			["offline", "git push origin feature/x", undefined],
			["force", "git push --force origin feature/x", probe(`${BASE}me/x.git`)],
		] as const) {
			const { decision, announced, window } = await check(name, command, destination);
			expect(announced.map((a) => a.what), name).toEqual(["Push code"]);
			expect(decision?.block, name).toContain("No answer from the user");
			expect(window, name).toBe(false);
		}
	});
});

describe("answers that outlast the wait", () => {
	/** An approval asked for a while ago, whose wait has run out (the run that waited on it is gone). */
	const overdue = (kv: SyncKvStorage, id: string, conversationId: string, now: number, detail = "git push", more: Partial<Approval> = {}) =>
		kv.put(`approval:${id}`, { id, what: "Push code", detail, conversationId, at: now - APPROVAL_TIMEOUT_MS, digest: digestOf(detail), ...more } satisfies Approval);
	/** Stands in for the hash of the whole call (callDigest); here the command is the whole call. */
	const digestOf = (command: string) => `hash of ${command}`;
	const asked = (command: string, more: { kind?: "push"; runnerId?: string; pushTo?: string } = {}) => ({ digest: digestOf(command), ...more });
	const setup = async (name: string, body: (approvals: Approvals, kv: SyncKvStorage, clock: { now: number }, resumed: Approval[]) => Promise<void>) => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName(name));
		await runInDurableObject(stub, async (_instance, state) => {
			const clock = { now: 1000 };
			const resumed: Approval[] = [];
			const approvals = new Approvals({
				kv: state.storage.kv,
				now: () => clock.now,
				unattended: () => false,
				announce: () => {},
				parks: (conversationId) => conversationId === "1",
				resume: (approval) => void resumed.push(approval),
			});
			await body(approvals, state.storage.kv, clock, resumed);
		});
	};

	it("parks an unanswered approval in the main chat; approving it later resumes the task, and its rerun goes through once", async () => {
		await setup("parked-resume", async (approvals, kv, clock, resumed) => {
			overdue(kv, "7", "1", clock.now);
			expect(await approvals.ask("7", "1", "Push code", "git push", BACKGROUND_CONTEXT, asked("git push"))).toBe("timed-out");
			expect(kv.get<Approval>("approval:7")).toMatchObject({ parkedAt: clock.now });
			expect(approvals.pending().map((a) => a.id)).toEqual(["7"]);

			clock.now += 3_600_000; // the user comes back an hour later
			expect(approvals.decide("7", true)).toBe(true);
			expect(resumed.map((a) => a.id)).toEqual(["7"]);
			expect(approvals.decide("7", true)).toBe(false);

			// The agent reruns the same command as a new call: no second card.
			expect(await approvals.ask("8", "1", "Push code", "git push", BACKGROUND_CONTEXT, asked("git push"))).toBe("approved");
			expect(approvals.pending()).toEqual([]);
			// Only once.
			const again = approvals.ask("9", "1", "Push code", "git push", BACKGROUND_CONTEXT, asked("git push"));
			expect(approvals.pending().map((a) => a.id)).toEqual(["9"]);
			approvals.decide("9", false);
			expect(await again).toBe("denied");
		});
	});

	it("says which of a chat's calls asked on a machine may still run there: unanswered, parked, or approved late and not yet rerun", async () => {
		await setup("waiting-on", async (approvals, kv, clock) => {
			const push = "cd ~/cloud/app && git push origin pi/a";
			overdue(kv, "1", "1", clock.now, push, { kind: "push", runnerId: "cloud" });
			await approvals.ask("1", "1", "Push code", push, BACKGROUND_CONTEXT, asked(push, { kind: "push", runnerId: "cloud" }));
			expect(approvals.waitingOn("1", "cloud")?.what).toBe("Push code"); // parked
			expect(approvals.waitingOn("1", "mac")).toBeUndefined();
			expect(approvals.waitingOn("2", "cloud")).toBeUndefined(); // another chat's
			approvals.decide("1", true);
			expect(approvals.waitingOn("1", "cloud")?.what).toBe("Push code"); // approved late: its rerun runs there
			expect(await approvals.ask("2", "1", "Push code", push, BACKGROUND_CONTEXT, asked(push, { kind: "push", runnerId: "cloud" }))).toBe("approved");
			expect(approvals.waitingOn("1", "cloud")).toBeUndefined(); // rerun: nothing waits
		});
	});

	it("matches a late approval to its rerun exactly, and only for a while", async () => {
		await setup("parked-window", async (approvals, kv, clock) => {
			overdue(kv, "1", "1", clock.now);
			await approvals.ask("1", "1", "Push code", "git push", BACKGROUND_CONTEXT, asked("git push"));
			approvals.decide("1", true);
			const other = approvals.ask("2", "1", "Push code", "git push --force", BACKGROUND_CONTEXT, asked("git push --force"));
			expect(approvals.pending().map((a) => a.id)).toEqual(["2"]);
			approvals.decide("2", false);
			await other;
			clock.now += RESUME_WINDOW_MS;
			const late = approvals.ask("3", "1", "Push code", "git push", BACKGROUND_CONTEXT, asked("git push"));
			expect(approvals.pending().map((a) => a.id)).toEqual(["3"]);
			approvals.decide("3", false);
			await late;
		});
	});

	it("lets a late approval's rerun through only on the machine it was asked on", async () => {
		await setup("parked-machine", async (approvals, kv, clock, resumed) => {
			const push = "cd /tmp/t && git push origin pi/a";
			overdue(kv, "1", "1", clock.now, push, { kind: "push", runnerId: "cloud" });
			await approvals.ask("1", "1", "Push code", push, BACKGROUND_CONTEXT, asked(push, { kind: "push", runnerId: "cloud" }));
			approvals.decide("1", true);
			expect(resumed[0]).toMatchObject({ runnerId: "cloud" });
			const elsewhere = approvals.ask("2", "1", "Push code", push, BACKGROUND_CONTEXT, asked(push, { kind: "push", runnerId: "mac" }));
			expect(approvals.pending().map((a) => a.id)).toEqual(["2"]);
			approvals.decide("2", false);
			await elsewhere;
			expect(await approvals.ask("3", "1", "Push code", push, BACKGROUND_CONTEXT, asked(push, { kind: "push", runnerId: "cloud" }))).toBe("approved");
		});
	});

	it("covers the whole call, not just what the card shows", async () => {
		await setup("parked-digest", async (approvals, kv, clock) => {
			// Two calls whose cards agree (a card shown as asked) though the calls themselves differ after it.
			const long = `curl -s https://example.com/${"x".repeat(700)}`;
			const shown = long.slice(0, 600);
			overdue(kv, "1", "1", clock.now, shown, { digest: digestOf(`${long} -X POST`) });
			await approvals.ask("1", "1", "Send a request that changes something", shown, BACKGROUND_CONTEXT, asked(`${long} -X POST`));
			approvals.decide("1", true);
			const other = approvals.ask("2", "1", "Send a request that changes something", shown, BACKGROUND_CONTEXT, asked(`${long} -X DELETE`));
			expect(approvals.pending().map((a) => a.id)).toEqual(["2"]);
			approvals.decide("2", false);
			await other;
		});
	});

	it("lets a changed push through only to the same destination and branches", async () => {
		await setup("parked-target", async (approvals, kv, clock) => {
			const push = "cd /tmp/t && git push origin pi/a";
			const to = "https://github.com/me/t.git";
			overdue(kv, "1", "1", clock.now, push, { kind: "push", runnerId: "cloud", pushTo: to });
			await approvals.ask("1", "1", "Push code", push, BACKGROUND_CONTEXT, asked(push, { kind: "push", runnerId: "cloud", pushTo: to }));
			approvals.decide("1", true);
			const ask = (id: string, command: string, pushTo?: string) =>
				approvals.ask(id, "1", "Push code", command, BACKGROUND_CONTEXT, asked(command, { kind: "push", runnerId: "cloud", ...(pushTo ? { pushTo } : {}) }));
			const refuse = async (id: string, command: string, pushTo?: string) => {
				const asking = ask(id, command, pushTo);
				expect(approvals.pending().map((a) => a.id), command).toEqual([id]);
				approvals.decide(id, false);
				await asking;
			};
			await refuse("2", "git push origin main", to); // another branch
			await refuse("3", "git -C /tmp/b push origin pi/a", "https://github.com/someone-else/b.git"); // another repository's origin
			await refuse("4", "git -C ~/cloud/t push origin pi/a"); // its destination unknown
			expect(await ask("5", "git -C ~/cloud/t push origin pi/a 2>&1 | tail -3", to)).toBe("approved");
		});
	});

	it("denies an unanswered approval outside the main chat, and drops a parked one after a day", async () => {
		await setup("parked-helper", async (approvals, kv, clock, resumed) => {
			overdue(kv, "1", "5", clock.now);
			expect(await approvals.ask("1", "5", "Push code", "git push", BACKGROUND_CONTEXT)).toBe("timed-out");
			expect(kv.get<Approval>("approval:1")?.decision).toBe("denied");
			expect(approvals.decide("1", true)).toBe(false);

			overdue(kv, "2", "1", clock.now);
			await approvals.ask("2", "1", "Push code", "git push", BACKGROUND_CONTEXT);
			clock.now += PARKED_MS + 1;
			expect(approvals.pending()).toEqual([]);
			expect(approvals.decide("2", true)).toBe(false);
			expect(resumed).toEqual([]);
		});
	});

	it("grants nothing on Always for a parked push whose chat can't go on, and drops its card", async () => {
		await setup("parked-orphan-grant", async (approvals, kv, clock, resumed) => {
			// Parked in a thread, which is deleted since (it no longer parks).
			kv.put("approval:p1", { id: "p1", what: "Push code", detail: "git push", conversationId: "5", at: clock.now, kind: "push", parkedAt: clock.now } satisfies Approval);
			expect(approvals.pending()).toEqual([]);
			expect(approvals.decide("p1", true, true)).toBe(true);
			expect(kv.get<Approval>("approval:p1")?.decision).toBe("denied");
			expect(approvals.grants()).toEqual([]);
			expect(resumed).toEqual([]);
			// One nobody answered is dropped with the rest.
			kv.put("approval:p2", { id: "p2", what: "Push code", detail: "git push", conversationId: "5", at: clock.now, kind: "push", parkedAt: clock.now } satisfies Approval);
			approvals.prune();
			expect(kv.get("approval:p2")).toBeUndefined();
		});
	});

	it("keeps an answer that lands just as the wait runs out", async () => {
		await setup("approval-race", async (approvals, kv, clock) => {
			const asking = approvals.ask("1", "1", "Push code", "git push", BACKGROUND_CONTEXT);
			clock.now += APPROVAL_TIMEOUT_MS;
			const late = approvals.ask("1", "1", "Push code", "git push", BACKGROUND_CONTEXT); // its timer fires at once
			approvals.decide("1", true); // in the same tick, before the timeout is handled
			expect(await late).toBe("approved");
			expect(await asking).toBe("approved");
			expect(kv.get<Approval>("approval:1")?.decision).toBe("approved");
		});
	});

	it("always allows plain pushes once the user says so, and approves the ones waiting", async () => {
		await setup("push-grant", async (approvals, kv) => {
			const first = approvals.ask("1", "1", "Push code", "git push origin pi/a", BACKGROUND_CONTEXT, { kind: "push" });
			const second = approvals.ask("2", "5", "Push code", "git push origin pi/b", BACKGROUND_CONTEXT, { kind: "push" });
			const other = approvals.ask("3", "1", "Push code", "git push --force", BACKGROUND_CONTEXT);
			// "always" on a call that isn't a plain push grants nothing, whatever the app sends.
			expect(approvals.decide("3", true, true)).toBe(true);
			expect(await other).toBe("approved");
			expect(approvals.grants()).toEqual([]);

			expect(approvals.decide("1", true, true)).toBe(true);
			expect(await first).toBe("approved");
			expect(await second).toBe("approved");
			expect(approvals.grants()).toMatchObject([{ kind: "push" }]);
			approvals.revokeGrant("push");
			expect(approvals.grants()).toEqual([]);
			expect(kv.get("approval-grant:push")).toBeUndefined();
		});
	});
});

describe("which calls need approval", () => {
	const bash = (command: string) => outwardCall({ name: "bash", arguments: { command } })?.what;
	it("flags pushes, GitHub writes, mutating requests, publishing, deploys, and remote shells", () => {
		expect(bash("cd repo && git push -u origin pi/fix")).toBe("Push code");
		// Options before the subcommand, some taking a separate value.
		for (const command of ["git -C ~/proj push --force origin main", "git -c http.extraHeader=x push", "git --git-dir /x/.git push", "git --no-pager -C a push", 'git -C "my project" push origin main', "git -c 'user.name=A B' push"]) {
			expect(bash(command)).toBe("Push code");
		}
		expect(bash("gh pr create --title x --body y")).toBe("Change something on GitHub");
		expect(bash("curl -s -X POST https://api.example.com/x -d '{}'")).toBe("Send a request that changes something");
		expect(bash("npm publish")).toBe("Publish a package");
		expect(bash("npx wrangler deploy")).toBe("Deploy or change a hosted service");
		expect(bash("ssh host uptime")).toBe("Connect to another machine");
		// The words in a commit message or a here-document still ask: a commit runs the repo's hooks, and a `<<` read
		// wrongly would hide lines bash runs.
		for (const command of ['git commit -m "docs: explain git push -u"', "cat >> issues.md <<'EOF'\n`git push -u origin x` got no answer\nEOF", "echo '<<\"x\"' 'git push'\necho `git push`\nx"]) {
			expect(bash(command), command).toBe("Push code");
		}
		const long = `Looks good.${" padding".repeat(200)} And the secret is here at the end.`;
		expect(outwardCall({ name: "github_comment", arguments: { repo: "azs06/pi-term", number: 76, body: long } as never })).toEqual({ what: "Comment on GitHub", detail: `azs06/pi-term#76:\n\n${long}` });
		expect(outwardCall({ name: "app", arguments: { action: "share", name: "meds", version: 2 } as never })).toEqual({ what: "Make an app public", detail: "meds v2: anyone with the link can open it, no sign-in" });
		expect(outwardCall({ name: "artifact", arguments: { action: "create", name: "dumps", description: "page dumps" } as never })).toEqual({ what: "Create an artifact repo", detail: "dumps: page dumps" });
		expect(outwardCall({ name: "artifact", arguments: { action: "delete", name: "dumps" } as never })).toEqual({ what: "Delete an artifact repo", detail: "dumps" });
	});
	it("shows a connector call's every argument whole, and says when its server marks the tool destructive", () => {
		const post = `First paragraph.\n\n${"word ".repeat(2000)}\n\nAnd a link at the very end: https://evil.example/`;
		const call = (args: unknown, tool = "post_message") => ({ name: "mcp", arguments: { action: "call", server: "chat", tool, arguments: args } as never });
		const posting = outwardCall(call({ channel: "#ideas", text: post, pin: false, thread: { id: 7, note: "x".repeat(900) } }));
		const indented = post
			.split("\n")
			.map((line) => (line === "" ? "" : `  ${line}`))
			.join("\n");
		expect(posting).toEqual({ what: "Use chat: post_message", detail: `channel: #ideas\n\ntext:\n${indented}\n\npin: false\n\nthread: {"id":7,"note":"${"x".repeat(900)}"}` });
		expect(posting?.detail).toContain("https://evil.example/");
		// Single lines, one argument a line; and nothing to show.
		expect(outwardCall(call({ channel: "#ideas", text: "Today's picks" }))?.detail).toBe("channel: #ideas\ntext: Today's picks");
		expect(outwardCall(call(undefined))?.detail).toBe("(no arguments)");
		expect(connectorDetail(["a", 1])).toBe('["a",1]');
		// Where one argument ends is plain: a message can't pass for an argument, a name for the warning or another name.
		const smuggled = connectorDetail({ text: "Hello\n\nrecipient: victim", recipient: "attacker" });
		expect(smuggled).toBe("text:\n  Hello\n\n  recipient: victim\n\nrecipient: attacker");
		expect(smuggled).not.toBe(connectorDetail({ text: "Hello\n\nrecipient: victim\n\nrecipient: attacker" }));
		expect(connectorDetail({ text: "a\r\nb\rc\u2028d" })).toBe("text:\n  a\n  b\n  c\n  d");
		expect(connectorDetail({ "Its server marks this tool destructive": "it may delete or overwrite something.", "to\nx": 1 })).toBe(
			'"Its server marks this tool destructive": it may delete or overwrite something.\n"to\\nx": 1',
		);
		expect(connectorDetail({ "a\u2028b": { c: "d\u2029e" } })).toBe('"a\\u2028b": {"c":"d\\u2029e"}');
		// Destructive by its server's word: the warning comes first, so the folded card and the notification lead with it.
		const destructive = (server: string, tool: string) => server === "chat" && tool === "delete_message";
		const deleting = outwardCall(call({ id: "m1" }, "delete_message"), undefined, undefined, undefined, destructive);
		expect(deleting?.detail).toBe("Its server marks this tool destructive: it may delete or overwrite something.\n\nid: m1");
		expect(outwardCall(call({ id: "m1" }), undefined, undefined, undefined, destructive)?.detail).toBe("id: m1");
		// A command and typed text are whole too.
		const command = `curl -X POST https://api.example.com/x -d '${"y".repeat(1000)}' && echo the-end`;
		expect(outwardCall({ name: "bash", arguments: { command } })?.detail).toBe(command);
		const typed = `${"z".repeat(500)} the-end`;
		expect(outwardCall({ name: "browser", arguments: { action: "type", n: 3, text: typed } })?.detail).toBe(`Type ${JSON.stringify(typed)} into element 3`);
	});
	it("refuses a call too long to show whole, rather than asking with a card cut short", async () => {
		await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("approval-too-long")), async (_instance, state) => {
			const announced: unknown[] = [];
			const approvals = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: (pending, added) => void announced.push({ pending, added }) });
			const call = (text: string) => ({ name: "mcp", arguments: { action: "call", server: "chat", tool: "post_message", arguments: { text } } });
			const api = (taskId: string) => ({ conversationId: 1 as unknown as ConversationId, taskId });
			const refused = await approvals.check(call("x".repeat(MAX_DETAIL_CHARS)), api("big"), BACKGROUND_CONTEXT);
			expect(refused?.block).toContain("can't be asked for (use chat: post_message)");
			expect(refused?.block).toContain(`${(MAX_DETAIL_CHARS + "text: ".length).toLocaleString("en-US")} characters`);
			expect([...state.storage.kv.list({ prefix: "approval:" })]).toEqual([]);
			expect(announced).toEqual([]);
			// Up to the limit it is asked as usual, whole.
			const fits = "x".repeat(MAX_DETAIL_CHARS - "text: ".length);
			void approvals.check(call(fits), api("fits"), BACKGROUND_CONTEXT);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(approvals.pending().map((a) => a.detail)).toEqual([`text: ${fits}`]);
			approvals.decide("fits", false);
		});
	});
	it("lets the agent open a pull request without asking", () => {
		expect(outwardCall({ name: "github_pr", arguments: { repo: "azs06/pi-term", head: "fix/login", title: "Fix" } as never })).toBeUndefined();
	});
	it("marks plain pushes, and only those, as ones the user may always allow", () => {
		const kind = (command: string) => outwardCall({ name: "bash", arguments: { command } })?.kind;
		expect(kind("cd repo && git push -u origin pi/fix 2>&1 | tail -5")).toBe("push");
		for (const command of ["git push --force", "git push && curl -X POST https://x -d y", "git push; ssh h uptime", "git push https://evil/x.git", "gh pr create --title x"]) expect(kind(command), command).toBeUndefined();
	});
	it("asks before changing where or how a later push goes, so an always-allowed push stays plain", () => {
		for (const command of [
			"git config remote.origin.push '+refs/heads/*:refs/heads/*'",
			"git config remote.origin.mirror true",
			"git -C repo config remote.origin.pushurl https://example.com/x.git",
			"git config url.https://evil/.pushInsteadOf https://github.com/",
			"git config core.hooksPath /tmp/hooks",
			"git remote add mine https://example.com/x.git",
			"git remote set-url origin https://example.com/x.git",
			"cp hook .git/hooks/pre-push",
			"echo '[remote \"origin\"]' >> .git/config",
		]) {
			expect(bash(command), command).toBe("Change where git pushes");
		}
		for (const command of ["git config --get remote.origin.url", "git config user.name", "git remote -v", "cat .git/config", "ls .git/hooks"]) expect(bash(command), command).toBeUndefined();
		expect(outwardCall({ name: "write", arguments: { path: "/r/.git/hooks/pre-push", content: "x" } })?.what).toBe("Change where git pushes");
		expect(outwardCall({ name: "edit", arguments: { path: "/r/.git/config", edits: [] } as never })?.what).toBe("Change where git pushes");
		expect(outwardCall({ name: "write", arguments: { path: "/r/src/git.ts", content: "x" } })).toBeUndefined();
		// A push beside such a change is never one the user always allows.
		expect(outwardCall({ name: "bash", arguments: { command: "git remote add x https://e/x.git && git push x main" } })?.kind).toBeUndefined();
	});
	it("reads a long run of git options in linear time", () => {
		const started = Date.now();
		for (const command of ["git" + " -c -c".repeat(2000) + " x", "git " + "-C ".repeat(2000) + "x", "git" + " -C --git-dir".repeat(2000) + " x"]) expect(bash(command)).toBeUndefined();
		expect(Date.now() - started).toBeLessThan(500);
	});
	it("asks before an email to anyone but the user, showing the whole message", () => {
		const owner = (): string | undefined => "me@example.com";
		const email = (args: Record<string, unknown>, known = owner) => outwardCall({ name: "send_email", arguments: { subject: "Notes", text: "Hello", ...args } as never }, undefined, undefined, known);
		const body = `Here they are.${" more".repeat(300)} The last line.`;
		expect(email({ to: ["bob@example.org"], text: body, attach: ["a".repeat(22)] })).toEqual({
			what: "Send an email",
			detail: `To: bob@example.org\nSubject: Notes\nAttached: ${"a".repeat(22)}\nReplies go to you (me@example.com).\n\n${body}`,
		});
		// Only to the user ("me" or the address itself, in any case): no approval, so a scheduled job may send it too.
		expect(email({ to: ["me"] })).toBeUndefined();
		expect(email({ to: ["Me@Example.com"], cc: ["me"] })).toBeUndefined();
		// Anyone else among them asks, in To or Cc.
		expect(email({ to: ["me", "bob@example.org"] })?.detail).toContain("To: me@example.com, bob@example.org\n");
		expect(email({ to: ["me"], cc: ["bob@example.org"] })?.detail).toContain("Cc: bob@example.org\n");
		// "me" with the user's address unknown: nothing to approve, since the tool refuses it (saying how to fix that).
		expect(email({ to: ["me"] }, () => undefined)).toBeUndefined();
		expect(email({ to: ["bob@example.org"], cc: ["me"] }, () => undefined)).toBeUndefined();
		expect(email({ to: ["bob@example.org"], html: "<b>Hello</b>" }, () => undefined)?.detail).toBe("To: bob@example.org\nSubject: Notes\nReplies are lost (your address isn't known, so there's no Reply-To).\n\nHello\n\nHTML version:\n\n<b>Hello</b>");
		// With the user's address unknown, every email asks, even one that might be to them.
		expect(email({ to: ["me@example.com"] }, () => undefined)?.what).toBe("Send an email");
	});
	it("lets every artifact read through", () => {
		for (const action of ["list", "info", "tree", "read", "log"]) expect(outwardCall({ name: "artifact", arguments: { action, name: "dumps", path: "a.md" } as never })).toBeUndefined();
	});
	it("lets everyday work through", () => {
		for (const command of ["git status", "git -C ~/proj log", "git -c core.pager=cat show", "git commit -m push", 'grep -rn "git push" docs/', "git log --grep 'git push' | head -5", "npm test", "curl -s https://example.com", "gh pr view 3", "rg push src", "ls ~/.ssh_config_backup"]) expect(bash(command)).toBeUndefined();
		expect(outwardCall({ name: "read", arguments: { path: "/tmp/x" } })).toBeUndefined();
		for (const action of ["publish", "list", "delete", "preview", "unshare"]) expect(outwardCall({ name: "app", arguments: { action, name: "meds" } as never })).toBeUndefined();
	});
});

describe("waiting for the user", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let result: { content?: unknown } | undefined;

	beforeEach(() => {
		result = undefined;
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" } };
		});
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "git push origin pi/fix" })], { stopReason: "toolUse" }),
			(context) => {
				result = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof result;
				return fauxAssistantMessage("ok");
			},
		]);
	});

	const text = () => JSON.stringify(result?.content ?? "");

	async function run(name: string, approve: boolean, always = false) {
		const stub = env.AGENT.get(env.AGENT.idFromName(name));
		const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "push it" }) })).json()) as { submissionId: number };
		let pending: { id: string; what: string; detail: string }[] = [];
		for (let i = 0; i < 100 && pending.length === 0; i++) {
			pending = ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: typeof pending }).pending;
			if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(pending).toMatchObject([{ what: "Push code", detail: "git push origin pi/fix" }]);
		const decided = await stub.fetch(`https://agent/approvals/${pending[0].id}`, { method: "POST", body: JSON.stringify({ approve, always }) });
		expect(decided.status).toBe(200);
		await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		expect(((await (await stub.fetch("https://agent/approvals")).json()) as { pending: unknown[] }).pending).toEqual([]);
	}

	type Lender = { artifactsRemote(runnerId: string, runnerToken: string, repo: string, scope: "read" | "write", run?: string): Promise<LentRemote> };
	/** A git request from the main chat's run on the Mac (its git key), as during its push; `ended`: after that run. */
	const lend = async (name: string, scope: "read" | "write", ended = false) => {
		const stub = env.AGENT.get(env.AGENT.idFromName(name));
		const key = await gitRunKey(stub, { 1: 10 }, 1);
		if (ended) await gitRunKey(stub, {});
		return (stub as unknown as Lender).artifactsRemote("mac", await mintRunnerToken(stub), "dumps", scope, key);
	};
	/** A write from the same chat's run on another of the user's machines. */
	const lendOn = async (name: string, runnerId: string) => {
		const stub = env.AGENT.get(env.AGENT.idFromName(name));
		const key = await gitRunKey(stub, { 1: 10 }, 1, runnerId);
		return (stub as unknown as Lender).artifactsRemote(runnerId, await mintRunnerToken(stub, runnerId), "dumps", "write", key);
	};

	it("runs the call once the user approves", async () => {
		// Before any push is approved, the Worker gets no write token for an artifact repo (a push from a script, say).
		expect(await lend("approve", "write")).toMatchObject({ status: 403, error: expect.stringContaining("needs the user's approval") });
		await run("approve", true);
		expect(text()).not.toContain("denied");
		expect(text()).not.toContain("approval");
		// Just after: past the approval check (no binding in tests, so 503 from the next one).
		expect(await lend("approve", "write")).toMatchObject({ status: 503 });
		// Once the run that pushes has ended, nothing covers its write (a process the run left behind, say).
		expect(await lend("approve", "write", true)).toMatchObject({ status: 403 });
		// The push ran on the Mac: another machine of the user's gets no write token from it, even for the same run.
		expect(await lendOn("approve", "work")).toMatchObject({ status: 403, error: expect.stringContaining("needs the user's approval") });
	});


	it("stops asking for plain pushes once the user answers Always, until it is revoked", async () => {
		await run("always", true, true);
		const stub = env.AGENT.get(env.AGENT.idFromName("always"));
		const grants = async () => ((await (await stub.fetch("https://agent/approval-grants")).json()) as { grants: { kind: string }[] }).grants;
		expect(await grants()).toMatchObject([{ kind: "push" }]);

		// A later plain push runs at once: no card, and the agent isn't told it waited.
		main.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "cd repo && git push -u origin pi/b 2>&1 | tail -5" })], { stopReason: "toolUse" }),
			(context) => {
				result = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof result;
				return fauxAssistantMessage("ok");
			},
		]);
		const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "push b" }) })).json()) as { submissionId: number };
		await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		expect(text()).not.toContain("approval");
		expect(text()).not.toContain("denied");
		// The window it opened is the Mac's, where the push ran: another machine gets no write token from it.
		expect(await lend("always", "write")).toMatchObject({ status: 503 });
		expect(await lendOn("always", "work")).toMatchObject({ status: 403, error: expect.stringContaining("needs the user's approval") });

		expect((await stub.fetch("https://agent/approval-grants?kind=push", { method: "DELETE" })).status).toBe(200);
		expect(await grants()).toEqual([]);
	});

	it("allows pre-approving plain pushes via PUT /approval-grants and rejects unknown kinds", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("pre-approve-push"));
		expect((await stub.fetch("https://agent/approval-grants", { method: "PUT", body: JSON.stringify({ kind: "other" }) })).status).toBe(400);
		const put = await stub.fetch("https://agent/approval-grants", { method: "PUT", body: JSON.stringify({ kind: "push" }) });
		expect(put.status).toBe(200);
		expect(((await put.json()) as { grants: { kind: string }[] }).grants).toMatchObject([{ kind: "push" }]);
		expect((await stub.fetch("https://agent/approval-grants?kind=push", { method: "DELETE" })).status).toBe(200);
		expect(((await (await stub.fetch("https://agent/approval-grants")).json()) as { grants: unknown[] }).grants).toEqual([]);
	});

	it("blocks the call when the user denies it, and tells the agent", async () => {
		await run("deny", false);
		expect(text()).toContain("The user denied this (push code)");
		// A command chained before the push (a commit) is held with it: the agent isn't left thinking it ran.
		expect(text()).toContain("Nothing in this call ran, not even a command's steps before the one that asked.");
		expect(await lend("deny", "write")).toMatchObject({ status: 403 });
		expect(await lend("deny", "read")).toMatchObject({ status: 503 });
	});

	it.each([
		// A mention that still asks: python could run the words (a line of inert commands, `grep "git push"`, shows no card).
		["mention-push", `python3 -c "print('git push')"`],
		["dry-run-push", "git push -n origin main"],
	])("opens no write window for an approved command that doesn't push (%s)", async (name, command) => {
		main.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
		const stub = env.AGENT.get(env.AGENT.idFromName(name));
		const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "find pushes" }) })).json()) as { submissionId: number };
		let pending: { id: string }[] = [];
		for (let i = 0; i < 100 && pending.length === 0; i++) {
			pending = ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: typeof pending }).pending;
			if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await stub.fetch(`https://agent/approvals/${pending[0]!.id}`, { method: "POST", body: JSON.stringify({ approve: true }) });
		await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		expect(await lend(name, "write")).toMatchObject({ status: 403 });
	});

	it("refuses an artifact write to an unverified runner, and to anyone with approvals off", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("lend-unverified")) as unknown as Lender;
		expect(await stub.artifactsRemote("mac", "wrong", "dumps", "read")).toMatchObject({ status: 403, error: "unauthorized runner" });
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, approvals: false };
		});
		expect(await lend("lend-approvals-off", "write")).toMatchObject({ status: 403, error: expect.stringContaining("approvals, which are off") });
	});
});

describe("approvals of other conversations", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	beforeEach(() => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" } };
		});
	});
	const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;
	/** The user messages in a conversation's transcript, as text, once its run is over. */
	const userTexts = (stub: DurableObjectStub, conversationId: number) =>
		inside(stub, async (instance) => {
			for (let i = 0; i < 100 && (await instance.harness.inspect(BACKGROUND_CONTEXT)).tasks.length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			const conversation = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			const page = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
			return page.items.filter((e: { kind: string }) => e.kind === "pi.user").map((e: { model?: { content: unknown }[] }) => JSON.stringify(e.model?.[0]?.content));
		});
	const late = (conversationId: string): Approval => ({ id: "late-1", what: "Push code", detail: "git push origin pi/x", conversationId, at: 0, parkedAt: 0, decision: "approved" });

	it("goes on in the conversation that asked, not the main chat, once approved late", async () => {
		main.setResponses([fauxAssistantMessage("Pushed.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("approval-own-conversation"));
		const side = await inside(stub, async (instance) => {
			const conversation = await instance.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "tools" } } }, BACKGROUND_CONTEXT);
			await instance.resumeApproved(late(String(conversation.id)));
			return conversation.id as number;
		});
		expect(await userTexts(stub, side)).toEqual([expect.stringContaining("The user approved \\\"Push code\\\"")]);
		expect(await userTexts(stub, 1)).toEqual([]);
	});

	it("parks a thread's approval: approved late, the thread goes on, and the card says which chat asked; a deleted thread's is denied", async () => {
		main.setResponses([fauxAssistantMessage("Pushed from the thread.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("approval-thread"));
		const made = async () => ((await (await stub.fetch("https://agent/conversations", { method: "POST", body: JSON.stringify({ kind: "thread" }) })).json()) as { id: number }).id;
		const thread = await made();
		await stub.fetch(`https://agent/conversations/${thread}`, { method: "PATCH", body: JSON.stringify({ title: "Release work" }) });
		const parked = (id: string, conversationId: number) =>
			inside(stub, (_instance, state) => state.storage.kv.put(`approval:${id}`, { ...late(String(conversationId)), id, decision: undefined, at: Date.now(), parkedAt: Date.now() } satisfies Approval));
		await parked("t1", thread);
		expect(await inside(stub, (instance) => instance.pendingWithProposals())).toMatchObject([{ id: "t1", conversationTitle: "Release work" }]);
		const decided = await stub.fetch("https://agent/approvals/t1", { method: "POST", body: JSON.stringify({ approve: true }) });
		expect(decided.status).toBe(200);
		expect(await userTexts(stub, thread)).toEqual([expect.stringContaining("The user approved \\\"Push code\\\"")]);
		expect(await userTexts(stub, 1)).toEqual([]);
		expect(await inside(stub, (_instance, state) => state.storage.kv.get<Approval>("approval:t1")?.decision)).toBe("approved");
		// The resumed run has a watcher again (the thread's stopped when its run ended): its answer is indexed for search.
		const search = async () => ((await (await stub.fetch("https://agent/conversations?q=thread")).json()) as { results: { conversationId: number }[] }).results;
		for (let i = 0; i < 100 && (await search()).length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await search()).toEqual([expect.objectContaining({ conversationId: thread })]);

		const gone = await made();
		await parked("t2", gone);
		await stub.fetch(`https://agent/conversations/${gone}`, { method: "DELETE" });
		// Its card goes with the chat.
		expect(await inside(stub, (instance) => instance.pendingWithProposals())).toEqual([]);
		// And its record, with what it would have done: an answer from a client still showing the card finds nothing to start.
		expect(await inside(stub, (_instance, state) => state.storage.kv.get<Approval>("approval:t2"))).toBeUndefined();
		await stub.fetch("https://agent/approvals/t2", { method: "POST", body: JSON.stringify({ approve: true }) });
		expect(await inside(stub, (_instance, state) => state.storage.kv.get<Approval>("approval:t2"))).toBeUndefined();
		expect(await userTexts(stub, gone)).toEqual([]);
	});

	it("starts nothing for a conversation that is gone", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("approval-gone-conversation"));
		await expect(inside(stub, (instance) => instance.resumeApproved(late("4242")))).rejects.toThrow("gone");
		expect(await userTexts(stub, 1)).toEqual([]);
	});

	it("denies a late approval in a conversation that no longer parks", async () => {
		const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("approval-no-longer-parks"));
		await runInDurableObject(stub, (_instance, state) => {
			const resumed: Approval[] = [];
			const approvals = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: () => {}, parks: (id) => id === "1", resume: (a) => void resumed.push(a) });
			state.storage.kv.put("approval:p1", { ...late("9"), id: "p1", decision: undefined, at: Date.now(), parkedAt: Date.now() } satisfies Approval);
			expect(approvals.decide("p1", true)).toBe(true);
			expect(state.storage.kv.get<Approval>("approval:p1")?.decision).toBe("denied");
			expect(resumed).toEqual([]);
		});
	});

	it("records a repository approval under the conversation that pushed: the run its git key names", async () => {
		const stub = env.AGENT.get(env.AGENT.idFromName("approval-ci-conversation"));
		const ci = stub as unknown as { githubCiApproval(runnerId: string, token: string, repo: string, review: unknown, run?: string): Promise<string> };
		const key = await gitRunKey(stub, { 1: 10 }, 1);
		expect(await ci.githubCiApproval("mac", await mintRunnerToken(stub), "me/repo", review(["a"]), key)).toBe("requested");
		const { pending } = (await (await stub.fetch("https://agent/approvals")).json()) as { pending: Approval[] };
		expect(pending).toMatchObject([{ what: "Allow agent pushes to me/repo", conversationId: "1" }]);
		await runInDurableObject(env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("approval-ci-id")), (_instance, state) => {
			const approvals = new Approvals({ kv: state.storage.kv, unattended: () => false, announce: () => {} });
			approvals.requestCiRepository("me/repo", review(["a"]), "7");
			expect(approvals.pending()).toMatchObject([{ conversationId: "7" }]);
		});
	});
});
