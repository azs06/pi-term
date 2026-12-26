/* The cloud machine's awake time and estimated cost this month, under Sandbox. Hidden where there is no cloud machine */
import { useQuery } from "@tanstack/react-query";
import { dollars } from "../../state.js";
import { CLOUD_ICON } from "../common/icons.ts";
import { timingWords } from "./cloudTiming.ts";
import { type CloudUsageAnswer, cloudUsageQuery } from "./types.ts";
import { RowTile } from "./RowTile.tsx";

/** Time awake, as the row says it: "0 min", "12 min", "3 h 5 min". */
export function awakeWords(ms: number): string {
	const minutes = ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : 0;
	const hours = Math.floor(minutes / 60);
	return hours === 0 ? `${minutes} min` : `${hours} h${minutes % 60 === 0 ? "" : ` ${minutes % 60} min`}`;
}

/** The row's words for a month's usage: the cost is an upper bound, since a CPU's busy time isn't measured where it is billed by use. */
export function cloudUsageWords(usage: Extract<CloudUsageAnswer, { configured: true }>): { month: string; awake: string; atMost: string; floor?: string; since?: string } {
	const [year, month] = usage.month.split("-").map(Number) as [number, number];
	const name = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
	return {
		month: name,
		awake: `${awakeWords(usage.awakeMs)} awake${usage.awake ? " · running now" : ""}`,
		atMost: `at most ${dollars(usage.atMostUsd)}`,
		...(dollars(usage.floorUsd) !== dollars(usage.atMostUsd) && { floor: `at least ${dollars(usage.floorUsd)}` }),
		...(usage.partial && { since: `Counted since ${new Date(usage.since).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: usage.timeZone })}, so ${name} is partial.` }),
	};
}

export function CloudUsageSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(cloudUsageQuery(open));
	if (data?.configured === false || (data === undefined && !error)) return null;
	const words = data && cloudUsageWords(data);
	return (
		<section id="setting-cloud-usage" data-page="sandbox" aria-labelledby="cloud-usage-title">
			<h2 id="cloud-usage-title" className="settings-head">
				This month
			</h2>
			<p className="sheet-note">An estimate at list prices, not a bill.</p>
			<div className="settings-card">
				<div className="setting">
					<RowTile icon={CLOUD_ICON} online={data?.awake} />
					{words ? (
						<>
							<span className="setting-text">
								<span>{words.month}</span>
								<small>{words.awake}</small>
								{words.floor && <small>{words.floor}</small>}
								{words.since && <small>{words.since}</small>}
								{timingWords(data.configured ? data.timings : undefined).map((line) => (
									<small key={line}>{line}</small>
								))}
							</span>
							<span className="setting-value">{words.atMost}</span>
						</>
					) : (
						<span className="setting-text">
							<span>Couldn't load</span>
							<small>{(error as Error).message}</small>
						</span>
					)}
				</div>
				<p className="sheet-note">On Cloudflare, the upper figure has every CPU busy all the time awake. What a plan includes isn't taken off, and network and other charges aren't counted.</p>
			</div>
		</section>
	);
}
