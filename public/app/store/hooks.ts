/*
 * Reading the store from components. Zustand v5 compares a selector's answer by reference: return something the store
 * already holds (a slice field, a row), or wrap a selector that builds an object in `useShallow`, or React loops
 * ("getSnapshot should be cached").
 */
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { app, type AppState, type ConvView } from "./app.ts";
import { PENDING_CHAT } from "./protocol.ts";
import { agentsQuery, type AgentRecord } from "./queries.ts";
import type { SandboxView, Summary, TranscriptItem } from "./types.ts";

export { useShallow };

// publishWords changes only these fields. Keep ordinary selectors asleep until
// the next full publication or a change outside the conversation.
type StableConv = Omit<ConvView, "items" | "wordRow" | "version" | "last">;
type StableState = Omit<AppState, "conv"> & { conv: StableConv };
const listeners = new Set<() => void>();
app.subscribe((state, before) => {
	if (state.conv !== before.conv && state.conv.wordRow !== undefined &&
		state.ui === before.ui && state.session === before.session && state.composer === before.composer &&
		state.chats === before.chats && state.prefs === before.prefs) return;
	for (const notify of listeners) notify();
});
function subscribeStable(notify: () => void) {
	listeners.add(notify);
	return () => listeners.delete(notify);
}

export function useLiveApp<T>(select: (state: AppState) => T): T {
	return useStore(app, select);
}

export function useApp<T>(select: (state: StableState) => T): T {
	return useSyncExternalStore(subscribeStable, () => select(app.getState()), () => select(app.getInitialState()));
}

export function useConv<T>(select: (conv: StableConv) => T): T {
	return useApp((s) => select(s.conv));
}

export function useLiveConv<T>(select: (conv: ConvView) => T): T {
	return useLiveApp((s) => select(s.conv));
}

/** The transcript's row ids: a new array only when a row is added, removed or moved. */
export function useTranscriptIds(): readonly string[] {
	return useApp((s) => s.conv.ids);
}

/** One subscription for the transcript. A word delta wakes only its live row, and
 * unrelated app updates (typing, sidebar, clocks) never poll mounted rows.
 * LiveBody reads words directly. Its surrounding row needs only the last
 * full publication, when actions, identity or status could have changed. */
let fullItems = app.getState().conv.items;
const readers = new Map<string, Set<() => void>>();
app.subscribe((s) => s.conv, (view) => {
	if (view.wordRow !== undefined) {
		readers.get(view.wordRow)?.forEach((notify) => notify());
		return;
	}
	fullItems = view.items;
	for (const group of readers.values()) group.forEach((notify) => notify());
});

export function useTranscriptItem(id: string): TranscriptItem | undefined {
	const subscribe = useCallback((notify: () => void) => {
		const group = readers.get(id) ?? new Set<() => void>();
		readers.set(id, group);
		group.add(notify);
		return () => {
			group.delete(notify);
			if (!group.size) readers.delete(id);
		};
	}, [id]);
	const read = () => {
		const item = fullItems.get(id);
		return item?.kind === "assistant" && item.live ? item : app.getState().conv.items.get(id);
	};
	return useSyncExternalStore(subscribe, read, read);
}

export function useConnected(): boolean {
	return useApp((s) => s.session.connected);
}

/** The sandbox as the shown chat's machine tells it, for something not made yet: false when there is none, undefined while not known. */
export function useSandbox(): SandboxView | false | undefined {
	return useConv((c) => (c.machine ? c.machine.cloud === true && c.machine.sandbox : undefined));
}

export function useTab(): AppState["ui"]["tab"] {
	return useApp((s) => s.ui.tab);
}

/** Runs `again` when `tab` is picked while already shown; its first showing is the view's own effect on `ui.tab`. */
export function useShownAgain(tab: AppState["ui"]["tab"], again: () => void): void {
	const asked = useApp((s) => s.ui.viewAsked);
	const shown = useApp((s) => s.ui.tab === tab);
	const was = useRef({ asked, shown });
	useEffect(() => {
		const before = was.current;
		was.current = { asked, shown };
		if (shown && before.shown && asked !== before.asked) again();
	}, [asked, shown]);
}

export type ShownAgent = { id: number; title: string; agent?: Summary["agent"] | AgentRecord };

/** The sidebar row, else (a new agent not listed yet) its record from GET /agents. */
export function useShownAgent(): ShownAgent | undefined {
	const { focus, focusId, summaries } = useApp(useShallow((s) => ({ focus: s.conv.focus, focusId: s.conv.focusId, summaries: s.conv.summaries })));
	const { data } = useQuery(agentsQuery);
	if (focus.kind !== "agent") return undefined;
	const row = summaries.find((r) => r.id === focusId && r.agent);
	if (row) return row;
	const agentId = focus.agentId;
	return agentId ? { id: focusId, title: focus.title, agent: data?.agents.find((record) => record.id === agentId) } : undefined;
}

/**
 * Whether the chat shown is still on its way: its snapshot not in yet (a chat with nothing yet asked of the server, a
 * new chat, has none to wait for). "first" while nothing of it is drawn, a chat not seen before on this page; "stale"
 * while it is drawn as it was last seen here (store/seen.ts), or from its newest entries only (a partial snapshot), the
 * whole of the server's copy still to come. Not while the token is asked for, nor once the server said it couldn't send
 * the chat (useChatFailed): nothing comes until asked again.
 */
export function useChatLoading(): "first" | "stale" | undefined {
	return useApp((s) => {
		if (s.conv.focusId === PENDING_CHAT || s.session.tokenAsk || s.session.attachFailed === s.conv.focusId) return undefined;
		if (s.session.loadedFocus === s.conv.focusId) return s.session.partial ? "stale" : undefined;
		return s.conv.hasItems ? "stale" : "first";
	});
}

/** Its snapshot won't come unless asked again. */
export function useChatFailed(): boolean {
	return useApp((s) => s.session.attachFailed !== undefined && s.session.attachFailed === s.conv.focusId);
}

/**
 * Whether the chat shown has no transcript drawn yet and one is on its way, or couldn't come: a skeleton or the failed
 * box stands where its rows would. A chat with rows already drawn (from what was kept, or a partial snapshot) isn't
 * waiting: it is there to read, so the lines after its transcript stay put instead of blinking while the rest arrives.
 */
export function useChatWaiting(): boolean {
	const hasItems = useConv((c) => c.hasItems);
	const loading = useChatLoading();
	const failed = useChatFailed();
	return !hasItems && (loading !== undefined || failed);
}
