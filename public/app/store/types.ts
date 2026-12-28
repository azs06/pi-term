/*
 * Types for what state.js gives the app. state.js is plain JavaScript with JSDoc (the `pt` CLI shares it), so its
 * typedefs come through allowJs; the transcript's display items it builds as untyped objects are written out here.
 */
import type { ChatMachine, Entry, Mark, Runner, State as StateDoc, Summary } from "../state.js";

export type { ChatMachine, Entry, Mark, Runner, Summary };

/** An approval waiting for the user (src/approvals/), as the `approvals` frame lists it. */
export type Approval = { id: string; kind?: string; parkedAt?: number; expiresAt?: number; [field: string]: unknown };
/** A live ticker card (src/ticker/); ticker.js reads it. */
export type Ticker = { id: string; updatedAt?: number; ended?: boolean; [field: string]: unknown };

/** state.js's State with the fields reduce adds beyond its typedef. */
/** A chat's task card (src/contracts/contracts.ts ContractCard). */
export type TaskCard = {
	id: string;
	goal: string;
	checks: { text: string; by: "agent" | "user"; met?: boolean; evidence?: string }[];
	state: "working" | "waiting" | "blocked" | "review" | "done" | "stopped";
	waitingFor?: string;
	note?: string;
	progress?: string;
	next?: string;
	files?: string[];
	turns: number;
	maxTurns: number;
};

export type State = StateDoc & { approvals?: Approval[]; handoffs?: Handoff[]; tickers?: Ticker[]; tickerSkew?: number; task?: TaskCard | null; plugins?: unknown[] };

/** A server frame. Only the fields the app routes on are typed; state.js reads the rest. */
export type Frame = {
	type: string;
	requestId?: string;
	conversationId?: number;
	kind?: string;
	message?: string;
	events?: { type: string; changes?: { type: string; contentIndex?: number; [key: string]: unknown }[]; toolName?: string; entry?: { kind?: string } }[];
	runners?: Runner[];
	[field: string]: unknown;
};

export type Outgoing = { type: string; requestId?: string; conversationId?: number; [field: string]: unknown };

export type Reaction = { emoji: string; user: boolean; agent: boolean };
/** An agent's tile: its letter (or emoji) and colour, or the face it wears instead (state.js AGENT_FACES). */
export type Tile = { name: string; avatar?: string; color?: string; face?: string };

type Base = { id: string | number };
/**
 * `tags`: what the message tagged with "@" (state.js splitTags); `via`: the chat a message tagging this agent came from;
 * `sending`: the app's own copy of a message just sent, not yet placed by the server (state.js addSending).
 */
export type UserItem = Base & { kind: "user"; text: string; images: string[]; reactions?: Reaction[]; tags?: { kind: string; label: string }[]; via?: string; sending?: boolean };
/** `entry` is set on a settled reply's last text (its reactions' target); a live one has none. */
export type AssistantItem = Base & { kind: "assistant"; text: string; live: boolean; entry?: number; reactions?: Reaction[] };
export type ThinkingItem = Base & { kind: "thinking"; text: string; live: boolean };
type Call = { callId?: string; status: "pending" | "running" | "done" | string; output?: string; result?: string; isError?: boolean };
export type ToolItem = Base & Call & { kind: "tool"; name: string; args?: unknown };
export type ToolsItem = Base & { kind: "tools"; tools: ToolItem[]; summary: string; active: boolean; failed: boolean };
export type AskItem = Base & Call & { kind: "ask"; question: string };
export type AgentAskItem = Base &
	Call & { kind: "agent-ask"; args: Record<string, unknown>; agentId?: string; name?: string; chat?: number; tile?: Tile; answered?: boolean; working?: boolean; handoff?: Handoff };
