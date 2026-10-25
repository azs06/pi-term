import { useEffect, useState } from "react";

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
