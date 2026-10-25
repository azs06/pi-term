/*
 * Reading the store from components. Zustand v5 compares a selector's answer by reference: return something the store
 * already holds (a slice field, a row), or wrap a selector that builds an object in `useShallow`, or React loops
 * ("getSnapshot should be cached").
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { app, type AppState, type ConvView } from "./app.ts";
import { agentsQuery, type AgentRecord } from "./queries.ts";
import type { Summary, TranscriptItem } from "./types.ts";

export { useShallow };

/** Any part of the store. */
export function useApp<T>(select: (state: AppState) => T): T {
	return useStore(app, select);
}

/** Part of the published conversation. */
export function useConv<T>(select: (conv: ConvView) => T): T {
	return useStore(app, (s) => select(s.conv));
}

/** The transcript's row ids: a new array only when a row is added, removed or moved. */
export function useTranscriptIds(): readonly string[] {
	return useStore(app, (s) => s.conv.ids);
}

/** One row: re-renders only when that row changed. */
export function useTranscriptItem(id: string): TranscriptItem | undefined {
	return useStore(app, (s) => s.conv.items.get(id));
}

export function useConnected(): boolean {
	return useStore(app, (s) => s.session.connected);
}

export function useTab(): AppState["ui"]["tab"] {
	return useStore(app, (s) => s.ui.tab);
}

/**
 * Run `again` when view `tab` is picked while it is already shown (app.js showTab listed each view afresh on every
 * pick). Its first showing is the view's own effect on `ui.tab`.
 */
export function useShownAgain(tab: AppState["ui"]["tab"], again: () => void): void {
	const asked = useStore(app, (s) => s.ui.viewAsked);
	const shown = useStore(app, (s) => s.ui.tab === tab);
	const was = useRef({ asked, shown });
	useEffect(() => {
		const before = was.current;
		was.current = { asked, shown };
		if (shown && before.shown && asked !== before.asked) again();
	}, [asked, shown]);
}

/** The agent whose chat is shown, as its sidebar row has it (name, limits, day so far); none on any other chat. */
export type ShownAgent = { id: number; title: string; agent?: Summary["agent"] | AgentRecord };

/** app.js shownAgent: the row, else (a new agent not listed yet) its record from GET /agents. */
export function useShownAgent(): ShownAgent | undefined {
	const { focus, focusId, summaries } = useStore(app, useShallow((s) => ({ focus: s.conv.focus, focusId: s.conv.focusId, summaries: s.conv.summaries })));
	const { data } = useQuery(agentsQuery);
	if (focus.kind !== "agent") return undefined;
	const row = summaries.find((r) => r.id === focusId && r.agent);
	if (row) return row;
	const agentId = focus.agentId;
	return agentId ? { id: focusId, title: focus.title, agent: data?.agents.find((record) => record.id === agentId) } : undefined;
}
