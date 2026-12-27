import { useEffect, useState } from "react";
import { settingsHash } from "../../state.js";
import { alertDue, type CloudAlert, putOffCloudAlert, readAlertLater } from "../../store/cloudAlert.ts";
import { useApp } from "../../store/hooks.ts";
import { goTo } from "../../store/route.ts";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON } from "../common/icons.ts";

const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

export function cloudAlertWords(alert: CloudAlert): string {
	if (alert.kind === "save-failed") {
		const last = alert.lastSavedAt === undefined ? "They have never been saved." : `Last saved ${day(alert.lastSavedAt)}.`;
		return `Your cloud machine's files couldn't be saved. ${last}`;
	}
	return `Your cloud machine is running out of disk space (${Math.round((alert.usedBytes / alert.totalBytes) * 100)}% full), so its next save may fail.`;
}

/** Stays until the server says it is over (a save worked, there is room again), or for a day after "Not now". */
export function CloudAlertBanner() {
	const alert = useApp((s) => s.ui.cloudAlert);
	const later = useApp((s) => s.ui.cloudAlertLater);
	// Settings shows the storage itself.
	const inSettings = useApp((s) => s.ui.tab === "settings");
	const [stored] = useState(readAlertLater);
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (alert === undefined) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [alert]);
	const shown = !inSettings && alertDue(alert, later ?? stored, now);
	return (
		<div id="cloud-alert" className="cloud-alert" role="status" hidden={!shown}>
			{shown && alert && (
				<>
					<span className="cloud-alert-text">{cloudAlertWords(alert)}</span>
					<button type="button" className="ghost" onClick={() => goTo(settingsHash("sandbox"))}>
						See storage
					</button>
					<button type="button" className="round cloud-alert-later" aria-label="Not now" title="Not now" onClick={() => putOffCloudAlert()}>
						<Icon path={CLOSE_ICON} size={16} />
					</button>
				</>
			)}
		</div>
	);
}
