import { queryOptions, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { CLOCK_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";

/** GET /time-zone (src/time-zone.ts): the zone set, and the one the agent works in until it has started again. */
export type TimeZoneAnswer = { timeZone: string; inUse: string; restarting: boolean };

export const timeZoneQuery = (open: boolean) => queryOptions({ queryKey: qk.timeZone, queryFn: () => api<TimeZoneAnswer>("/time-zone"), enabled: open });

/** This device's zone, if the browser says. */
export function deviceZone(): string | undefined {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
	} catch {
		return undefined;
	}
}

/**
 * The zones to pick from: this device's first when it isn't the one set, then every zone the browser knows, with the
 * one set among them even when the browser doesn't list it (an older name, or UTC).
 */
export function zoneOptions(current: string | undefined, device = deviceZone(), known: readonly string[] = Intl.supportedValuesOf?.("timeZone") ?? []): { value: string; label: string }[] {
	const rest = [...new Set([...(current === undefined ? [] : [current]), "UTC", ...known])].filter((zone) => zone !== device || zone === current).sort();
	const offered = device !== undefined && device !== current ? [{ value: device, label: `${device} (this device)` }] : [];
	return [...offered, ...rest.map((zone) => ({ value: zone, label: zone }))];
}

/** The time zone jobs, reminders and dates are in, for every device. */
export function TimeZoneSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(timeZoneQuery(open));
	const [busy, setBusy] = useState(false);
	const save = (timeZone: string) => {
		setBusy(true);
		api<TimeZoneAnswer>("/time-zone", { method: "PUT", body: JSON.stringify({ timeZone }) })
			.then((answer) => {
				queryClient.setQueryData(qk.timeZone, answer);
				// The agent starts again to use it; what shows times is read again once it has.
				if (answer.restarting) setTimeout(() => void queryClient.invalidateQueries(), 3_000);
			})
			.catch((failure: unknown) => toast("error", failure instanceof Error ? failure.message : "Not saved."))
			.finally(() => setBusy(false));
	};
	return (
		<section id="setting-time-zone" data-page="general" aria-labelledby="time-zone-title">
			<h2 id="time-zone-title" className="settings-head">
				Time zone
			</h2>
			<div className="settings-card">
				<div className="setting setting-select">
					<RowTile icon={CLOCK_ICON} />
					<span className="setting-text">
						<label htmlFor="time-zone">Time zone</label>
						<small>{error ? "Couldn't load it." : "For jobs, reminders and dates."}</small>
					</span>
					<select id="time-zone" aria-label="Time zone" value={data?.timeZone ?? ""} disabled={busy || !data} onChange={(event) => save(event.currentTarget.value)}>
						{zoneOptions(data?.timeZone).map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</select>
				</div>
			</div>
		</section>
	);
}
