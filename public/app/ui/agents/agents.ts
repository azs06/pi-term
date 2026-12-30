import type { SummaryAgent } from "../../state.js";
import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { commit, current } from "../../store/conversation.ts";
import { protocol } from "../../store/protocol.ts";
import { agentsQuery, api, type AgentRecord, queryClient, qk } from "../../store/queries.ts";
import type { Summary } from "../../store/types.ts";
import { heldUnread, holdUnread, trackUnread } from "../../store/unread.ts";

export { MORE_ICON, PAUSE_ICON, PENCIL_ICON, PIN_ICON, PLAY_ICON as RESUME_ICON, TRASH_ICON, UNREAD_ICON } from "../common/icons.ts";

type Model = { provider: string; modelId: string };
type Schedule = { every?: number; daily?: string; days?: number[] } | null;

export type Agent = AgentRecord & {
	avatar?: string;
	color?: string;
	face?: string;
	purpose?: string;
	model?: Model;
	/** The models its picker offers; none for the list in Settings. */
	pickerModels?: string[];
	thinkingLevel?: string;
	imageGen?: boolean;
	extensions: string[];
	connectors?: string[];
	/** A narrower allowlist by tool name, set outside the form (state.js agentChanges). */
	tools?: string[] | null;
	shareUserMd?: boolean;
	skillMode?: "shared" | "selected" | "none";
	skills?: string[];
	whenMacSleeps?: string;
	/** "tiny", "standard" or "large"; none for the size in Settings. */
	sandboxSize?: string;
	/** "cloud" for the cloud workspace; none for the user's machines. */
	place?: string;
	status?: string;
	paused?: boolean;
	dailyUsd?: number | null;
	runsPerDay?: number | null;
	today?: { usd: number; runs: number; overLimit: boolean };
	schedule?: Schedule;
	gate?: unknown;
	brief?: string;
	briefAt?: number;
	briefBy?: "main" | "user";
	briefAskedAt?: number;
	/** One of pi-term's scouts (src/agents/scouts.ts): its brief is pi-term's, not Main's. */
	fixedBrief?: string;
	notes?: string;
};

/** A row's state beyond working (state.js agentState); its words and dot are live.ts RUN_WORDS and RUN_TONE. */
export const AGENT_STATES = ["approval", "paused", "over"] as const;
export type AgentRowState = (typeof AGENT_STATES)[number];

export type MenuTarget = { id: number; pinned?: boolean; unread?: number; agent?: Pick<SummaryAgent, "id" | "name"> & { paused?: boolean } };

/** Where an agent's standing grants are kept in the cache: under its record's key, so a change to agents covers it. */
export const grantsKey = qk.agentGrants;

export function recordOf(id: string): Agent | undefined {
	return queryClient.getQueryData(agentsQuery.queryKey)?.agents.find((record) => record.id === id) as Agent | undefined;
}

/** Kept in the list at once: a new agent isn't listed yet. */
export function putRecord(record: AgentRecord): void {
	queryClient.setQueryData(agentsQuery.queryKey, (data) => {
		// Nothing loaded yet: what is offered is still unknown, and the first load lists this one too.
		if (!data) return data;
		const others = data.agents.filter((each) => each.id !== record.id);
		return { ...data, agents: [...others, record] };
	});
}

/**
 * Sync the live sidebar/bar/composer summary row from a completed PATCH response without waiting for the next WebSocket
 * `summaries` frame. Only called for mutations (never GET reads, so a delayed read can't clobber a newer summary).
 */