/** What became of a message between agents (src/agents/handoffs.ts `HandoffView`), as the `handoffs` frame lists it. */
export type Handoff = {
	id: string;
	from: { id: string; name: string };
	to: { id: string; name: string };
	status: "pending" | "accepted" | "working" | "completed" | "failed" | "declined" | "cancelled" | "expired";
	reached: boolean;
	wait?: "limit" | "paused" | "mac";
	reason?: string;
	result?: string;
	createdAt: number;
	updatedAt: number;
	deadline: number;
};
export type SessionItem = Base & Call & { kind: "session"; args: Record<string, unknown> };
export type ReportItem = Base & {
	kind: "report";
	name: string;
	agentId: string;
	text: string;
	answers: boolean;
	hosts: string[];
	sources: { source: string; title: string; figure?: string; url: string }[];
	chat?: number;
	tile?: Tile;
	at?: number;
};
export type AgentMessageItem = Base & { kind: "agent-message"; name: string; agentId: string; text: string; ref?: string; handoff?: Handoff; answers?: boolean; chat?: number; tile?: Tile; at?: number };
export type CardItem = Base & { kind: "job" | "ticker" | "capture" | "brief"; title?: string; text: string; at?: number };
export type LinkCardItem = Base & { kind: "github" | "plugin"; title: string; text: string; url: string; at?: number; event?: string };
export type LineItem = Base & { kind: "divider" | "notice"; text: string; fallback?: boolean; starts?: boolean };
/**
 * A reply that failed. `title`: what went wrong, in words; `hint`: what to do about it; `text`: the error as it came.
 * `latest`: the chat ended on it, so it stands as a card, with Retry when `retry` (state.js `transcript`).
 */
export type ErrorItem = Base & { kind: "error"; text: string; title: string; hint?: string; latest?: boolean; retry?: boolean };

/** One row of the chat: what state.js `groupTools(transcript(state))` returns. */
export type TranscriptItem =
	| UserItem
	| AssistantItem
	| ThinkingItem
	| ToolItem
	| ToolsItem
	| AskItem
	| AgentAskItem
	| SessionItem
	| ReportItem
	| AgentMessageItem
	| CardItem
	| LinkCardItem
	| LineItem
	| ErrorItem;

export type Notice = State["notices"][number];
export type Focus = State["focus"] | { kind: "session"; title: string; agentId?: string; project?: string };
/** The last thing said in the chat shown (state.js lastMessage), for its sidebar row while it streams. */
export type LastMessage = { text: string; at?: number; from: "user" | "assistant"; agent?: { id: string; name: string } };
export type Meter = { total: number; models: { key: string; cost: number; input: number; output: number }[]; memory: number; context?: number; contextWindow?: number; compactsAt?: number; lastCost?: number; lastModel?: string };

/** A photo to send, shrunk in the browser (composer). */
export type Photo = { url: string; mimeType: string; data: string };
/** A file uploaded to the user's storage, named in the message (POST /files/upload's answer). */
export type Attachment = { id: string; name: string; size: number; [field: string]: unknown };

/**
 * Something tagged with "@" in the composer (ui/composer/mentions.ts): `label` is what follows the "@" in the text. An
 * agent gets the message in its own chat too; the rest are named to the model by a line under the message.
 */
export type Mention =
	| { kind: "agent"; id: string; label: string }
	| { kind: "chat"; id: number; label: string }
	| { kind: "project"; id: string; label: string; repo?: string }
	| { kind: "artifact"; label: string; url: string; what: string }
	| { kind: "file"; label: string; path: string; machine?: string }
	/** Read from the words as they are sent (sandboxTag), so never kept with a draft. */
	| { kind: "sandbox"; label: string; size: string };

/**
 * `key` is a draft's identity: a file still uploading lands in the draft it was added to even after another chat is
 * shown (store/chat.ts addToDraft). `request`: a new chat's draft names the `open` making it.
 */
export type Draft = { key: number; text: string; photos: Photo[]; attachments: Attachment[]; mentions?: Mention[]; busy?: number; request?: string };

/** The temporary chat (store/chat.ts): its `open`'s requestId, its id once made, the chat it was started from. */
export type Temp = { request?: string; id?: number; from: number };

export type Tab = "agent" | "files" | "today" | "artifacts" | "memory" | "usage" | "project" | "settings" | "agent-page";
