import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { receive } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { change, followMainRow, MAIN_ID, openAgentSheet, refreshBriefShown, sheetStore, submitSheet } from "../../public/app/ui/agents/sheet.ts";

// A newer record under an open page (another device's save, Main's new brief, a save refused for notes written
// meanwhile) never makes the next Save put back what the owner didn't touch; and Main's text never becomes the owner's.

type Call = { path: string; method: string; body?: any };
let calls: Call[] = [];
let server: any;
let refuse: string | undefined;

const record = (extra: object = {}) => ({ id: "x", name: "X", conversationId: 7, extensions: ["web"], purpose: "p", model: { provider: "a", modelId: "b" }, color: "", avatar: "", brief: "Main's brief.", briefAt: 1, briefBy: "main", notes: "Old.", dailyUsd: 0.5, runsPerDay: 24, shareUserMd: true, whenMacSleeps: "fallback", ...extra });
const mainRow = (extra: object = {}): any => ({ id: 1, kind: "main", title: "", updatedAt: 1, pinned: true, busy: false, model: { provider: "a", modelId: "b" }, ...extra });

beforeEach(() => {
	calls = [];
	refuse = undefined;
	server = record();
	queryClient.clear();
	sheetStore.setState({ sheet: undefined });
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const body = init.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({ path, method: init.method ?? "GET", body });
		if (path === "/agents/x/grants") return new Response(JSON.stringify({ grants: [] }));
		if (path === "/agents/x" && init.method === "PATCH") {
			if (refuse) {
				const error = refuse;
				refuse = undefined;
				return new Response(JSON.stringify({ error }), { status: 400 });
			}
			server = { ...server, ...body };
			return new Response(JSON.stringify(server));
		}
		if (path === "/agents/x") return new Response(JSON.stringify(server));
		if (path.startsWith("/agents/drafts/")) return new Response(JSON.stringify({ error: "that proposal expired or was already answered" }), { status: 404 });
		if (path === "/agents" && init.method === "POST") return new Response(JSON.stringify({ ...record(), id: "n1", ...body }), { status: 201 });
		if (path === "/main") return new Response(JSON.stringify({ kind: "main" }));
		return new Response(JSON.stringify({ agents: [record()], offered: ["web"], plugins: [], connectors: [] }));
	});
	queryClient.setQueryData(agentsQuery.queryKey, { agents: [record()], offered: ["web"], plugins: [], connectors: [] } as never);
});
afterEach(() => vi.unstubAllGlobals());

const patches = () => calls.filter((c) => c.method === "PATCH");

describe("a save after a newer record", () => {
	it("A edits notes; B changes the notes and lowers the limit; A's save is refused, and the second puts back nothing of B's but the notes", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		const { key } = sheetStore.getState().sheet!;
		change(key, (s) => ({ fields: { ...s.fields, notes: "Mine." } }));
		// Device B, meanwhile.
		server = { ...server, notes: "B's notes.", dailyUsd: 0.2 };
		refuse = "its notes changed since you opened them";
		await submitSheet();
		const sheet = sheetStore.getState().sheet!;
		expect(sheet.theirs?.notes).toBe("B's notes.");
		expect(sheet.fields).toMatchObject({ notes: "Mine.", dailyUsd: "0.20" });
		await submitSheet();
		expect(patches().at(-1)?.body).toEqual({ notes: "Mine.", notesBefore: "B's notes." });
		expect(server.dailyUsd).toBe(0.2);
	});

	it("a limit B lowered stays lowered when A saves a rename, even without a re-read", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		const { key } = sheetStore.getState().sheet!;
		server = { ...server, dailyUsd: 0.2 };
		change(key, (s) => ({ fields: { ...s.fields, name: "X two" } }));
		await submitSheet();
		expect(patches().at(-1)?.body).toEqual({ name: "X two" });
		expect(server.dailyUsd).toBe(0.2);
	});

	it("Main rewrites the brief while the page is open: an untouched brief takes Main's new one, stays Main's, and isn't sent", async () => {
		await openAgentSheet({ mode: "settings", agentId: "x" });
		const { key } = sheetStore.getState().sheet!;
		change(key, (s) => ({ fields: { ...s.fields, name: "X two" } }));
		server = { ...server, brief: "Main's newer brief.", briefAt: 2 };
		receive({ type: "summaries", list: [mainRow(), { id: 7, kind: "agent", title: "X", updatedAt: 1, pinned: false, busy: false, agent: { id: "x", name: "X", briefAt: 2 } }] });
		refreshBriefShown();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(sheetStore.getState().sheet?.fields).toMatchObject({ name: "X two", brief: "Main's newer brief." });
		await submitSheet();
		expect(patches().at(-1)?.body).toEqual({ name: "X two" });
		expect(server).toMatchObject({ brief: "Main's newer brief.", briefBy: "main" });
	});
});

describe("Main's page after another device's change", () => {
	it("takes the name, face and model changed elsewhere, and saves only the avatar typed here", async () => {
		receive({ type: "summaries", list: [mainRow({ name: "Jarvis" })] });
		await openAgentSheet({ mode: "settings", agentId: MAIN_ID });
		const { key } = sheetStore.getState().sheet!;
		change(key, (s) => ({ fields: { ...s.fields, avatar: "🦉" } }));
		receive({ type: "summaries", list: [mainRow({ name: "Ada", face: "fox", model: { provider: "c", modelId: "d" } })] });
		followMainRow();
		expect(sheetStore.getState().sheet?.fields).toMatchObject({ name: "Ada", face: "fox", model: "c/d", avatar: "🦉" });
		await submitSheet();
		expect(calls.filter((c) => c.path === "/main" || c.path === "/configure")).toEqual([{ path: "/main", method: "PATCH", body: { avatar: "🦉" } }]);
	});
});

describe("Main's proposal's brief, its card gone before Create", () => {
	const proposal = { id: "agent:p1", kind: "agent", code: "p1", what: "Make an agent", at: 1, agent: { name: "Trip", purpose: "Plan trips", model: { provider: "a", modelId: "b" }, extensions: ["web"], brief: "Lisbon in May.", dailyUsd: 0.5, runsPerDay: 24 } };

	it("is sent as Main's when left as Main wrote it, and as the owner's only once they change it", async () => {
		await openAgentSheet({ mode: "proposal", approval: proposal as never });
		await submitSheet();
		expect(sheetStore.getState().sheet?.proposal).toBeUndefined();
		// Create again, the brief untouched: a plain create, the brief said to be Main's.
		await submitSheet();
		const create = calls.filter((c) => c.path === "/agents" && c.method === "POST").at(-1);
		expect(create?.body).toMatchObject({ brief: "Lisbon in May.", briefBy: "main" });
	});

	it("is the owner's once they change it", async () => {
		await openAgentSheet({ mode: "proposal", approval: proposal as never });
		await submitSheet();
		const { key } = sheetStore.getState().sheet!;
		change(key, (s) => ({ fields: { ...s.fields, brief: "Lisbon, 10-16 May." } }));
		await submitSheet();
		const create = calls.filter((c) => c.path === "/agents" && c.method === "POST").at(-1);
		expect(create?.body.brief).toBe("Lisbon, 10-16 May.");
		expect(create?.body).not.toHaveProperty("briefBy");
	});
});
