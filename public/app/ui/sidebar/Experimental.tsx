/** Settings → Experimental: Multiple chats per agent (#flag-threads), drawn in Settings' General page. Stub: the region's static markup from index.html until it is ported. */
export function ExperimentalSection() {
	return (
		<section id="setting-experimental" data-page="general" aria-labelledby="experimental-title">
			<h3 id="experimental-title" className="settings-head">Experimental</h3>
			<div className="settings-card">
				<label className="setting">
					<span className="setting-text"><span>Multiple chats per agent</span><small>New chats with Main, listed under it in the sidebar. On this device only.</small></span>
					<input type="checkbox" id="flag-threads" className="switch" role="switch" />
				</label>
			</div>
		</section>
	);
}
