import { useEffect, useState, useSyncExternalStore } from "react";

// Relative timestamps share a tick per cadence. Only mounted listeners receive updates.
type Tick = (now: number) => void;
const clocks = new Map<number, { listeners: Set<Tick>; dispose: () => void }>();

function subscribeClock(every: number, listener: Tick) {
	let clock = clocks.get(every);
	if (!clock) {
		const listeners = new Set<Tick>();
		const tick = () => {
			const now = Date.now();
			for (const notify of listeners) notify(now);
		};
		let timer: ReturnType<typeof setInterval> | undefined;
		const resume = () => {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
			if (!document.hidden) {
				tick();
				timer = setInterval(tick, every);
			}
		};
		resume();
		document.addEventListener("visibilitychange", resume);
		clock = {
			listeners,
			dispose() {
				if (timer !== undefined) clearInterval(timer);
				document.removeEventListener("visibilitychange", resume);
			},
		};
		clocks.set(every, clock);
	}
	clock.listeners.add(listener);
	return () => {
		clock.listeners.delete(listener);
		if (!clock.listeners.size) {
			clock.dispose();
			clocks.delete(every);
		}
	};
}

export function useNow(every = 60_000): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => subscribeClock(every, setNow), [every]);
	return now;
}

/**
 * Shared local-day timestamp for rows whose display only changes on day or year rollover (e.g. card dates across
 * New Year's). Uses a single midnight timeout (plus visibility wake-up) across the entire app instead of per-row timers.
 */
let dayNow = Date.now();
const dayListeners = new Set<() => void>();
let dayTimer: ReturnType<typeof setTimeout> | undefined;

function getDayNow(): number {
	// While subscribers are mounted, keep the snapshot read-only so a newly mounting row right after midnight
	// cannot silently advance `dayNow` and swallow the scheduled midnight notification for existing rows.
	if (dayListeners.size === 0) {
		const current = Date.now();
		if (new Date(current).toDateString() !== new Date(dayNow).toDateString()) dayNow = current;
	}
	return dayNow;
}

function notifyDayChange(): void {
	const current = Date.now();
	if (new Date(current).toDateString() === new Date(dayNow).toDateString()) return;
	dayNow = current;
	for (const listener of dayListeners) listener();
}

function onVisibilityChange(): void {
	if (typeof document !== "undefined" && document.visibilityState === "visible") {
		notifyDayChange();
		scheduleNextMidnight();
	}
}

function scheduleNextMidnight(): void {
	if (dayTimer !== undefined) {
		clearTimeout(dayTimer);
		dayTimer = undefined;
	}
	if (dayListeners.size === 0) return;
	const now = new Date();
	const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
	const wait = Math.max(1_000, nextMidnight - now.getTime() + 100);
	dayTimer = setTimeout(() => {
		dayTimer = undefined;
		notifyDayChange();
		scheduleNextMidnight();
	}, wait);
}

function subscribeDay(listener: () => void): () => void {
	const first = dayListeners.size === 0;
	dayListeners.add(listener);
	if (first) {
		const current = Date.now();
		if (new Date(current).toDateString() !== new Date(dayNow).toDateString()) dayNow = current;
		scheduleNextMidnight();
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
	}
	return () => {
		dayListeners.delete(listener);
		if (dayListeners.size === 0) {
			if (dayTimer !== undefined) {
				clearTimeout(dayTimer);
				dayTimer = undefined;
			}
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
		}
	};
}

export function useDayNow(): number {
	return useSyncExternalStore(subscribeDay, getDayNow, getDayNow);
}
