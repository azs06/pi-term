import { queryOptions, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { CLOCK_ICON } from "../common/icons.ts";
import { RowTile } from "./RowTile.tsx";

/** GET /time-zone (src/time-zone.ts): the zone set, the one the agent works in, and `pending` until it has started again over a change. */
export type TimeZoneAnswer = { timeZone: string; inUse: string; pending: boolean };

/** How often the zone is asked for again while a change waits. A test shortens it. */
export const zonePoll = { ms: 3_000 };

/** Asked again every few seconds while a change waits, so the page sees it taken up. */
export const timeZoneQuery = (open: boolean) =>
	queryOptions({ queryKey: qk.timeZone, queryFn: () => api<TimeZoneAnswer>("/time-zone"), enabled: open, refetchInterval: (query) => (query.state.data?.pending ? zonePoll.ms : false) });

/** The zone as this browser spells it, so two names of one zone (Asia/Kolkata, Asia/Calcutta) compare equal. */
export function sameZone(zone: string): string {
	try {
		return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
	} catch {
		return zone;
	}
}

/** This device's zone, if the browser says. */
export function deviceZone(): string | undefined {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
	} catch {
		return undefined;
	}
}

/**
 * The zones to pick from: this device's first when it isn't the one set (nor another name of it), then every zone the
 * browser knows, with the one set among them even when the browser doesn't list it (an older name, or UTC).
 */
export function zoneOptions(current: string | undefined, device = deviceZone(), known: readonly string[] = Intl.supportedValuesOf?.("timeZone") ?? [], same: (zone: string) => string = sameZone): { value: string; label: string }[] {
	const differs = device !== undefined && (current === undefined || same(device) !== same(current));
	const rest = [...new Set([...(current === undefined ? [] : [current]), "UTC", ...known])].filter((zone) => zone === current || zone !== device).sort();
	const offered = differs ? [{ value: device, label: `${device} (this device)` }] : [];
	return [...offered, ...rest.map((zone) => ({ value: zone, label: zone }))];
}

/** The time zone jobs, reminders and dates are in, for every device. */
export function TimeZoneSection({ open }: { open: boolean }) {
	const { data, error } = useQuery(timeZoneQuery(open));
	const [busy, setBusy] = useState(false);
	// The agent started again over a change: everything that shows a time is read again.
	const pending = data?.pending === true;
	const waited = useRef(false);
	useEffect(() => {
		if (waited.current && !pending) void queryClient.invalidateQueries({ predicate: (query) => query.queryKey[0] !== qk.timeZone[0] });
		waited.current = pending;
	}, [pending]);
	const save = (timeZone: string) => {
		setBusy(true);
		api<TimeZoneAnswer>("/time-zone", { method: "PUT", body: JSON.stringify({ timeZone }) })
			.then(async (answer) => {
				// A read still on its way was asked before the change: its answer must not take this one's place.
				await queryClient.cancelQueries({ queryKey: qk.timeZone });
				queryClient.setQueryData(qk.timeZone, answer);
			})
			.catch((failure: unknown) => toast("error", failure instanceof Error ? failure.message : "Not saved."))
			.finally(() => setBusy(false));
	};
	return (
		<section id="setting-time-zone" data-page="general" aria-labelledby="time-zone-title">
			<h2 id="time-zone-title" className="settings-head">
				Time zone
			</h2>
			{pending && (
				<p className="sheet-note" role="status">
					Applies when the current work ends.
				</p>
			)}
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
