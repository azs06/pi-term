import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { EmptyFace } from "./EmptyFace.tsx";
import { USAGE_ICON } from "../common/icons.ts";
import { useApp, useConv, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { modelNamer, renderUsage } from "../../usage.js";
import { usageMachineNamer } from "../machines/machines.ts";

/** GET /usage's report (src/usage/ledger.ts): usage.js reads the rest. */
type UsageReport = { days: string[]; [field: string]: unknown };
/** What usage.js renderUsage draws by: the period, the measure, and the day picked (it sets `day` on a tap). */
type UsageView = { days: number; metric: string; day?: string };

const PERIODS = [7, 30, 90];
const METRICS: [string, string][] = [
	["cost", "Price"],
	["tokens", "Tokens"],
];

export function UsagePage() {
	const shown = useTab() === "usage";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	const [days, setDays] = useState(30);
	const [metric, setMetric] = useState("cost");
	// Each model by the name the picker gives it, its id beside it (usage.js modelNamer).
	const choices = useConv((c) => c.choices);
	const name = useMemo(() => modelNamer(choices), [choices]);
	// With several machines of the user's, each by the name the Machines list gives it (By machine); with one, none.
	const runners = useConv((c) => c.runners);
	const machineName = useMemo(() => usageMachineNamer(runners), [runners]);
	// Mutable, as usage.js keeps the picked day in it between draws.
	const view = useRef<UsageView>({ days, metric });
	const [illustration] = useState(() => document.createElement("span"));
	const lead = useRef<HTMLDivElement>(null);
	const rail = useRef<HTMLElement>(null);
	// Asked afresh each time the page shows. Only the period on screen draws (it is the key), and the last report stays
	// drawn while another period loads.
	const { data: report, error, isFetching } = useQuery({
		queryKey: qk.usage(days),
		queryFn: () => api<UsageReport>(`/usage?days=${days}`),
		enabled: shown && connected,
		placeholderData: keepPreviousData,
	});
	useShownAgain("usage", () => void queryClient.refetchQueries({ queryKey: qk.usage(days) }, { cancelRefetch: false }));
	/** Whether a report was ever drawn: "Loading…" shows only before the first. */
	const drawn = useRef(false);
	const drawnWidth = useRef(0);

	useEffect(() => {
		if (!report || !lead.current || !rail.current) return;
		drawn.current = true;
		view.current.days = days;
		view.current.metric = metric;
		// Today is picked first: it is the day most likely to be asked about.
		if (!view.current.day || !report.days.includes(view.current.day)) view.current.day = report.days.at(-1);
		renderUsage(lead.current, rail.current, report, view.current, name, machineName, illustration);
		drawnWidth.current = lead.current.clientWidth;
	}, [report, metric, name, machineName, illustration]);

	// The chart is drawn at the lead's width: drawn again when that changes (the sidebar opened or closed, the window
	// resized, the rail coming or going), the day picked kept, and the focus on it if it had it.
	const latest = useRef({ report, name, machineName });
	latest.current = { report, name, machineName };
	useEffect(() => {
		const box = lead.current;
		if (!box || typeof ResizeObserver === "undefined") return;
		let frame = 0;
		const observer = new ResizeObserver(() => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				const { report: last, name: named, machineName: machines } = latest.current;
				const width = box.clientWidth;
				if (!last || !rail.current || width === 0 || width === drawnWidth.current) return;
				const held = box.querySelector(".usage-figure-chart")?.contains(document.activeElement) ?? false;
				renderUsage(box, rail.current, last, view.current, named, machines, illustration);
				drawnWidth.current = box.clientWidth;
				if (held) box.querySelector<SVGElement>(".usage-day.picked")?.focus();
			});
		});
		observer.observe(box);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
		};
	}, [illustration]);

	const status = isFetching ? (drawn.current || report ? "" : "Loading…") : error ? `Could not load usage: ${error.message ?? error}` : "";
	return (
		<section id="usage" className="page-view" aria-label="Usage" hidden={!shown}>
			<div className="usage-toolbar">
				<div className="artifact-filter" role="group" aria-label="Period">
					{PERIODS.map((n) => (
						<button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)}>
							{n} days
						</button>
					))}
				</div>
				<div className="artifact-filter" role="group" aria-label="Show">
					{METRICS.map(([key, label]) => (
						<button key={key} type="button" aria-pressed={metric === key} onClick={() => setMetric(key)}>
							{label}
						</button>
					))}
				</div>
			</div>
			<p id="usage-status" className="sheet-note">{status}</p>
			<div className="usage-column page-lead">
				{createPortal(<EmptyFace icon={USAGE_ICON} />, illustration)}
				<div id="usage-body" ref={lead}></div>
				<section id="usage-rail" aria-label="By source" ref={rail} hidden></section>
			</div>
		</section>
	);
}
