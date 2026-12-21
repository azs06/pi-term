import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { app, patch } from "../../public/app/store/app.ts";
import { commit, flush, receive } from "../../public/app/store/conversation.ts";
import { agentsQuery, queryClient } from "../../public/app/store/queries.ts";
import { dropRecord, markAgentUnread, putRecord, syncAgentSummary } from "../../public/app/ui/agents/agents.ts";
import { heldUnread } from "../../public/app/store/unread.ts";
import { answerDelete, change, closeSheet, confirmAgentDelete, discardSheetEdits, openAgentSheet, pauseAgent, sheetStore, sheetUnsaved, submitSheet } from "../../public/app/ui/agents/sheet.ts";

type Call = { path: string; method: string; body?: unknown };
let calls: Call[] = [];
let answers: Record<string, () => { status?: number; body: unknown }> = {};
let hold: Record<string, Promise<void>> = {};

beforeEach(() => {
	calls = [];
	answers = {};
	hold = {};
	queryClient.clear();
	sheetStore.setState({ sheet: undefined, deleting: undefined });
	vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const call = { path, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined };
		calls.push(call);
		await hold[`${call.method} ${path}`];
		const answer = answers[`${call.method} ${path}`]?.() ?? { status: 404, body: { error: "not found" } };
		return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
	});
});
afterEach(() => vi.unstubAllGlobals());

const record = (id: string, extra: object = {}) => ({ id, name: id.toUpperCase(), conversationId: 7, extensions: ["web"], purpose: "p", model: { provider: "a", modelId: "b" }, color: "", avatar: "", ...extra });
const list = (agents: object[]) => ({ agents, offered: ["web", "github"], plugins: [], connectors: [] });

it("keeps a record the server gave in the list, and none before the list loaded", () => {
	putRecord(record("x") as never);
	expect(queryClient.getQueryData(agentsQuery.queryKey)).toBeUndefined();
	queryClient.setQueryData(agentsQuery.queryKey, list([record("x")]) as never);
	putRecord(record("x", { name: "New" }) as never);
	putRecord(record("y") as never);
	expect(queryClient.getQueryData(agentsQuery.queryKey)?.agents.map((a) => a.name)).toEqual(["New", "Y"]);
	dropRecord("x");
	expect(queryClient.getQueryData(agentsQuery.queryKey)?.agents.map((a) => a.id)).toEqual(["y"]);
});

it("syncs live summaries on mutations (including cleared optional fields and gate), while delayed GET reads never clobber newer summaries", async () => {
	receive({
		type: "summaries",
		list: [
			{
				id: 7,
				kind: "agent",
				title: "Factory Growth",
				updatedAt: 1,
				pinned: false,
				busy: false,
				agent: {
					id: "fg",
					name: "Factory Growth",
					avatar: "",
					color: "",
					face: "fox",
					paused: true,
					pausedReason: "cap",
					dailyUsd: 0.05,
					runsPerDay: 24,
					schedule: { daily: "10:00" },
					gate: { url: "https://old.example" },
					today: { usd: 0.09, runs: 1, overLimit: true },
				},
			},
		],
	});
	flush();

	// Mutation sync updates limits, clears lifted cap pause, clears omitted face, and updates gate.
	syncAgentSummary(
		record("fg", {
			name: "Factory Growth",
			status: "active",
			dailyUsd: 0.5,
			runsPerDay: 24,
			schedule: { daily: "10:00" },
			gate: null,
			today: { usd: 0.09, runs: 1, overLimit: false },
		}) as never,
	);
	flush();
	const updated = app.getState().conv.summaries.find((r) => r.agent?.id === "fg")?.agent;
	expect(updated).toMatchObject({ paused: false, dailyUsd: 0.5, runsPerDay: 24, gate: null, today: { usd: 0.09, runs: 1, overLimit: false } });
	expect(updated?.pausedReason).toBeUndefined();
	expect(updated?.face).toBeUndefined();

	// Delayed GET while opening settings must not overwrite the newer summary row.
	queryClient.setQueryData(agentsQuery.queryKey, list([record("fg", { dailyUsd: 0.5 })]) as never);
	let release!: () => void;
	hold["GET /agents/fg"] = new Promise<void>((resolve) => (release = resolve));
	answers["GET /agents/fg"] = () => ({ body: record("fg", { status: "paused", pausedReason: "cap", dailyUsd: 0.05, runsPerDay: 24, today: { usd: 0.09, runs: 1, overLimit: true } }) });
	answers["GET /agents/fg/grants"] = () => ({ body: { grants: [] } });
	const opening = openAgentSheet({ mode: "settings", agentId: "fg" });
	release();
	await opening;
	flush();
	const afterDelayedGet = app.getState().conv.summaries.find((r) => r.agent?.id === "fg")?.agent;
	expect(afterDelayedGet).toMatchObject({ paused: false, dailyUsd: 0.5, today: { usd: 0.09, runs: 1, overLimit: false } });
});

