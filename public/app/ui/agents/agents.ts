/*
 * ---------- Dedicated agents (docs/threads.md §18.8) ----------
 * Each agent is a row under Main, as a messenger lists its conversations: its tile, name, the last thing said and when,
 * a count of replies not yet seen, and a small glyph while it waits on an approval, is paused or is over today's limit.
 * Its chat has its tile, name and day in the bar, which open its menu (Pin, Mark as unread, Edit profile, Pause or
 * Resume, Delete), and the model pill.
 * This file holds what the rows, the bar, the menu and the sheet share: the records as GET /agents has them (TanStack
 * Query's cache, store/queries.ts agentsQuery), and marking a chat unread. The sheet and what changes an agent are sheet.ts's.
 */
import type { SummaryAgent } from "../../state.js";
import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { current } from "../../store/conversation.ts";
import { protocol } from "../../store/protocol.ts";
import { agentsQuery, api, type AgentRecord, queryClient, qk } from "../../store/queries.ts";
import type { Summary } from "../../store/types.ts";

export const MORE_ICON = "M5 10h.01M10 10h.01M15 10h.01";
export const PIN_ICON = "M7.5 3.5h5l-.6 4.3 2.6 2.7h-9l2.6-2.7ZM10 10.5v6";
export const PENCIL_ICON = "M13.5 4l2.5 2.5L7.5 15H5v-2.5Z";
export const TRASH_ICON = "M4 6h12M8.5 6V4.5h3V6M5.5 6l.7 10a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10M8.5 9v5M11.5 9v5";
export const PAUSE_ICON = "M7.5 5v10M12.5 5v10";
export const RESUME_ICON = "M7 5l8 5-8 5Z";
export const BELL_ICON = "M6 8a4 4 0 0 1 8 0v3l1.5 2.5h-11L6 11ZM8.5 15.5a1.5 1.5 0 0 0 3 0";

type Model = { provider: string; modelId: string };
type Schedule = { every?: number; daily?: string; days?: number[] } | null;

/** An agent as GET /agents/<id> gives it: what a summary row doesn't carry (purpose, tools, the Mac setting, notes). */
export type Agent = AgentRecord & {
	avatar?: string;
	color?: string;
	purpose?: string;
	model?: Model;
	extensions: string[];
	connectors?: string[];
	/** A narrower allowlist by tool name, set outside the form (state.js agentChanges). */
	tools?: string[] | null;
	shareUserMd?: boolean;
	whenMacSleeps?: string;
	status?: string;
	paused?: boolean;
	dailyUsd?: number | null;
	runsPerDay?: number | null;
	today?: { usd: number; runs: number; overLimit: boolean };
	schedule?: Schedule;
	gate?: unknown;
	brief?: string;
	briefAt?: number;
	briefAskedAt?: number;
	/** One of pi-term's scouts (src/agents/scouts.ts): its brief is pi-term's, not Main's. */
	fixedBrief?: string;
	notes?: string;
};

/** What a row's glyph says, for its label and title. */
export const AGENT_STATE_WORDS = { approval: "Waiting on an approval", paused: "Paused", over: "Over today's limit" } as const;
export type AgentRowState = keyof typeof AGENT_STATE_WORDS;

/** An agent's row as its menu reads it: the sidebar's (with its unread count) or the bar's (useShownAgent). */
export type MenuTarget = { id: number; pinned?: boolean; unread?: number; agent?: Pick<SummaryAgent, "id" | "name"> & { paused?: boolean } };

/** Where an agent's standing grants are kept in the cache: under its record's key, so a change to agents covers it. */
export const grantsKey = (agentId: string) => [...qk.agents, agentId, "grants"] as const;

/** The agents' records as last loaded (agentRecords.get). */
export function recordOf(id: string): Agent | undefined {
	return queryClient.getQueryData(agentsQuery.queryKey)?.agents.find((record) => record.id === id) as Agent | undefined;
}

/** A record the server just gave: kept in the list at once, as app.js's agentRecords.set (a new agent isn't listed yet). */
export function putRecord(record: AgentRecord): void {
	queryClient.setQueryData(agentsQuery.queryKey, (data) => {
		// Nothing loaded yet: what is offered is still unknown, and the first load lists this one too.
		if (!data) return data;
		const others = data.agents.filter((each) => each.id !== record.id);
		return { ...data, agents: [...others, record] };
	});
}

/** A record gone (deleted, or found gone). */
export function dropRecord(id: string): void {
	queryClient.setQueryData(agentsQuery.queryKey, (data) => (data ? { ...data, agents: data.agents.filter((each) => each.id !== id) } : data));
}

/** After a change to an agent: the list is asked again (only the list: an open sheet's grants have their own reads). */
export function agentsChanged(): void {
	void queryClient.invalidateQueries({ queryKey: qk.agents, exact: true });
}

/** An error's words, as app.js's `${error.message ?? error}`. */
export const words = (error: unknown): string => (error as Error)?.message ?? String(error);

/** Pin or mark an agent's chat (PATCH /conversations/<id>): its row follows from the server's next rows. */
export async function patchAgentChat(conversationId: number, change: Record<string, unknown>, failed: string): Promise<boolean> {
	try {
		await api(`/conversations/${conversationId}`, { method: "PATCH", body: JSON.stringify(change) });
	} catch (error) {
		toast("error", `${failed}: ${words(error)}`);
		return false;
	}
	return true;
}

/**
 * The chat marked unread while it was the one shown: not counted as read until the user has gone to another (app.js
 * heldUnread). The sidebar's trackUnread must read and prune this one; until it moves to the store it is kept here.
 */
export const heldUnread = new Set<number>();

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
	const held = !heldUnread.has(row.id);
	heldUnread.add(row.id);
	if (!(await patchAgentChat(row.id, { unread: true }, "Not marked unread"))) {
		if (held) heldUnread.delete(row.id);
		return;
	}
	app.setState((s) => ({ chats: { ...s.chats, marks: { ...s.chats.marks, [row.id]: { seen: reply.entryId - 1, n: 1, counted: reply.entryId } } } }));
	// Shown again later, the chat says so to the server afresh.
	protocol.seenSent.delete(row.id);
}

