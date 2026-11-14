import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useApp, useConv, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { lastSpentDay, modelNamer, renderUsage } from "../../usage.js";

/** GET /usage's report (src/usage/ledger.ts): usage.js reads the rest. */
type UsageReport = { days: string[]; [field: string]: unknown };
/** What usage.js renderUsage draws by: the period, the measure, and the day picked (it sets `day` on a tap). */
type UsageView = { days: number; metric: string; day?: string };

/** #usage: what the models cost, by model and by day (usage.js draws it). */
export function UsagePage() {
	const shown = useTab() === "usage";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	const [days, setDays] = useState(30);
	const [metric, setMetric] = useState("cost");
	// Each model by the name the picker gives it, its id beside it (usage.js modelNamer).
	const choices = useConv((c) => c.choices);
	const name = useMemo(() => modelNamer(choices), [choices]);
	// Mutable, as usage.js keeps the picked day in it between draws.
	const view = useRef<UsageView>({ days, metric });
	const body = useRef<HTMLDivElement>(null);
	// Asked afresh each time the page shows. Only the period on screen draws (it is the key), and the last report stays
	// drawn while another period loads, as before.
	const { data: report, error, isFetching } = useQuery({
		queryKey: qk.usage(days),
		queryFn: () => api<UsageReport>(`/usage?days=${days}`),
		enabled: shown && connected,
		placeholderData: keepPreviousData,
	});
	useShownAgain("usage", () => void queryClient.refetchQueries({ queryKey: qk.usage(days) }, { cancelRefetch: false }));
	/** Whether a report was ever drawn: "Loading…" shows only before the first. */
	const drawn = useRef(false);

	useEffect(() => {
		if (!report || !body.current) return;
		drawn.current = true;
		view.current.days = days;
		view.current.metric = metric;
		// The last day anything was spent is picked first (today, mostly): a breakdown, not "nothing was spent" under a bar.
		view.current.day ??= lastSpentDay(report);
		renderUsage(body.current, report, view.current, {
			days: (n: number) => {
				view.current.day = undefined;
				setDays(n);
			},
			metric: (key: string) => setMetric(key),
		}, name);
	}, [report, metric, name]);

	const status = isFetching ? (drawn.current || report ? "" : "Loading…") : error ? `Could not load usage: ${error.message ?? error}` : "";
	return (
		<section id="usage" className="page-view" aria-label="Usage" hidden={!shown}>
			<p id="usage-status" className="sheet-note">{status}</p>
			<div id="usage-body" ref={body}></div>
		</section>
	);
}
