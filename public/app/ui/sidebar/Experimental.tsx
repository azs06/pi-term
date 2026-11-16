import { mainLabel } from "../../state.js";
import { setThreads } from "../../store/chat.ts";
import { useApp } from "../../store/hooks.ts";

/** Settings → Experimental (per device: features still being tried out), drawn in Settings' General page. */
export function ExperimentalSection() {
	const threadsOn = useApp((s) => s.prefs.threadsOn);
	return (
		<section id="setting-experimental" data-page="general" aria-labelledby="experimental-title">
			<h2 id="experimental-title" className="settings-head">Experimental</h2>
			<div className="settings-card">
				<label className="setting">
					<span className="setting-text"><span>Multiple chats per agent</span><small>New chats with {mainLabel()}, listed under it in the sidebar. On this device only.</small></span>
					<input type="checkbox" id="flag-threads" className="switch" role="switch" checked={threadsOn} onChange={(event) => setThreads(event.currentTarget.checked)} />
				</label>
			</div>
		</section>
	);
}
