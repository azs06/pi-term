import { useEffect, useState } from "react";
import { useConv } from "../../store/hooks.ts";

/** How long a notice stays in the strip. */
const FRESH_MS = 30_000;

/**
 * #notices: the strip of fresh notices, the last three of the past 30 seconds. Looked at again every 5 seconds while
 * one shows, so it goes on time without a frame to draw it.
 */
export function Notices() {
	const notices = useConv((c) => c.notices);
	const [now, setNow] = useState(Date.now);
	const fresh = notices.filter((n) => now - n.at < FRESH_MS).slice(-3);
	const showing = fresh.length > 0;
	// A new notice came: the time is read again, so it shows at once (it is newer than the last tick).
	useEffect(() => setNow(Date.now()), [notices]);
	useEffect(() => {
		if (!showing) return;
		const timer = setInterval(() => setNow(Date.now()), 5000);
		return () => clearInterval(timer);
	}, [showing]);
	return (
		<div id="notices" className="notices" role="status" aria-live="polite">
			{fresh.map((n, i) => (
				<div key={`${n.at}:${i}`} className="notice" data-level={n.level}>
					{n.text}
				</div>
			))}
		</div>
	);
}