export function syncAgentSummary(record: AgentRecord): void {
	if (!current().summaries.some((row) => row.agent?.id === record.id)) return;
	const fresh = record as Agent & { pausedReason?: string; scheduleText?: string; nextAt?: number | null; checking?: boolean; lastRun?: SummaryAgent["lastRun"] };
	commit((s) => {
		s.summaries = s.summaries.map((row) => {
			if (row.agent?.id !== record.id) return row;
			const paused = fresh.status !== undefined ? fresh.status === "paused" : fresh.paused !== undefined ? fresh.paused : row.agent.paused;
			const nextAgent: SummaryAgent = {
				...row.agent,
				name: fresh.name ?? row.agent.name,
				...(fresh.avatar !== undefined ? { avatar: fresh.avatar } : {}),
				...(fresh.color !== undefined ? { color: fresh.color } : {}),
				paused,
				...("dailyUsd" in fresh ? { dailyUsd: fresh.dailyUsd ?? null } : {}),
				...("runsPerDay" in fresh ? { runsPerDay: fresh.runsPerDay ?? null } : {}),
				...(fresh.today !== undefined ? { today: fresh.today } : {}),
				...("schedule" in fresh ? { schedule: fresh.schedule } : {}),
				...("gate" in fresh ? { gate: fresh.gate } : {}),
				...(fresh.scheduleText !== undefined ? { scheduleText: fresh.scheduleText } : {}),
				...("nextAt" in fresh ? { nextAt: fresh.nextAt } : {}),
				...(fresh.checking !== undefined ? { checking: fresh.checking } : {}),
				...("lastRun" in fresh ? { lastRun: fresh.lastRun } : {}),
				...("briefAt" in fresh ? { briefAt: fresh.briefAt } : {}),
			};
			// Server omits cleared optional fields (`face`, `pickerModels`, `pausedReason`) rather than sending null/undefined.
			if (fresh.face !== undefined) nextAgent.face = fresh.face;
			else delete nextAgent.face;
			if (fresh.pickerModels !== undefined) nextAgent.pickerModels = fresh.pickerModels;
			else delete nextAgent.pickerModels;
			if (paused && fresh.pausedReason !== undefined) nextAgent.pausedReason = fresh.pausedReason;
			else delete nextAgent.pausedReason;
			return { ...row, title: nextAgent.name, agent: nextAgent };
		});
	});
}

export function dropRecord(id: string): void {
	queryClient.setQueryData(agentsQuery.queryKey, (data) => (data ? { ...data, agents: data.agents.filter((each) => each.id !== id) } : data));
}

/** Only the list: an open sheet's grants have their own reads. */
export function agentsChanged(): void {
	void queryClient.invalidateQueries({ queryKey: qk.agents, exact: true });
}

export const words = (error: unknown): string => (error as Error)?.message ?? String(error);

/** The chat's row follows from the server's next rows. */
export async function patchAgentChat(conversationId: number, change: Record<string, unknown>, failed: string): Promise<boolean> {
	try {
		await api(`/conversations/${conversationId}`, { method: "PATCH", body: JSON.stringify(change) });
	} catch (error) {
		toast("error", `${failed}: ${words(error)}`);
		return false;
	}
	return true;
}

/** The server's row for a chat names its last reply's entry: the one drawn for the chat on screen, from its transcript, doesn't. */
export function lastReply(id: number): Summary["last"] | undefined {
	const reply = current().summaries.find((each) => each.id === id)?.last;
	return reply?.from === "assistant" && Number.isSafeInteger(reply.entryId) ? reply : undefined;
}

/**
 * Mark an agent's chat unread: the server's marker goes back before its last reply (every device's rows follow), and
 * this device's mark does too, once the server took it (a mark lowered first would be raised again by the rows in between).
 */
export async function markAgentUnread(row: MenuTarget): Promise<void> {
	const reply = lastReply(row.id);
	if (!reply) return;
	// The chat on screen stays unread until the user leaves it and comes back (trackUnread), as Slack does; held before
	// the request, so the server's reset arriving ahead of its answer isn't read (and reported seen) at once.
	const held = holdUnread(row.id);
	if (!(await patchAgentChat(row.id, { unread: true }, "Not marked unread"))) {
		if (held) heldUnread.delete(row.id);
		return;
	}
	app.setState((s) => ({ chats: { ...s.chats, marks: { ...s.chats.marks, [row.id]: { seen: reply.entryId - 1, n: 1, counted: reply.entryId } } } }));
	// Shown again later, the chat says so to the server afresh.
	protocol.seenSent.delete(row.id);
	// The chat on screen is found held, and stays unread
	trackUnread();
}

