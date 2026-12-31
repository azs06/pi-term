import { useEffect, useState } from "react";
import { useConv } from "../../store/hooks.ts";
import { Icon } from "../common/Icon.tsx";
import { ALERT_ICON, CLOSE_ICON, INFO_ICON } from "../common/icons.ts";

const FRESH_MS = 30_000;

const keyOf = (n: { at: number; text: string }) => `${n.at}:${n.text}`;
/** The server writes its errors in lower case; one that starts with a plain word reads as a sentence here. */
const sentence = (text: string) => (/^[a-z]+[ ,]/.test(text) ? text[0]!.toUpperCase() + text.slice(1) : text);

/** Looked at again every 5 seconds while one shows, so it goes on time without a frame to draw it */
export function Notices() {
	const notices = useConv((c) => c.notices);
	const [now, setNow] = useState(Date.now);
	const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
	const fresh = notices.filter((n) => now - n.at < FRESH_MS && !closed.has(keyOf(n))).slice(-3);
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
					<Icon path={n.level === "error" ? ALERT_ICON : INFO_ICON} size={16} />
					<span className="notice-text">{sentence(n.text)}</span>
					<button type="button" className="notice-close" aria-label="Dismiss" onClick={() => setClosed((before) => new Set([...before, keyOf(n)]))}>
						<Icon path={CLOSE_ICON} size={14} />
					</button>
				</div>
			))}
		</div>
	);
}
