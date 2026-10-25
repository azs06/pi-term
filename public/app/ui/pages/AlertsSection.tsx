/** #setting-alerts: Notifications on this device, drawn in Settings' General page (shown once push is supported). Stub: the region's static markup from index.html until it is ported. */
export function AlertsSection() {
	return (
		<section id="setting-alerts" data-page="general" aria-labelledby="alerts-title" hidden>
			<h3 id="alerts-title" className="settings-head">Notifications</h3>
			<div className="settings-card">
				<label className="setting">
					<span className="setting-text"><span>Alerts on this device</span><small id="notify-note">Approvals, reminders, finished tasks</small></span>
					<input type="checkbox" id="notify" className="switch" role="switch" />
				</label>
			</div>
		</section>
	);
}
