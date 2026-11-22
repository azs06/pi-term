import { mainLabel } from "../../state.js";
import { setThreads } from "../../store/chat.ts";
import { useApp } from "../../store/hooks.ts";

/** Settings → This device (per device: features still being tried out), drawn in Settings' General page. */
export function ExperimentalRow() {
	const threadsOn = useApp((s) => s.prefs.threadsOn);
	return (
		<label id="setting-experimental" className="setting">
			<span className="setting-text">
				<span>Multiple chats per agent</span>
				<small>Experimental · New chats with {mainLabel()}, listed under it in the sidebar. On this device only.</small>
			</span>
			<input type="checkbox" id="flag-threads" className="switch" role="switch" checked={threadsOn} onChange={(event) => setThreads(event.currentTarget.checked)} />
		</label>
	);
}
