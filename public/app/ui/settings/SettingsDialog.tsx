import { AlertsSection } from "../pages/AlertsSection.tsx";
import { ExperimentalSection } from "../sidebar/Experimental.tsx";

/**
 * #settings: a page in the URL (#settings). Notifications (pages) and Experimental (sidebar) are other regions'
 * sections in its General page. Stub: the region's static markup from index.html until it is ported.
 */
export function SettingsDialog() {
	return (
		<dialog id="settings" className="sheet page modal settings" aria-labelledby="settings-title" data-page="general">
			<header className="panel-head">
				{/* A phone's way back from Connectors, Approvals or the token to the first page, and anywhere's from a built-in connector's page to Connectors. */}
				<button type="button" id="settings-back" className="icon-button settings-back" aria-label="Back to Settings" title="Back">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
				</button>
				<h2 id="settings-title">Settings</h2>
				<button type="button" id="settings-close" className="icon-button" aria-label="Close" title="Close">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
				</button>
			</header>
			<div className="settings-layout">
				{/* One page of sections at a time: a wide screen picks it from this list, a phone from the Agent card's rows. */}
				<nav id="settings-nav" className="settings-nav" aria-label="Settings sections">
					<button type="button" className="nav-row" data-page="general" aria-current="page">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 6h12M4 14h12M7.5 4v4M12.5 12v4" /></svg><span>General</span>
					</button>
					<button type="button" className="nav-row" data-page="connectors">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.5-2.5a3 3 0 0 0-4.2-4.2l-.8.8M11.5 8.5a3 3 0 0 0-4.2 0L4.8 11a3 3 0 0 0 4.2 4.2l.8-.8" /></svg><span>Connectors</span>
					</button>
					<button type="button" className="nav-row" data-page="approvals">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 10.5l3.5 3.5L16 5.5" /></svg><span>Approvals</span>
					</button>
				</nav>
				<div className="settings-body">
					<section data-page="general" aria-labelledby="appearance-title">
						<h3 id="appearance-title" className="settings-head">Appearance</h3>
						<div className="settings-card">
							<div className="setting theme-setting">
								<span className="setting-text" aria-hidden="true">Theme</span>
								<fieldset id="theme" className="theme-picker">
									<legend className="visually-hidden">Theme</legend>
									<label className="theme-option">
										<input type="radio" name="theme" value="system" defaultChecked />
										<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M4 4.5h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM7.5 16.5h5M10 13.5v3" /></svg><span>System</span>
									</label>
									<label className="theme-option">
										<input type="radio" name="theme" value="light" />
										<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="3.25" /><path d="M10 2.5v1.75M10 15.75v1.75M2.5 10h1.75M15.75 10h1.75M4.7 4.7l1.25 1.25M14.05 14.05l1.25 1.25M4.7 15.3l1.25-1.25M14.05 5.95l1.25-1.25" /></svg><span>Light</span>
									</label>
									<label className="theme-option">
										<input type="radio" name="theme" value="dark" />
										<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M16 12.2A6.5 6.5 0 0 1 7.8 4a6.5 6.5 0 1 0 8.2 8.2Z" /></svg><span>Dark</span>
									</label>
								</fieldset>
							</div>
							<div className="setting setting-stack">
								<span className="setting-text"><span>Style</span><small>Colors and fonts, in light and dark</small></span>
								<fieldset id="style" className="style-picker">
									<legend className="visually-hidden">Style</legend>
									<label className="style-option" data-palette="pi-term">
										<input type="radio" name="style" value="pi-term" defaultChecked />
										<span className="style-preview" aria-hidden="true"><span className="style-bubble"></span><span className="style-line"></span><span className="style-line short"></span><span className="style-dot"></span></span>
										<span className="style-name">PiTerm</span>
									</label>
									<label className="style-option" data-palette="chatgpt">
										<input type="radio" name="style" value="chatgpt" />
										<span className="style-preview" aria-hidden="true"><span className="style-bubble"></span><span className="style-line"></span><span className="style-line short"></span><span className="style-dot"></span></span>
										<span className="style-name">ChatGPT</span>
									</label>
									<label className="style-option" data-palette="vercel">
										<input type="radio" name="style" value="vercel" />
										<span className="style-preview" aria-hidden="true"><span className="style-bubble"></span><span className="style-line"></span><span className="style-line short"></span><span className="style-dot"></span></span>
										<span className="style-name">Vercel</span>
									</label>
									<label className="style-option" data-palette="claude">
										<input type="radio" name="style" value="claude" />
										<span className="style-preview" aria-hidden="true"><span className="style-bubble"></span><span className="style-line"></span><span className="style-line short"></span><span className="style-dot"></span></span>
										<span className="style-name">Claude</span>
									</label>
									<label className="style-option" data-palette="macos">
										<input type="radio" name="style" value="macos" />
										<span className="style-preview" aria-hidden="true"><span className="style-bubble"></span><span className="style-line"></span><span className="style-line short"></span><span className="style-dot"></span></span>
										<span className="style-name">macOS</span>
									</label>
								</fieldset>
							</div>
						</div>
					</section>
					<AlertsSection />
					<ExperimentalSection />
					{/* On a phone, the Agent card's rows open the pages a wide screen lists on the left. */}
					<section className="settings-agent" data-page="general" aria-labelledby="agent-title">
						<h3 id="agent-title" className="settings-head">Agent</h3>
						<div id="settings-agent" className="settings-card">
							<button type="button" className="setting setting-link" data-page="connectors">
								<span className="setting-text">Connectors</span><span id="settings-connectors-count" className="setting-value"></span>
								<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>
							</button>
							<button type="button" className="setting setting-link" data-page="approvals">
								<span className="setting-text">Approvals</span>
								<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>
							</button>
							<button type="button" id="settings-token-row" className="setting setting-link" data-page="token" hidden>
								<span className="setting-text">Access token</span><span className="setting-value">Saved</span>
								<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>
							</button>
						</div>
					</section>
					{/* General on a wide screen; a page of its own on a phone. */}
					<section id="setting-token" data-page="general token" aria-labelledby="browser-title" hidden>
						<h3 id="browser-title" className="settings-head">This browser</h3>
						<div className="settings-card">
							<div className="setting">
								<span className="setting-text"><span>Access token</span><small>Saved here; Forget signs this browser out</small></span>
								<button type="button" id="token-forget" className="danger">Forget</button>
							</div>
						</div>
					</section>
					{/* Built into pi-term (src/plugins/): a row each, drawn from GET /plugins, opening its own page. Shown once the
					     list names one: a build with none looks as if there were no such group. */}
					<section id="integrations-group" className="integrations" data-page="connectors" aria-labelledby="integrations-title" hidden>
						<h3 id="integrations-title" className="settings-head">Built in</h3>
						<p id="integrations-intro" className="sheet-note" hidden>Ask Main things like “any new X mentions?”. Main uses what you add itself, or hands it to a scout if you choose one. What it reads makes the rest of that turn ask before anything goes out, and every post asks you first.</p>
						<p id="integrations-note" className="sheet-note connectors-warn" hidden></p>
						<ul id="integrations-list" className="connectors-list settings-card integrations-list"></ul>
					</section>
					<section className="connectors" data-page="connectors" aria-labelledby="connectors-title">
						<h3 id="connectors-title" className="settings-head">Your servers (MCP)</h3>
						<p className="sheet-note">MCP servers the agent can use: mail, calendars, issue trackers. Tools that change something wait for your approval unless you say otherwise.</p>
						<p id="connectors-note" className="sheet-note connectors-warn" hidden></p>
						<ul id="connectors-list" className="connectors-list settings-card"></ul>
						<details id="connector-add" className="connector-add settings-card">
							<summary>Add a connector</summary>
							<form id="connector-form" className="connector-form" noValidate>
								<label>Server URL<input name="url" type="url" required placeholder="https://example.com/mcp" autoComplete="off" spellCheck={false} /></label>
								<label>Name<input name="name" required maxLength={32} placeholder="mail" autoComplete="off" autoCapitalize="off" spellCheck={false} /><small>Lower-case letters, digits, - or _. The agent calls it by this.</small></label>
								<label>Token<input name="token" type="password" placeholder="Optional: the server's API key or bearer token" autoComplete="off" /><small id="connector-token-note">Leave it empty to sign in instead, where the server offers that. A token is encrypted before it is stored, and never shown again.</small></label>
								<p id="connector-error" className="connector-error" role="alert" hidden></p>
								<button type="submit" className="primary">Connect</button>
							</form>
						</details>
					</section>
					{/* A built-in connector's own page, opened from its row: its setup checklist until it is signed in, then its settings. */}
					<section id="integration-page" className="integration-page" data-page="integration"></section>
					<section data-page="approvals" aria-labelledby="grants-title">
						<h3 id="grants-title" className="settings-head">Approvals</h3>
						<p className="sheet-note">Pushes to GitHub and pull requests don't ask: the agent pushes any branch that isn't protected, and opens pull requests for you to merge.</p>
						<div className="settings-card">
							<p id="grants-none" className="sheet-note">Pushes to other remotes, and force pushes, ask first. Answer Always on a plain push to stop asking.</p>
							<div id="grant-push" className="setting" hidden>
								<span className="setting-text"><span>Plain pushes are always allowed</span><small id="grant-push-since"></small></span>
								<button type="button" id="grant-push-revoke" className="danger">Revoke</button>
							</div>
						</div>
						<div className="settings-card">
							<div className="setting">
								<span className="setting-text"><span>Protected branches</span><small id="branch-rules-defaults">Every repo: its default branch, main, master, dev, develop, release/*. Tags and deletes are always refused.</small></span>
							</div>
							<ul id="branch-rules-list" className="branch-rules"></ul>
						</div>
						<details id="branch-rules-add" className="connector-add settings-card">
							<summary>Add a repo</summary>
							<form id="branch-rules-form" className="connector-form" noValidate>
								<label>Repo<input name="repo" required placeholder="owner/name" autoComplete="off" autoCapitalize="off" spellCheck={false} /></label>
								<label>Protected branches<input name="protect" required autoComplete="off" autoCapitalize="off" spellCheck={false} /><small>Comma-separated. * matches within one part of a name, ** across /. The repo's default branch is protected whatever this says.</small></label>
								<p id="branch-rules-error" className="connector-error" role="alert" hidden></p>
								<button type="submit" className="primary">Save</button>
							</form>
						</details>
						<p id="branch-rules-note" className="sheet-note connectors-warn" hidden></p>
					</section>
				</div>
			</div>
		</dialog>
	);
}
