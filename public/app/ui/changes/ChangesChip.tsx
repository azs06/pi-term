/*
 * Above the composer on a coding session: what its branch changed, as +added −removed. A tap shows the Changes panel
 * beside the chat (a wide screen; again hides it) or the Changes page over it (a phone). Nothing while the branch has
 * no changes, or they can't be read.
 */
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { changesQuery, closeChangesPanel, openChanges, refreshChanges, totals } from "../../store/changes.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { Icon } from "../common/Icon.tsx";
import { CHANGES_ICON } from "../common/icons.ts";

export { CHANGES_ICON };

export function ChangesChip() {
	const tab = useTab();
	const session = useConv((c) => (c.focus.kind === "session" ? c.focusId : undefined));
	const wide = useMediaQuery(MEDIA.wide);
	const open = useApp((s) => s.prefs.changesOpen) && wide;
	const { data } = useQuery({ ...changesQuery(session ?? 0, "branch"), enabled: tab === "agent" && session !== undefined });
	// The session's run ended: what it changed is asked for at once, for the chip and an open panel or page alike. This
	// also tries again after a failure (no checkout or pushed branch yet), when asking every 15 seconds stops.
	const busy = useConv((c) => session !== undefined && c.busy);
	const wasBusy = useRef(busy);
	useEffect(() => {
		if (wasBusy.current && !busy && session !== undefined) refreshChanges(session);
		wasBusy.current = busy;
	}, [busy, session]);
	if (tab !== "agent" || session === undefined || !data?.files?.length) return null;
	const { added, removed } = totals(data.files);
	const files = `${data.files.length}${data.more ? "+" : ""} file${data.files.length === 1 && !data.more ? "" : "s"}`;
	return (
		<div className="changes-chip-row">
			<button
				type="button"
				className="changes-chip"
				aria-pressed={wide ? open : undefined}
				title={`${files} changed on ${data.branch}: ${open ? "hide" : "show"} the changes`}
				onClick={() => (open ? closeChangesPanel() : openChanges(session))}
			>
				<Icon path={CHANGES_ICON} size={16} />
				<span className="changes-added">+{added}</span>
				<span className="changes-removed">−{removed}</span>
				<span className="visually-hidden">lines, in {files}</span>
			</button>
		</div>
	);
}
