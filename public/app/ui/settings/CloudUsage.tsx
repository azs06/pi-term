/* Monthly cloud machine awake time and estimated cost formatting, shown in Sandbox overview. */
import { dollars } from "../../state.js";
import type { CloudUsageAnswer } from "./types.ts";

/** Time awake, compact per styleguide/writing.md: "0m", "12m", "3h 5m". */
export function awakeWords(ms: number): string {
	const minutes = ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : 0;
	const hours = Math.floor(minutes / 60);
	return hours === 0 ? `${minutes}m` : `${hours}h${minutes % 60 === 0 ? "" : ` ${minutes % 60}m`}`;
}

/** Formatted monthly usage figures: range where CPU is billed by use, single amount otherwise. */
export function cloudUsageWords(usage: Extract<CloudUsageAnswer, { configured: true }>): {
	month: string;
	awake: string;
	range: string;
	atMost: string;
	floor?: string;
	since?: string;
} {
	const [year, month] = usage.month.split("-").map(Number) as [number, number];
	const name = new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
	const floor = dollars(usage.floorUsd);
	const atMost = dollars(usage.atMostUsd);
	return {
		month: name,
		awake: `${awakeWords(usage.awakeMs)} awake`,
		range: floor === atMost ? atMost : `${floor}\u2013${atMost}`,
		atMost: `at most ${atMost}`,
		...(floor !== atMost && { floor: `at least ${floor}` }),
		...(usage.partial && {
			since: `Since ${new Date(usage.since).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: usage.timeZone })}`,
		}),
	};
}