it("opens New agent with its defaults, loading what is offered first, and checks before sending", async () => {
	answers["GET /agents"] = () => ({ body: list([]) });
	const opening = openAgentSheet({ mode: "new" });
	expect(sheetStore.getState().sheet).toMatchObject({ mode: "new", busy: true });
	expect(sheetStore.getState().sheet?.fields.extensions).toEqual(["web"]);
	// Its tile starts plain (ink, as Main's): a colour is the person's to pick.
	expect(sheetStore.getState().sheet?.fields.color).toBe("");
	await opening;
	expect(sheetStore.getState().sheet?.busy).toBe(false);
	await submitSheet();
	const sheet = sheetStore.getState().sheet;
	expect(sheet?.errors).toMatchObject({ name: "Give it a name.", purpose: "Say what it's for." });
	expect(sheet?.focus?.selector).toBe("[aria-invalid='true']");
	expect(calls.filter((c) => c.method === "POST")).toEqual([]);
});

it("shows a refusal by its field, and asks to focus it", async () => {
	queryClient.setQueryData(agentsQuery.queryKey, list([]) as never);
	await openAgentSheet({ mode: "new" });
	const { key } = sheetStore.getState().sheet!;
	change(key, (s) => ({ fields: { ...s.fields, name: "Scout", purpose: "watch", model: "a/b" } }));
	answers["POST /agents"] = () => ({ status: 400, body: { error: "dailyUsd must be at most 5" } });
	await submitSheet();
	const sheet = sheetStore.getState().sheet!;
	expect(sheet.busy).toBe(false);
	expect(sheet.focus?.selector).toBe("[aria-invalid='true']");
	expect(sheet.errors).toEqual({ dailyUsd: "DailyUsd must be at most 5." });
	expect(calls.at(-1)?.body).toMatchObject({ name: "Scout", requestId: sheet.requestId });
});

it("opens settings on the cached record, and a late answer leaves a newer sheet alone", async () => {
	queryClient.setQueryData(agentsQuery.queryKey, list([record("x")]) as never);
	let release!: () => void;
	hold["GET /agents/x"] = new Promise<void>((resolve) => (release = resolve));
	answers["GET /agents/x"] = () => ({ body: record("x", { name: "Fresh" }) });
	answers["GET /agents/x/grants"] = () => ({ body: { grants: [] } });
	const first = openAgentSheet({ mode: "settings", agentId: "x" });
	expect(sheetStore.getState().sheet).toMatchObject({ mode: "settings", busy: true });
	expect(sheetStore.getState().sheet?.record?.name).toBe("X");
	closeSheet();
	await openAgentSheet({ mode: "new" });
	release();
	await first;
	expect(sheetStore.getState().sheet?.mode).toBe("new");
	expect(queryClient.getQueryData(agentsQuery.queryKey)?.agents[0]?.name).toBe("Fresh");
});

it("pauses from a menu into the sheet open on that agent, and deletes once confirmed", async () => {
	queryClient.setQueryData(agentsQuery.queryKey, list([record("x")]) as never);
	answers["GET /agents/x"] = () => ({ body: record("x") });
	answers["GET /agents/x/grants"] = () => ({ body: { grants: [] } });
	await openAgentSheet({ mode: "settings", agentId: "x" });
	answers["PATCH /agents/x"] = () => ({ body: record("x", { status: "paused", paused: true }) });
	await pauseAgent("x", true);
	expect(sheetStore.getState().sheet?.record?.status).toBe("paused");
	answers["DELETE /agents/x"] = () => ({ body: { ok: true } });
	confirmAgentDelete("x", "X");
	await answerDelete("cancel");
	expect(calls.some((c) => c.method === "DELETE")).toBe(false);
	confirmAgentDelete("x", "X");
	await answerDelete("delete");
	expect(sheetStore.getState().sheet).toBeUndefined();
	expect(sheetStore.getState().deleting).toBeUndefined();
	expect(queryClient.getQueryData(agentsQuery.queryKey)?.agents).toEqual([]);
	expect(app.getState().ui.toast?.text).toBe("Deleted X.");
});

