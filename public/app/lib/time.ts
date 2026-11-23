import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * The time now, moving on every `every` ms: for "3m ago" and elapsed times (state.js relativeTime/ago, a run's clock),
 * so a row re-renders on its own instead of the whole page on a timer. One interval per component using it.
 */
export function useNow(every = 60_000): number {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), every);
		return () => clearInterval(timer);
	}, [every]);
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