it("knows what leaving its page would lose, and drops it when the person leaves anyway", async () => {
	queryClient.setQueryData(agentsQuery.queryKey, list([record("x")]) as never);
	answers["GET /agents/x"] = () => ({ body: record("x") });
	answers["GET /agents/x/grants"] = () => ({ body: { grants: [] } });
	await openAgentSheet({ mode: "settings", agentId: "x" });
	const { key } = sheetStore.getState().sheet!;
	expect(sheetUnsaved()).toBeUndefined();
	change(key, (s) => ({ fields: { ...s.fields, name: "Renamed", brief: "Mine.", notes: "Also mine.", extensions: ["web", "github"] } }));
	expect(sheetUnsaved()).toBe("its name, its brief, its notes and its tools");
	discardSheetEdits();
	expect(sheetUnsaved()).toBeUndefined();
	expect(sheetStore.getState().sheet?.fields.name).toBe("X");
});

it("says an agent is gone when its record is (its page gives way), and only then", async () => {
	queryClient.setQueryData(agentsQuery.queryKey, list([]) as never);
	await openAgentSheet({ mode: "settings", agentId: "gone" });
	expect(sheetStore.getState().sheet).toMatchObject({ gone: true, busy: false });
	expect(sheetStore.getState().sheet?.errors.form).toBeUndefined();
	answers["GET /agents/x"] = () => ({ status: 500, body: { error: "down" } });
	answers["GET /agents/x/grants"] = () => ({ body: { grants: [] } });
	await openAgentSheet({ mode: "settings", agentId: "x" });
	expect(sheetStore.getState().sheet?.gone).toBeUndefined();
	expect(sheetStore.getState().sheet?.errors.form).toContain("Couldn't load the agent");
});

it("hands a new agent's chat to its page once made, the form closed", async () => {
	queryClient.setQueryData(agentsQuery.queryKey, list([]) as never);
	await openAgentSheet({ mode: "new" });
	const { key } = sheetStore.getState().sheet!;
	expect(sheetUnsaved()).toBeUndefined();
	change(key, (s) => ({ fields: { ...s.fields, name: "Scout", purpose: "watch", model: "a/b" } }));
	expect(sheetUnsaved()).toBe("its name, what it's for and its model");
	answers["POST /agents"] = () => ({ body: record("s", { name: "Scout", conversationId: 31 }) });
	await submitSheet();
	expect(sheetStore.getState().sheet).toBeUndefined();
	expect(sheetStore.getState().created).toEqual({ conversationId: 31 });
	expect(sheetUnsaved()).toBeUndefined();
});

it("marks a chat unread once the server took it, held while it is shown", async () => {
	// trackUnread runs after the mark: the chat is on screen, nothing covers it.
	vi.stubGlobal("document", { visibilityState: "visible", querySelector: () => null });
	vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
	receive({ type: "summaries", list: [{ id: 7, kind: "agent", title: "X", updatedAt: 1, pinned: false, busy: false, last: { text: "hi", at: 1, from: "assistant", entryId: 12 }, agent: { id: "x", name: "X" } }] });
	commit((state) => {
		state.focusId = 7;
	});
	flush();
	patch("session", { loadedFocus: 7 });
	answers["PATCH /conversations/7"] = () => ({ body: {} });
	await markAgentUnread({ id: 7, agent: { id: "x", name: "X" } });
	expect(app.getState().chats.marks[7]).toEqual({ seen: 11, n: 1, counted: 12 });
	expect(heldUnread.has(7)).toBe(true);
	// Held, the shown chat is not read again at once: its mark stands and nothing is in sight.
	expect(app.getState().chats.inSight).toBeUndefined();
	expect(calls.at(-1)?.body).toEqual({ unread: true });
});
